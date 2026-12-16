const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS mcp_servers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    url TEXT NOT NULL,
    protocol TEXT NOT NULL DEFAULT 'streamable-http',
    auth_type TEXT NOT NULL DEFAULT 'none',
    auth_config TEXT NOT NULL DEFAULT '{}',
    oauth_cache TEXT,
    tools_json TEXT NOT NULL DEFAULT '[]',
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT 'New chat',
    status TEXT NOT NULL DEFAULT 'idle',
    effort TEXT NOT NULL DEFAULT 'medium',
    workflow_id TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL DEFAULT '',
    detail_json TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE
  )`,
  `CREATE INDEX IF NOT EXISTS idx_messages_session_created ON messages(session_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at)`
];

export async function initDB(db) {
  for (const sql of SCHEMA) await db.prepare(sql).run();
}

export const id = () => crypto.randomUUID();

export async function getSetting(db, key, fallback = null) {
  const row = await db.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first();
  return row ? JSON.parse(row.value) : fallback;
}

export async function putSetting(db, key, value) {
  await db.prepare("INSERT INTO settings(key,value,updated_at) VALUES(?,?,CURRENT_TIMESTAMP) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=CURRENT_TIMESTAMP")
    .bind(key, JSON.stringify(value)).run();
}

export async function addMessage(db, sessionId, role, content, detail = null) {
  const messageId = id();
  await db.prepare("INSERT INTO messages(id,session_id,role,content,detail_json) VALUES(?,?,?,?,?)")
    .bind(messageId, sessionId, role, String(content ?? ""), detail == null ? null : JSON.stringify(detail)).run();
  await db.prepare("UPDATE sessions SET updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(sessionId).run();
  return messageId;
}

export async function getSession(db, sessionId) {
  return db.prepare("SELECT * FROM sessions WHERE id=?").bind(sessionId).first();
}

export async function getMessages(db, sessionId, limit = 200) {
  const { results = [] } = await db.prepare("SELECT * FROM messages WHERE session_id=? ORDER BY created_at DESC LIMIT ?")
    .bind(sessionId, Math.min(Math.max(limit, 1), 500)).all();
  return results.reverse().map(m => ({ ...m, detail: m.detail_json ? safeJSON(m.detail_json) : null }));
}

export async function listSessions(db) {
  const { results = [] } = await db.prepare("SELECT id,title,status,effort,created_at,updated_at FROM sessions ORDER BY updated_at DESC LIMIT 100").all();
  return results;
}

export async function createSession(db, title, effort) {
  const sessionId = id();
  await db.prepare("INSERT INTO sessions(id,title,effort) VALUES(?,?,?)").bind(sessionId, title.slice(0, 120) || "New chat", effort).run();
  return sessionId;
}

export async function updateSession(db, sessionId, patch) {
  const fields = [];
  const values = [];
  for (const key of ["status", "workflow_id", "title"]) {
    if (patch[key] !== undefined) { fields.push(key + "=?"); values.push(patch[key]); }
  }
  if (!fields.length) return;
  fields.push("updated_at=CURRENT_TIMESTAMP");
  values.push(sessionId);
  await db.prepare("UPDATE sessions SET " + fields.join(",") + " WHERE id=?").bind(...values).run();
}

export async function listMCP(db) {
  const { results = [] } = await db.prepare("SELECT * FROM mcp_servers ORDER BY created_at DESC").all();
  return results.map(row => ({ ...row, auth_config: safeJSON(row.auth_config), tools: safeJSON(row.tools_json), oauth_cache: row.oauth_cache ? safeJSON(row.oauth_cache) : null }));
}

export async function getMCP(db, serverId) {
  const row = await db.prepare("SELECT * FROM mcp_servers WHERE id=?").bind(serverId).first();
  return row ? { ...row, auth_config: safeJSON(row.auth_config), tools: safeJSON(row.tools_json), oauth_cache: row.oauth_cache ? safeJSON(row.oauth_cache) : null } : null;
}

export async function saveMCP(db, server) {
  const serverId = server.id || id();
  await db.prepare(`INSERT INTO mcp_servers(id,name,url,protocol,auth_type,auth_config,tools_json,enabled,updated_at)
    VALUES(?,?,?,?,?,?,?,?,CURRENT_TIMESTAMP)
    ON CONFLICT(id) DO UPDATE SET name=excluded.name,url=excluded.url,protocol=excluded.protocol,auth_type=excluded.auth_type,auth_config=excluded.auth_config,tools_json=excluded.tools_json,enabled=excluded.enabled,updated_at=CURRENT_TIMESTAMP`)
    .bind(serverId, server.name, server.url, "streamable-http", server.auth_type || "none",
      JSON.stringify(server.auth_config || {}), JSON.stringify(server.tools || []), server.enabled === false ? 0 : 1).run();
  return serverId;
}

export async function saveOAuthCache(db, serverId, cache) {
  await db.prepare("UPDATE mcp_servers SET oauth_cache=?,updated_at=CURRENT_TIMESTAMP WHERE id=?")
    .bind(JSON.stringify(cache), serverId).run();
}

export async function deleteMCP(db, serverId) {
  await db.prepare("DELETE FROM mcp_servers WHERE id=?").bind(serverId).run();
}

function safeJSON(value) {
  try { return JSON.parse(value); } catch { return null; }
}

export async function databaseUsage(db) {
  const count = await db.prepare("PRAGMA page_count").first();
  const size = await db.prepare("PRAGMA page_size").first();
  const pages = Number(count?.page_count || 0);
  const pageSize = Number(size?.page_size || 0);
  const bytes = pages * pageSize;
  return { bytes, limitBytes: 500 * 1024 * 1024, percent: Math.min(100, bytes / (500 * 1024 * 1024) * 100) };
}

export async function cleanupOldLogs(db) {
  const usage = await databaseUsage(db);
  if (usage.percent < 85) return { deleted: 0, usage };
  const oldSessions = await db.prepare("SELECT id FROM sessions ORDER BY updated_at ASC LIMIT 20").all();
  let deleted = 0;
  for (const row of oldSessions.results || []) {
    const result = await db.prepare("DELETE FROM messages WHERE session_id=? AND role IN ('tool','event')").bind(row.id).run();
    deleted += result.meta?.changes || 0;
  }
  return { deleted, usage: await databaseUsage(db) };
}
