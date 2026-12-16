import { initDB, addMessage, createSession, claimSession, getMessages, getSession, listSessions, updateSession, getSetting, putSetting, listMCP, getMCP, deleteMCP, databaseUsage, cleanupOldLogs } from "./db.js";
import { createSessionCookie, verifySessionCookie, getCookie, seal, unseal } from "./security.js";
import { syncServer, setToolState, setServerState, removeServer, validateMCPUrl } from "./mcp.js";
import { complete } from "./llm.js";
import { HTML } from "./ui.js";
import { migrateLegacySecrets } from "./migrate.js";
export { AgentWorkflow } from "./workflow.js";

const COOKIE="wramework_session";
const COOKIE_TTL=7*24*60*60;
let schemaPromise;
const json=(data,status=200,headers={})=>new Response(JSON.stringify(data),{status,headers:{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store",...headers}});
const cookie=(value,maxAge=COOKIE_TTL)=>COOKIE+"="+value+"; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age="+maxAge;

async function ensureSchema(db,env) {
  if(!schemaPromise) schemaPromise=(async()=>{await initDB(db);await migrateLegacySecrets(db,env)})().catch(e=>{schemaPromise=null;throw e});
  return schemaPromise;
}
async function bodyJSON(request) {
  const declared=Number(request.headers.get("Content-Length")||0);
  if(declared>1024*1024)throw new Error("Request body exceeds 1 MB.");
  const text=await request.text();
  if(new TextEncoder().encode(text).length>1024*1024)throw new Error("Request body exceeds 1 MB.");
  try{return JSON.parse(text||"{}")}catch{throw new Error("Request body must be valid JSON.")}
}
function originAllowed(request) {
  const origin=request.headers.get("Origin");
  if(!origin)return false;
  try{return new URL(origin).origin===new URL(request.url).origin}catch{return false}
}
function safeServer(s) {
  return {id:s.id,name:s.name,url:s.url,protocol:s.protocol,auth_type:s.auth_type,enabled:!!s.enabled,tools:(s.tools||[]).map(t=>({name:t.name,api_name:t.api_name,description:t.description,enabled:t.enabled!==false,inputSchema:t.inputSchema}))};
}
async function getLLM(db,env) {
  const saved=await getSetting(db,"llm",null);
  if(!saved)return null;
  return {...saved,api_key:saved.api_key_box?await unseal(saved.api_key_box,env.ENCRYPTION_KEY):""};
}
async function api(request,env,path) {
  if(!env.user_password)return json({error:"Missing Worker secret: user_password."},503);
  if(path==="/login"&&request.method==="POST") {
    if(!originAllowed(request))return json({error:"Invalid request origin."},403);
    const b=await bodyJSON(request);
    const expected=String(env.user_password),actual=typeof b.password==="string"?b.password:"";
    const a=new TextEncoder().encode(actual),e=new TextEncoder().encode(expected);
    let diff=a.length^e.length;for(let i=0;i<Math.max(a.length,e.length);i++)diff|=(a[i]||0)^(e[i]||0);
    if(diff!==0)return json({error:"Incorrect password."},401);
    return json({ok:true},200,{"Set-Cookie":cookie(await createSessionCookie(env.user_password))});
  }
  const token=getCookie(request,COOKIE);
  if(!await verifySessionCookie(token,env.user_password))return json({error:"Unauthorized. Sign in again."},401);
  if(["POST","PUT","PATCH","DELETE"].includes(request.method)&&!originAllowed(request))return json({error:"Invalid request origin."},403);
  if(path==="/logout"&&request.method==="POST")return json({ok:true},200,{"Set-Cookie":cookie("",0)});
  if(path==="/state"&&request.method==="GET")return json({sessions:await listSessions(env.DB)});
  if(path==="/sessions"&&request.method==="GET")return json({sessions:await listSessions(env.DB)});
  if(path.startsWith("/sessions/")&&request.method==="GET") {
    const id=decodeURIComponent(path.slice(10)),session=await getSession(env.DB,id);
    if(!session)return json({error:"Session not found."},404);
    const messages=await getMessages(env.DB,id,500);
    return json({session,messages:messages.map(m=>({...m,detail:m.detail?{...m.detail,provider_state:undefined}:null}))});
  }
  if(path==="/chat"&&request.method==="POST") {
    const b=await bodyJSON(request),message=String(b.message||"").trim();
    if(!message||message.length>30000)return json({error:"Message must contain 1–30,000 characters."},400);
    const effort=["low","medium","high","max"].includes(b.effort)?b.effort:"medium";
    const sessionId=b.session_id||await createSession(env.DB,message.slice(0,90),effort);
    const session=await getSession(env.DB,sessionId);
    if(!session)return json({error:"Session not found."},404);
    if(!await claimSession(env.DB,sessionId))return json({error:"This conversation is already running. Wait for the current run to finish."},409);
    await addMessage(env.DB,sessionId,"user",message);
    try {
      const instance=await env.AGENT_WORKFLOW.create({id:crypto.randomUUID(),params:{sessionId,effort}});
      await updateSession(env.DB,sessionId,{workflow_id:instance.id});
      return json({accepted:true,session_id:sessionId,workflow_id:instance.id},202);
    } catch(error) {
      await updateSession(env.DB,sessionId,{status:"failed"});
      throw error;
    }
  }
  if(path==="/settings"&&request.method==="GET") {
    const llm=await getSetting(env.DB,"llm",null);
    return json({llm:llm?{...llm,api_key_box:undefined,api_key:undefined}:null,has_api_key:!!llm?.api_key_box,system_prompt:await getSetting(env.DB,"system_prompt",""),database:await databaseUsage(env.DB)});
  }
  if(path==="/settings"&&request.method==="PUT") {
    const b=await bodyJSON(request),previous=await getSetting(env.DB,"llm",{});
    const input=b.llm||{};
    const apiType=["openai","anthropic","gemini"].includes(input.api_type)?input.api_type:"openai";
    if(!input.base_url||!input.model) return json({error:"Base URL and model are required."},400);
    let keyBox=previous.api_key_box||null;
    if(typeof input.api_key==="string"&&input.api_key.trim())keyBox=await seal(input.api_key.trim(),env.ENCRYPTION_KEY);
    if(!keyBox)return json({error:"An API key is required the first time you configure a provider."},400);
    const cfg={
      api_type:apiType,base_url:String(input.base_url).trim(),model:String(input.model).trim().slice(0,200),
      max_context:Math.max(2048,Math.min(1000000,Number(input.max_context)||32000)),
      output_reserve:Math.max(1024,Math.min(32000,Number(input.output_reserve)||4096)),
      temperature:Math.max(0,Math.min(2,Number(input.temperature??0.2))),
      timeout_ms:Math.max(10000,Math.min(180000,Number(input.timeout_ms)||90000)),
      max_output_tokens:Math.max(512,Math.min(32000,Number(input.max_output_tokens)||4096)),
      summary_after_messages:Math.max(8,Math.min(200,Number(input.summary_after_messages)||24)),
      keep_recent_messages:Math.max(4,Math.min(50,Number(input.keep_recent_messages)||12)),
      auto_summarize:input.auto_summarize!==false,
      send_reasoning_effort:!!input.send_reasoning_effort,supports_thinking:!!input.supports_thinking,api_key_box:keyBox
    };
    try{const u=new URL(cfg.base_url);if(!["https:","http:"].includes(u.protocol))throw new Error();}catch{return json({error:"Provider Base URL must be a valid HTTP(S) URL."},400)}
    await putSetting(env.DB,"llm",cfg);
    await putSetting(env.DB,"system_prompt",String(b.system_prompt||"").slice(0,20000));
    return json({ok:true,has_api_key:true});
  }
  if(path==="/settings/test"&&request.method==="POST") {
    const config=await getLLM(env.DB,env);
    if(!config)return json({error:"Save provider settings first."},400);
    const result=await complete(config,[{role:"system",content:"You are a connectivity test."},{role:"user",content:"Reply with exactly: WrameWork connection OK"}],[],"low");
    return json({ok:true,reply:result.content,usage:result.usage});
  }
  if(path==="/mcp"&&request.method==="GET") {
    const servers=await listMCP(env.DB);
    return json({servers:servers.map(safeServer)});
  }
  if(path==="/mcp/sync"&&request.method==="POST") {
    const b=await bodyJSON(request);
    if(!b.name||!b.url)return json({error:"Server name and HTTPS endpoint are required."},400);
    validateMCPUrl(b.url,env.MCP_ALLOWED_HOSTS);
    const result=await syncServer(env.DB,env,b);
    return json(result);
  }
  const toolMatch=path.match(/^\/mcp\/([^/]+)\/tools\/([^/]+)$/);
  if(toolMatch&&request.method==="PUT") {
    const b=await bodyJSON(request);
    await setToolState(env.DB,decodeURIComponent(toolMatch[1]),decodeURIComponent(toolMatch[2]),!!b.enabled);
    return json({ok:true});
  }
  const stateMatch=path.match(/^\/mcp\/([^/]+)\/state$/);
  if(stateMatch&&request.method==="PUT") {
    const b=await bodyJSON(request);await setServerState(env.DB,decodeURIComponent(stateMatch[1]),!!b.enabled);return json({ok:true});
  }
  const serverMatch=path.match(/^\/mcp\/([^/]+)$/);
  if(serverMatch&&request.method==="DELETE") {await removeServer(env.DB,decodeURIComponent(serverMatch[1]));return json({ok:true})}
  if(path==="/usage"&&request.method==="GET")return json(await databaseUsage(env.DB));
  if(path==="/cleanup"&&request.method==="POST")return json(await cleanupOldLogs(env.DB));
  return json({error:"API route not found."},404);
}

export default {
  async fetch(request,env) {
    try {
      await ensureSchema(env.DB,env);
      const url=new URL(request.url);
      if(url.pathname==="/"&&request.method==="GET")return new Response(HTML,{headers:{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store","X-Content-Type-Options":"nosniff","Referrer-Policy":"same-origin","X-Frame-Options":"DENY","Permissions-Policy":"camera=(),microphone=(),geolocation=()","Content-Security-Policy":"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"}});
      if(url.pathname==="/favicon.ico")return new Response(null,{status:204});
      if(url.pathname==="/api/health")return json({ok:true,service:"WrameWork-Agent"});
      if(url.pathname.startsWith("/api/"))return await api(request,env,url.pathname.slice(4));
      return new Response("Not found",{status:404});
    } catch(error) {
      return json({error:error?.message||"Internal server error"},500);
    }
  }
};
