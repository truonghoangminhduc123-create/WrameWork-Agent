import React,{useEffect,useMemo,useState} from "react";
import{createRoot}from"react-dom/client";
import{ChatProvider}from"@anter-ai/ai-chat-sdk";
import{ChatShell}from"@anter-ai/ai-chat-sdk/ui";
import"@anter-ai/ai-chat-sdk/styles.css";
import{WrameAdapter}from"./adapter";
import"./style.css";
function App(){
 const [authenticated,setAuthenticated]=useState<boolean|null>(null),[password,setPassword]=useState(""),[error,setError]=useState("");
 const adapter=useMemo(()=>new WrameAdapter(),[]);
 useEffect(()=>{fetch("/api/sessions",{credentials:"same-origin"}).then(r=>setAuthenticated(r.ok)).catch(()=>setAuthenticated(false));},[]);
 async function login(e:React.FormEvent){e.preventDefault();setError("");const r=await fetch("/api/login",{method:"POST",credentials:"same-origin",headers:{"Content-Type":"application/json"},body:JSON.stringify({password})});const d=await r.json();if(!r.ok){setError(d.error||"Sign in failed");return;}setAuthenticated(true);}
 async function logout(){await fetch("/api/logout",{method:"POST",credentials:"same-origin"});setAuthenticated(false);}
 if(authenticated===null)return <div className="loading">WrameWork-Agent</div>;
 if(!authenticated)return <main className="login"><form onSubmit={login}><div className="brand">W<span>·</span></div><h1>Welcome back</h1><p>Sign in to WrameWork-Agent</p><input type="password" autoComplete="current-password" placeholder="Admin password" value={password} onChange={e=>setPassword(e.target.value)}/>{error&&<small>{error}</small>}<button>Sign in</button></form></main>;
 return <div className="app"><header><b>WrameWork-Agent</b><nav><a href="/admin" target="_blank" rel="noreferrer">Control panel</a><button onClick={logout}>Log out</button></nav></header><section className="chat"><ChatProvider organizationId="wramework-agent" adapter={adapter} config={{theme:"dark",enableArtifacts:false,enableModelSelector:false,enableFileUpload:false,enableTools:false,enableVoiceInput:false,enableSlashCommands:false,enableCommandPalette:true,enableSendButton:true}} strings={{composerPlaceholder:"Message WrameWork-Agent…",footerDisclaimer:"AI responses may contain mistakes.",emptyStateHeading:"What can I help you build today?",newConversation:"New chat"}}><ChatShell/></ChatProvider></section></div>;
}
createRoot(document.getElementById("root")!).render(<App/>);
