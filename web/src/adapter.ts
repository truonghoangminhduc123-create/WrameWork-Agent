import type { ChatAdapter, MessagePayload, SessionConfig, SessionList, SessionWithMessages, SendMessageOptions } from "@anter-ai/ai-chat-sdk/types";

async function api(path:string, init:RequestInit={}) {
  const response=await fetch("/api"+path,{...init,credentials:"same-origin",headers:{"Content-Type":"application/json",...(init.headers||{})}});
  const data=await response.json().catch(()=>({error:"Invalid server response"}));
  if(!response.ok) throw new Error(data.error||"Request failed");
  return data;
}
const asSession=(s:any)=>({sessionId:s.id,title:s.title||"New chat",updatedAt:s.updated_at||s.created_at||new Date().toISOString(),status:"active" as const});
export class WrameAdapter implements ChatAdapter {
  async createSession(config:SessionConfig):Promise<string>{
    const d=await api("/sessions",{method:"POST",body:JSON.stringify({title:config.title||"New chat"})});return d.session_id;
  }
  async listSessions():Promise<SessionList>{
    const d=await api("/sessions");return {sessions:(d.sessions||[]).map(asSession),total:(d.sessions||[]).length,page:1};
  }
  async loadSession(id:string):Promise<SessionWithMessages>{
    const d=await api("/sessions/"+encodeURIComponent(id));
    return {...asSession(d.session),messages:(d.messages||[]).filter((m:any)=>m.role==="user"||m.role==="assistant").map((m:any)=>({id:m.id,content:m.content||"",role:m.role,timestamp:new Date(m.created_at||Date.now())}))};
  }
  async updateSession(id:string,patch:any):Promise<void>{await api("/sessions/"+encodeURIComponent(id),{method:"PATCH",body:JSON.stringify(patch)});}
  async deleteSession(id:string):Promise<void>{await api("/sessions/"+encodeURIComponent(id),{method:"DELETE"});}
  async sendMessage(payload:MessagePayload,options?:SendMessageOptions):Promise<ReadableStream<Uint8Array>>{
    const start=await api("/chat",{method:"POST",body:JSON.stringify({session_id:payload.sessionId,message:payload.message,effort:"medium"})});
    return new ReadableStream<Uint8Array>({
      async start(controller){
        const enc=new TextEncoder();const send=(event:string,data:any)=>controller.enqueue(enc.encode("event: "+event+"\ndata: "+JSON.stringify(data)+"\n\n"));
        try{
          send("started",{executionId:start.workflow_id});
          let lastAssistant="",lastMessageCount=0,finished=false;
          const deadline=Date.now()+12*60*1000;
          while(!finished&&Date.now()<deadline){
            if(options?.signal?.aborted) throw new DOMException("Aborted","AbortError");
            const d=await api("/sessions/"+encodeURIComponent(payload.sessionId),{signal:options?.signal});
            const messages=d.messages||[];
            for(const m of messages.slice(lastMessageCount)){
              if(m.role==="event") send("step",{step:{type:"tool_call",label:String(m.content||"Agent activity").slice(0,120),detail:m.content||"",status:"done",step_id:m.id}});
            }
            lastMessageCount=messages.length;
            const assistant=[...messages].reverse().find((m:any)=>m.role==="assistant");
            if(assistant&&assistant.content!==lastAssistant){lastAssistant=assistant.content;send("content",{content:lastAssistant});}
            finished=d.session.status==="completed"||d.session.status==="failed";
            if(d.session.status==="failed"&&!assistant){send("error",{error:messages.filter((m:any)=>m.role==="event").at(-1)?.content||"Agent workflow failed"});break;}
            if(!finished) await new Promise((resolve,reject)=>{const t=setTimeout(resolve,1200);options?.signal?.addEventListener("abort",()=>{clearTimeout(t);reject(new DOMException("Aborted","AbortError"));},{once:true});});
          }
          if(!finished) send("error",{error:"Workflow is still running. Reload this conversation to check its status."});
          else send("done",{isComplete:true});
        }catch(error:any){if(error?.name!=="AbortError")send("error",{error:error?.message||"Chat request failed"});}
        finally{controller.close();}
      }
    });
  }
}
