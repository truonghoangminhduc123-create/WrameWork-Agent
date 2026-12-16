import { getSetting, putSetting, listMCP, saveMCP } from "./db.js";
import { seal } from "./security.js";

export async function migrateLegacySecrets(db,env) {
  if(!env.ENCRYPTION_KEY)return {migrated:false,reason:"ENCRYPTION_KEY is not configured"};
  let count=0;
  const llm=await getSetting(db,"llm",null);
  if(llm&&!llm.api_key_box){
    if(llm.api_key_encrypted?.iv&&llm.api_key_encrypted?.data){
      llm.api_key_box={v:1,iv:llm.api_key_encrypted.iv,data:llm.api_key_encrypted.data};
      delete llm.api_key_encrypted;
      delete llm.api_key;
      await putSetting(db,"llm",llm);
      count++;
    } else if(typeof llm.api_key==="string"&&llm.api_key){
      llm.api_key_box=await seal(llm.api_key,env.ENCRYPTION_KEY);
      delete llm.api_key;
      await putSetting(db,"llm",llm);
      count++;
    }
  }
  for(const server of await listMCP(db)){
    const cfg=server.auth_config||{};
    const tools=(server.tools||[]).map(t=>({...t,api_name:t.api_name||("mcp_"+server.id.replace(/[^a-zA-Z0-9]/g,"").slice(0,10)+"_"+String(t.name).replace(/[^a-zA-Z0-9_-]/g,"_")).slice(0,64),enabled:t.enabled!==false}));
    if(!cfg.encrypted || tools.some((t,i)=>t.api_name!==(server.tools||[])[i]?.api_name)){
      let oauthCache=null;
      try{oauthCache=server.oauth_cache?JSON.parse(server.oauth_cache):null}catch{}
      const merged={...cfg};
      if(oauthCache&&!merged.cached)merged.cached=oauthCache;
      const encrypted=cfg.encrypted?cfg.encrypted:await seal(merged,env.ENCRYPTION_KEY);
      await saveMCP(db,{...server,auth_config:{encrypted},tools});
      count++;
    }
  }
  return {migrated:count>0,count};
}
