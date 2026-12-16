const SCHEMA = [
`CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT NOT NULL,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
`CREATE TABLE IF NOT EXISTS mcp_servers(id TEXT PRIMARY KEY,name TEXT NOT NULL,url TEXT NOT NULL,protocol TEXT NOT NULL DEFAULT 'streamable-http',auth_type TEXT NOT NULL DEFAULT 'none',auth_config TEXT NOT NULL DEFAULT '{}',tools_json TEXT NOT NULL DEFAULT '[]',enabled INTEGER NOT NULL DEFAULT 1,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
`CREATE TABLE IF NOT EXISTS mcp_sessions(server_id TEXT PRIMARY KEY,session_id TEXT,protocol_version TEXT,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
`CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY,title TEXT NOT NULL DEFAULT 'New chat',status TEXT NOT NULL DEFAULT 'idle',effort TEXT NOT NULL DEFAULT 'medium',workflow_id TEXT,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
`CREATE TABLE IF NOT EXISTS messages(id TEXT PRIMARY KEY,session_id TEXT NOT NULL,role TEXT NOT NULL,content TEXT NOT NULL DEFAULT '',detail_json TEXT,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE)`,
`CREATE TABLE IF NOT EXISTS session_summaries(session_id TEXT PRIMARY KEY,summary TEXT NOT NULL,through_message_id TEXT,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
`CREATE TABLE IF NOT EXISTS tool_runs(idempotency_key TEXT PRIMARY KEY,session_id TEXT NOT NULL,server_id TEXT NOT NULL,tool_name TEXT NOT NULL,status TEXT NOT NULL,result TEXT,error TEXT,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
`CREATE INDEX IF NOT EXISTS idx_messages_session_created ON messages(session_id,created_at)`,
`CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at)`,
`CREATE INDEX IF NOT EXISTS idx_tool_runs_session ON tool_runs(session_id,created_at)`
];

export async function initDB(db) {
  for (const sql of SCHEMA) await db.prepare(sql).run();
}

export const newId = () => crypto.randomUUID();

export async function getSetting(db, key, fallback = null) {
  const row = await db.prepare("SELECT value FROM settings WHERE key=?").bind(key).first();
  if (!row) return fallback;
  try { return JSON.parse(row.value); } catch { return fallback; }
}
export async function putSetting(db, key, value) {
  await db.prepare("INSERT INTO settings(key,value,updated_at) VALUES(?,?,CURRENT_TIMESTAMP) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=CURRENT_TIMESTAMP")
    .bind(key, JSON.stringify(value)).run();
}
export async function createSession(db, title, effort) {
  const id = newId();
  await db.prepare("INSERT INTO sessions(id,title,effort) VALUES(?,?,?)").bind(id, String(title || "New chat").slice(0,100), effort).run();
  return id;
}
export async function getSession(db, id) { return db.prepare("SELECT * FROM sessions WHERE id=?").bind(id).first(); }
export async function claimSession(db,id) {
  const r=await db.prepare("UPDATE sessions SET status='running',updated_at=CURRENT_TIMESTAMP WHERE id=? AND status!='running'").bind(id).run();
  return (r.meta?.changes||0)>0;
}
export async function updateSession(db, id, patch) {
  const allowed = ["status","workflow_id","title"];
  const set=[], vals=[];
  for (const k of allowed) if (patch[k] !== undefined) { set.push(k+"=?"); vals.push(patch[k]); }
  if (!set.length) return;
  set.push("updated_at=CURRENT_TIMESTAMP"); vals.push(id);
  await db.prepare("UPDATE sessions SET "+set.join(",")+" WHERE id=?").bind(...vals).run();
}
export async function addMessage(db, sessionId, role, content, detail = null) {
  const id = newId();
  await db.prepare("INSERT INTO messages(id,session_id,role,content,detail_json) VALUES(?,?,?,?,?)")
    .bind(id,sessionId,role,String(content ?? ""),detail == null ? null : JSON.stringify(detail)).run();
  await db.prepare("UPDATE sessions SET updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(sessionId).run();
  return id;
}
export async function getMessages(db, sessionId, limit = 500) {
  const {results=[]}=await db.prepare("SELECT * FROM messages WHERE session_id=? ORDER BY created_at DESC,rowid DESC LIMIT ?")
    .bind(sessionId,Math.min(500,Math.max(1,limit))).all();
  return results.reverse().map(x=>({...x,detail:safeJSON(x.detail_json)}));
}
export async function listSessions(db) {
  const {results=[]}=await db.prepare("SELECT id,title,status,effort,created_at,updated_at FROM sessions ORDER BY updated_at DESC LIMIT 100").all();
  return results;
}
export async function listMCP(db) {
  const {results=[]}=await db.prepare("SELECT * FROM mcp_servers ORDER BY created_at DESC").all();
  return results.map(x=>({...x,auth_config:safeJSON(x.auth_config),tools:safeJSON(x.tools_json)||[]}));
}
export async function getMCP(db,id) {
  const x=await db.prepare("SELECT * FROM mcp_servers WHERE id=?").bind(id).first();
  return x?{...x,auth_config:safeJSON(x.auth_config),tools:safeJSON(x.tools_json)||[]}:null;
}
export async function saveMCP(db,s) {
  const id=s.id||newId();
  await db.prepare(`INSERT INTO mcp_servers(id,name,url,protocol,auth_type,auth_config,tools_json,enabled,updated_at)
  VALUES(?,?,?,'streamable-http',?,?,?,?,CURRENT_TIMESTAMP)
  ON CONFLICT(id) DO UPDATE SET name=excluded.name,url=excluded.url,protocol=excluded.protocol,auth_type=excluded.auth_type,auth_config=excluded.auth_config,tools_json=excluded.tools_json,enabled=excluded.enabled,updated_at=CURRENT_TIMESTAMP`)
  .bind(id,s.name,s.url,s.auth_type||"none",JSON.stringify(s.auth_config||{}),JSON.stringify(s.tools||[]),s.enabled===false?0:1).run();
  return id;
}
export async function deleteMCP(db,id) {
  await db.batch([
    db.prepare("DELETE FROM mcp_servers WHERE id=?").bind(id),
    db.prepare("DELETE FROM mcp_sessions WHERE server_id=?").bind(id)
  ]);
}
export async function setMCPSession(db,id,sessionId,version) {
  await db.prepare("INSERT INTO mcp_sessions(server_id,session_id,protocol_version,updated_at) VALUES(?,?,?,CURRENT_TIMESTAMP) ON CONFLICT(server_id) DO UPDATE SET session_id=excluded.session_id,protocol_version=excluded.protocol_version,updated_at=CURRENT_TIMESTAMP")
    .bind(id,sessionId,version||"2025-06-18").run();
}
export async function getMCPSession(db,id) { return db.prepare("SELECT * FROM mcp_sessions WHERE server_id=?").bind(id).first(); }
export async function getSummary(db,id) { return db.prepare("SELECT * FROM session_summaries WHERE session_id=?").bind(id).first(); }
export async function saveSummary(db,id,summary,throughId) {
  await db.prepare("INSERT INTO session_summaries(session_id,summary,through_message_id,updated_at) VALUES(?,?,?,CURRENT_TIMESTAMP) ON CONFLICT(session_id) DO UPDATE SET summary=excluded.summary,through_message_id=excluded.through_message_id,updated_at=CURRENT_TIMESTAMP")
    .bind(id,summary,throughId||null).run();
}
export async function beginToolRun(db,key,sessionId,serverId,toolName) {
  const inserted=await db.prepare("INSERT OR IGNORE INTO tool_runs(idempotency_key,session_id,server_id,tool_name,status) VALUES(?,?,?,?,'running')")
    .bind(key,sessionId,serverId,toolName).run();
  const row=await db.prepare("SELECT * FROM tool_runs WHERE idempotency_key=?").bind(key).first();
  return {...row,created:(inserted.meta?.changes||0)>0};
}
export async function finishToolRun(db,key,result,error=null) {
  await db.prepare("UPDATE tool_runs SET status=?,result=?,error=?,updated_at=CURRENT_TIMESTAMP WHERE idempotency_key=?")
    .bind(error?"failed":"completed",result==null?null:String(result),error?String(error):null,key).run();
}
export async function databaseUsage(db) {
  try {
    const count=await db.prepare("PRAGMA page_count").first(), size=await db.prepare("PRAGMA page_size").first();
    const bytes=Number(count?.page_count||0)*Number(size?.page_size||0);
    return {bytes,limitBytes:500*1024*1024,percent:Math.min(100,bytes/(500*1024*1024)*100),available:true,note:"SQLite page estimate; not a billing meter."};
  } catch {
    return {bytes:null,limitBytes:500*1024*1024,percent:null,available:false,note:"This D1 environment did not expose SQLite page statistics."};
  }
}
export async function cleanupOldLogs(db) {
  const usage=await databaseUsage(db);
  if(!usage.available||usage.percent<85)return {deleted:0,usage};
  const messages=await db.prepare("DELETE FROM messages WHERE id IN (SELECT id FROM messages WHERE role IN ('event','tool') ORDER BY created_at ASC LIMIT 1000)").run();
  const runs=await db.prepare("DELETE FROM tool_runs WHERE status!='running' AND created_at < datetime('now','-30 days')").run();
  return {deleted:(messages.meta?.changes||0)+(runs.meta?.changes||0),usage:await databaseUsage(db)};
}

function safeJSON(v){try{return v?JSON.parse(v):null}catch{return null}}
