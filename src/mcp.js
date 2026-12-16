import { getMCP, listMCP, saveMCP, deleteMCP, getMCPSession, setMCPSession } from "./db.js";
import { unseal } from "./security.js";

const PROTOCOL = "2025-06-18";
const MAX_RESULT_BYTES = 50 * 1024;
const MAX_PAGES = 20;

export function validateMCPUrl(value, allowedHosts = "") {
  let u;
  try { u = new URL(value); } catch { throw new Error("MCP URL is invalid."); }
  if (u.protocol !== "https:") throw new Error("MCP endpoints must use HTTPS Streamable HTTP.");
  if (u.username || u.password) throw new Error("Do not embed credentials in the MCP URL.");
  const host = u.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") ||
      /^(127\.|10\.|192\.168\.|169\.254\.)/.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
      host === "::1" || host === "[::1]" || host === "0.0.0.0") throw new Error("Private and loopback MCP destinations are blocked.");
  const allow = String(allowedHosts||"").split(",").map(x=>x.trim().toLowerCase()).filter(Boolean);
  if (allow.length && !allow.some(x=>host===x || host.endsWith("."+x))) throw new Error("MCP hostname is not in MCP_ALLOWED_HOSTS.");
  return u.toString();
}

function bounded(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? {});
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= MAX_RESULT_BYTES) return text;
  return new TextDecoder().decode(bytes.slice(0,MAX_RESULT_BYTES)) + "\n[Output truncated at 50 KB]";
}
async function readLimited(response,limit=2*1024*1024) {
  const declared=Number(response.headers.get("content-length")||0);
  if(declared>limit)throw new Error("MCP response exceeded the 2 MB transport limit.");
  if(!response.body)return "";
  const reader=response.body.getReader(),chunks=[];let total=0;
  while(true){
    const {done,value}=await reader.read();if(done)break;
    total+=value.byteLength;
    if(total>limit){await reader.cancel();throw new Error("MCP response exceeded the 2 MB transport limit.");}
    chunks.push(value);
  }
  const joined=new Uint8Array(total);let offset=0;
  for(const chunk of chunks){joined.set(chunk,offset);offset+=chunk.byteLength;}
  return new TextDecoder().decode(joined);
}
async function parseResponse(response) {
  if (response.status === 202 || response.status === 204) return null;
  const type = response.headers.get("content-type")||"";
  const text=await readLimited(response);
  if (type.includes("application/json")) { try{return JSON.parse(text)}catch{throw new Error("MCP returned invalid JSON.")} }
  if (type.includes("text/event-stream")) {
    const events=text.split(/\r?\n\r?\n/);
    const parsed=[];
    for(const event of events){
      const data=event.split(/\r?\n/).filter(x=>x.startsWith("data:")).map(x=>x.slice(5).trim()).join("\n");
      if(data && data!=="[DONE]"){try{parsed.push(JSON.parse(data))}catch{}}
    }
    if(!parsed.length) throw new Error("MCP returned an empty Streamable HTTP event stream.");
    return parsed.findLast?.(x=>x?.id!==undefined) || parsed[parsed.length-1];
  }
  if(!text) return null;
  try{return JSON.parse(text)}catch{throw new Error("Unexpected MCP response content type: "+type)}
}
async function authHeaders(server, env) {
  const headers={ "Content-Type":"application/json", Accept:"application/json, text/event-stream", "MCP-Protocol-Version":PROTOCOL };
  let cfg=server.auth_config||{};
  if(cfg.encrypted) cfg=await unseal(cfg.encrypted,env.ENCRYPTION_KEY)||{};
  if(server.auth_type==="bearer" && cfg.token) headers.Authorization="Bearer "+cfg.token;
  if(server.auth_type==="oauth"){
    if(cfg.cached?.access_token && cfg.cached.expires_at>Date.now()+30000) headers.Authorization="Bearer "+cfg.cached.access_token;
    else {
      if(!cfg.token_url||!cfg.client_id||!cfg.client_secret) throw new Error("OAuth client-credentials settings are incomplete.");
      const tokenUrl=validateMCPUrl(cfg.token_url,env.MCP_ALLOWED_HOSTS);
      const body=new URLSearchParams({grant_type:"client_credentials",client_id:cfg.client_id,client_secret:cfg.client_secret});
      if(cfg.scope)body.set("scope",cfg.scope);
      const r=await fetch(tokenUrl,{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded",Accept:"application/json"},body,redirect:"error",signal:AbortSignal.timeout(20000)});
      const d=await parseResponse(r);
      if(!r.ok||!d?.access_token)throw new Error("OAuth token request failed (HTTP "+r.status+").");
      cfg.cached={access_token:d.access_token,expires_at:Date.now()+Number(d.expires_in||3600)*1000};
      const sealed=await import("./security.js").then(m=>m.seal({ ...cfg, cached:cfg.cached },env.ENCRYPTION_KEY));
      server.auth_config={encrypted:sealed};
      await saveMCP(env.DB,server);
      headers.Authorization="Bearer "+d.access_token;
    }
  }
  return headers;
}
async function postRPC(db,server,headers,method,params={},requestId=1,sessionId=null) {
  const h={...headers};
  if(sessionId)h["MCP-Session-Id"]=sessionId;
  const response=await fetch(server.url,{method:"POST",headers:h,body:JSON.stringify({jsonrpc:"2.0",id:requestId,method,params}),redirect:"error",signal:AbortSignal.timeout(45000)});
  if(response.status===404 && sessionId) {
    await setMCPSession(db,server.id,null,PROTOCOL);
    throw Object.assign(new Error("MCP session expired. Reconnect this server and retry."),{retryable:false});
  }
  if(!response.ok) throw Object.assign(new Error("MCP "+method+" failed with HTTP "+response.status),{status:response.status,retryable:response.status===429||response.status>=500});
  const data=await parseResponse(response);
  if(data?.error)throw new Error(data.error.message||"MCP JSON-RPC error");
  return {result:data?.result??null,sessionId:response.headers.get("MCP-Session-Id")||sessionId};
}
async function initialize(db,server,headers) {
  const init=await postRPC(db,server,headers,"initialize",{protocolVersion:PROTOCOL,capabilities:{},clientInfo:{name:"WrameWork-Agent",version:"2.0.0"}},crypto.randomUUID());
  const version=init.result?.protocolVersion||PROTOCOL;
  const sessionId=init.sessionId;
  await setMCPSession(db,server.id,sessionId,version);
  const h={...headers,"MCP-Protocol-Version":version};
  const notifyHeaders={...h};
  if(sessionId)notifyHeaders["MCP-Session-Id"]=sessionId;
  const n=await fetch(server.url,{method:"POST",headers:notifyHeaders,body:JSON.stringify({jsonrpc:"2.0",method:"notifications/initialized"}),redirect:"error",signal:AbortSignal.timeout(15000)});
  if(!n.ok && n.status!==202 && n.status!==204) throw new Error("MCP initialized notification failed (HTTP "+n.status+").");
  return {sessionId,version};
}
async function listAllTools(db,server,headers,sessionId) {
  const all=[]; let cursor;
  for(let page=0;page<MAX_PAGES;page++){
    const params=cursor?{cursor}:{};
    const r=await postRPC(db,server,headers,"tools/list",params,crypto.randomUUID(),sessionId);
    all.push(...(r.result?.tools||[]));
    cursor=r.result?.nextCursor;
    if(!cursor)return all;
  }
  throw new Error("MCP tools/list exceeded pagination limit.");
}
function safeToolName(serverId,name) {
  const prefix="mcp_"+serverId.replace(/[^a-zA-Z0-9]/g,"").slice(0,10)+"_";
  const clean=String(name).replace(/[^a-zA-Z0-9_-]/g,"_");
  return (prefix+clean).slice(0,64);
}
function normalizeTools(serverId,serverName,tools,oldTools=[]) {
  const old=new Map(oldTools.map(t=>[t.name,t]));
  return tools.map(t=>({
    name:t.name,api_name:safeToolName(serverId,t.name),description:String(t.description||"").slice(0,4000),
    inputSchema:t.inputSchema?.type==="object"?t.inputSchema:{type:"object",properties:{}},
    enabled:old.has(t.name)?old.get(t.name).enabled!==false:true,server_name:serverName
  }));
}

export async function syncServer(db,env,input) {
  const id=input.id||crypto.randomUUID();
  const url=validateMCPUrl(input.url,env.MCP_ALLOWED_HOSTS);
  const existing=await getMCP(db,id);
  if(!existing && (await listMCP(db)).length>=20)throw new Error("MCP server limit reached (20).");
  let authConfig=input.auth_config;
  if((!authConfig || !Object.keys(authConfig).length) && existing && (input.auth_type||existing.auth_type)===existing.auth_type){
    authConfig=existing.auth_config?.encrypted
      ? await unseal(existing.auth_config.encrypted,env.ENCRYPTION_KEY)
      : existing.auth_config;
  }
  const server={id,name:String(input.name||"MCP Server").slice(0,80),url,auth_type:input.auth_type||existing?.auth_type||"none",auth_config:authConfig||{},tools:[],enabled:input.enabled===undefined?(existing?!!existing.enabled:true):input.enabled!==false};
  if(!["none","bearer","oauth"].includes(server.auth_type))throw new Error("Unsupported MCP authentication type.");
  const headers=await authHeaders(server,env);
  const {sessionId,version}=await initialize(db,server,headers);
  const remoteTools=await listAllTools(db,server,headers,sessionId);\n  if(remoteTools.length>100)throw new Error("MCP server exposes more than 100 tools; reduce its tool list before connecting.");\n  const tools=normalizeTools(id,server.name,remoteTools,existing?.tools||[]);
  const storedAuth=server.auth_config?.encrypted?server.auth_config:{encrypted:await import("./security.js").then(m=>m.seal(server.auth_config,env.ENCRYPTION_KEY))};
  await saveMCP(db,{...server,auth_config:storedAuth,tools});
  return {id,serverInfo:null,protocolVersion:version,sessionId:!!sessionId,tools};
}
export async function discoverTools(db) {
  const servers=await listMCP(db);
  return servers.filter(s=>s.enabled).flatMap(s=>(s.tools||[]).filter(t=>t.enabled!==false).map(t=>({...t,server_id:s.id,server_name:s.name})));
}
export async function setToolState(db,serverId,toolName,enabled) {
  const s=await getMCP(db,serverId); if(!s)throw new Error("MCP server not found.");
  let found=false;
  s.tools=(s.tools||[]).map(t=>{if(t.name===toolName){found=true;return {...t,enabled:!!enabled}}return t});
  if(!found)throw new Error("Tool not found.");
  await saveMCP(db,s);
}
export async function setServerState(db,serverId,enabled) {
  const s=await getMCP(db,serverId);if(!s)throw new Error("MCP server not found.");
  await saveMCP(db,{...s,enabled:!!enabled});
}
export async function removeServer(db,id){await deleteMCP(db,id)}

function validateSchema(schema,value,path="arguments") {
  if(!schema||typeof schema!=="object")return;
  const type=schema.type;
  if(type==="object"){
    if(!value||typeof value!=="object"||Array.isArray(value))throw new Error(path+" must be an object.");
    for(const key of schema.required||[])if(!(key in value))throw new Error(path+" is missing required property: "+key);
    for(const [key,v] of Object.entries(value)){
      const child=schema.properties?.[key];
      if(child)validateSchema(child,v,path+"."+key);
      else if(schema.additionalProperties===false)throw new Error(path+" contains unsupported property: "+key);
    }
  } else if(type==="array"){
    if(!Array.isArray(value))throw new Error(path+" must be an array.");
    if(schema.minItems!=null&&value.length<schema.minItems)throw new Error(path+" has too few items.");
    if(schema.maxItems!=null&&value.length>schema.maxItems)throw new Error(path+" has too many items.");
    if(schema.items)value.forEach((v,i)=>validateSchema(schema.items,v,path+"["+i+"]"));
  } else if(type==="string"){
    if(typeof value!=="string")throw new Error(path+" must be a string.");
    if(schema.minLength!=null&&value.length<schema.minLength)throw new Error(path+" is too short.");
    if(schema.maxLength!=null&&value.length>schema.maxLength)throw new Error(path+" is too long.");
  } else if(type==="integer"){
    if(!Number.isInteger(value))throw new Error(path+" must be an integer.");
  } else if(type==="number"){
    if(typeof value!=="number"||!Number.isFinite(value))throw new Error(path+" must be a number.");
  } else if(type==="boolean"&&typeof value!=="boolean")throw new Error(path+" must be a boolean.");
  if(schema.enum&&!schema.enum.some(x=>JSON.stringify(x)===JSON.stringify(value)))throw new Error(path+" is not an allowed value.");
  if(typeof value==="number"&&schema.minimum!=null&&value<schema.minimum)throw new Error(path+" is below the minimum.");
  if(typeof value==="number"&&schema.maximum!=null&&value>schema.maximum)throw new Error(path+" exceeds the maximum.");
}

export async function invokeTool(db,env,serverId,toolName,args) {
  const server=await getMCP(db,serverId);
  if(!server||!server.enabled)throw new Error("MCP server is disabled or missing.");
  const tool=(server.tools||[]).find(t=>t.name===toolName&&t.enabled!==false);
  if(!tool)throw new Error("MCP tool is disabled or missing.");
  validateSchema(tool.inputSchema,args||{});
  const headers=await authHeaders(server,env);
  let session=await getMCPSession(db,serverId);
  if(!session){await initialize(db,server,headers);session=await getMCPSession(db,serverId);}
  let result;
  try {
    result=await postRPC(db,server,headers,"tools/call",{name:toolName,arguments:args||{}},crypto.randomUUID(),session?.session_id||null);
  } catch(error) {
    if(!/session expired/i.test(error.message||""))throw error;
    await initialize(db,server,headers);
    session=await getMCPSession(db,serverId);
    result=await postRPC(db,server,headers,"tools/call",{name:toolName,arguments:args||{}},crypto.randomUUID(),session?.session_id||null);
  }
  return {text:bounded(result.result?.content??result.result??{}),isError:!!result.result?.isError};
}
