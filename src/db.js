const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT NOT NULL,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
  `CREATE TABLE IF NOT EXISTS auth_attempts(key_hash TEXT PRIMARY KEY,attempts INTEGER NOT NULL DEFAULT 0,window_started INTEGER NOT NULL,blocked_until INTEGER NOT NULL DEFAULT 0,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
  `CREATE TABLE IF NOT EXISTS mcp_servers(id TEXT PRIMARY KEY,name TEXT NOT NULL,url TEXT NOT NULL,protocol TEXT NOT NULL DEFAULT 'streamable-http',auth_type TEXT NOT NULL DEFAULT 'none',auth_config TEXT NOT NULL DEFAULT '{}',tools_json TEXT NOT NULL DEFAULT '[]',enabled INTEGER NOT NULL DEFAULT 1,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
  `CREATE TABLE IF NOT EXISTS mcp_sessions(server_id TEXT PRIMARY KEY,session_id TEXT,protocol_version TEXT,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
  `CREATE TABLE IF NOT EXISTS mcp_oauth_states(state TEXT PRIMARY KEY,server_id TEXT NOT NULL,verifier_box TEXT NOT NULL,config_box TEXT NOT NULL,redirect_uri TEXT NOT NULL,expires_at INTEGER NOT NULL,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
  `CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY,title TEXT NOT NULL DEFAULT 'New chat',status TEXT NOT NULL DEFAULT 'idle',effort TEXT NOT NULL DEFAULT 'medium',workflow_id TEXT,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
  `CREATE TABLE IF NOT EXISTS workflow_slots(slot INTEGER PRIMARY KEY CHECK(slot IN (1,2)),session_id TEXT NOT NULL UNIQUE,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
  `CREATE TABLE IF NOT EXISTS messages(id TEXT PRIMARY KEY,session_id TEXT NOT NULL,role TEXT NOT NULL,content TEXT NOT NULL DEFAULT '',detail_json TEXT,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,FOREIGN KEY(session_id) REFERENCES sessions(id) ON DELETE CASCADE)`,
  `CREATE TABLE IF NOT EXISTS session_summaries(session_id TEXT PRIMARY KEY,summary TEXT NOT NULL,through_message_id TEXT,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
  `CREATE TABLE IF NOT EXISTS tool_runs(idempotency_key TEXT PRIMARY KEY,session_id TEXT NOT NULL,server_id TEXT NOT NULL,tool_name TEXT NOT NULL,status TEXT NOT NULL,result TEXT,error TEXT,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
  `CREATE INDEX IF NOT EXISTS idx_messages_session_created ON messages(session_id,created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at)`,
  `CREATE INDEX IF NOT EXISTS idx_tool_runs_session ON tool_runs(session_id,created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_auth_attempts_updated ON auth_attempts(updated_at)`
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
  await db.prepare(
    "INSERT INTO settings(key,value,updated_at) VALUES(?,?,CURRENT_TIMESTAMP) " +
    "ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=CURRENT_TIMESTAMP"
  ).bind(key, JSON.stringify(value)).run();
}

export async function getLoginAttempt(db, keyHash) {
  return db.prepare("SELECT * FROM auth_attempts WHERE key_hash=?").bind(keyHash).first();
}

export async function recordLoginFailure(db, keyHash, nowSeconds) {
  const existing = await getLoginAttempt(db, keyHash);
  const activeWindow = existing && Number(existing.window_started) > nowSeconds - 900;
  const attempts = activeWindow ? Number(existing.attempts || 0) + 1 : 1;
  const windowStarted = activeWindow ? Number(existing.window_started) : nowSeconds;
  const blockedUntil = attempts >= 8 ? Math.max(Number(existing?.blocked_until || 0), nowSeconds + 900) : 0;
  await db.prepare(
    `INSERT INTO auth_attempts(key_hash,attempts,window_started,blocked_until,updated_at)
     VALUES(?,?,?,?,CURRENT_TIMESTAMP)
     ON CONFLICT(key_hash) DO UPDATE SET attempts=excluded.attempts,
     window_started=excluded.window_started,blocked_until=excluded.blocked_until,updated_at=CURRENT_TIMESTAMP`
  ).bind(keyHash, attempts, windowStarted, blockedUntil).run();
  return { attempts, blockedUntil };
}

export async function clearLoginAttempt(db, keyHash) {
  await db.prepare("DELETE FROM auth_attempts WHERE key_hash=?").bind(keyHash).run();
}

export async function createSession(db, title, effort) {
  const id = newId();
  await db.prepare("INSERT INTO sessions(id,title,effort) VALUES(?,?,?)")
    .bind(id, String(title || "New chat").slice(0, 100), effort).run();
  return id;
}

export async function getSession(db, id) {
  return db.prepare("SELECT * FROM sessions WHERE id=?").bind(id).first();
}

export async function claimSession(db, id) {
  const result = await db.prepare(
    "UPDATE sessions SET status='running',updated_at=CURRENT_TIMESTAMP WHERE id=? AND status!='running'"
  ).bind(id).run();
  return (result.meta?.changes || 0) > 0;
}

export async function updateSession(db, id, patch) {
  const allowed = ["status", "workflow_id", "title", "effort"];
  const set = [];
  const values = [];
  for (const key of allowed) {
    if (patch[key] !== undefined) {
      set.push(key + "=?");
      values.push(patch[key]);
    }
  }
  if (!set.length) return;
  set.push("updated_at=CURRENT_TIMESTAMP");
  values.push(id);
  await db.prepare("UPDATE sessions SET " + set.join(",") + " WHERE id=?").bind(...values).run();
}

export async function addMessage(db, sessionId, role, content, detail = null) {
  const id = newId();
  await db.prepare(
    "INSERT INTO messages(id,session_id,role,content,detail_json) VALUES(?,?,?,?,?)"
  ).bind(id, sessionId, role, String(content ?? ""),
    detail == null ? null : JSON.stringify(detail)).run();
  await db.prepare("UPDATE sessions SET updated_at=CURRENT_TIMESTAMP WHERE id=?").bind(sessionId).run();
  return id;
}

export async function getMessages(db, sessionId, limit = 500) {
  const boundedLimit = Math.min(500, Math.max(1, Number(limit) || 200));
  const { results = [] } = await db.prepare(
    "SELECT * FROM messages WHERE session_id=? ORDER BY created_at DESC,rowid DESC LIMIT ?"
  ).bind(sessionId, boundedLimit).all();
  return results.reverse().map(row => ({ ...row, detail: safeJSON(row.detail_json) }));
}

export async function listSessions(db) {
  const { results = [] } = await db.prepare(
    "SELECT id,title,status,effort,created_at,updated_at FROM sessions ORDER BY updated_at DESC LIMIT 100"
  ).all();
  return results;
}

export async function listMCP(db) {
  const { results = [] } = await db.prepare("SELECT * FROM mcp_servers ORDER BY created_at DESC").all();
  return results.map(row => ({
    ...row,
    auth_config: safeJSON(row.auth_config),
    tools: safeJSON(row.tools_json) || []
  }));
}

export async function getMCP(db, id) {
  const row = await db.prepare("SELECT * FROM mcp_servers WHERE id=?").bind(id).first();
  return row ? {
    ...row,
    auth_config: safeJSON(row.auth_config),
    tools: safeJSON(row.tools_json) || []
  } : null;
}

export async function saveMCP(db, server) {
  const id = server.id || newId();
  await db.prepare(`
    INSERT INTO mcp_servers(id,name,url,protocol,auth_type,auth_config,tools_json,enabled,updated_at)
    VALUES(?,?,?,'streamable-http',?,?,?,?,CURRENT_TIMESTAMP)
    ON CONFLICT(id) DO UPDATE SET
      name=excluded.name,url=excluded.url,protocol=excluded.protocol,
      auth_type=excluded.auth_type,auth_config=excluded.auth_config,
      tools_json=excluded.tools_json,enabled=excluded.enabled,
      updated_at=CURRENT_TIMESTAMP
  `).bind(
    id, server.name, server.url, server.auth_type || "none",
    JSON.stringify(server.auth_config || {}), JSON.stringify(server.tools || []),
    server.enabled === false ? 0 : 1
  ).run();
  return id;
}

export async function deleteMCP(db, id) {
  await db.batch([
    db.prepare("DELETE FROM mcp_servers WHERE id=?").bind(id),
    db.prepare("DELETE FROM mcp_sessions WHERE server_id=?").bind(id)
  ]);
}

export async function setMCPSession(db, id, sessionId, version) {
  await db.prepare(
    `INSERT INTO mcp_sessions(server_id,session_id,protocol_version,updated_at)
     VALUES(?,?,?,CURRENT_TIMESTAMP)
     ON CONFLICT(server_id) DO UPDATE SET session_id=excluded.session_id,
     protocol_version=excluded.protocol_version,updated_at=CURRENT_TIMESTAMP`
  ).bind(id, sessionId, version || "2025-06-18").run();
}

export async function getMCPSession(db, id) {
  return db.prepare("SELECT * FROM mcp_sessions WHERE server_id=?").bind(id).first();
}

export async function getSummary(db, id) {
  return db.prepare("SELECT * FROM session_summaries WHERE session_id=?").bind(id).first();
}

export async function saveSummary(db, id, summary, throughId) {
  await db.prepare(
    `INSERT INTO session_summaries(session_id,summary,through_message_id,updated_at)
     VALUES(?,?,?,CURRENT_TIMESTAMP)
     ON CONFLICT(session_id) DO UPDATE SET summary=excluded.summary,
     through_message_id=excluded.through_message_id,updated_at=CURRENT_TIMESTAMP`
  ).bind(id, summary, throughId || null).run();
}

export async function beginToolRun(db, key, sessionId, serverId, toolName) {
  const inserted = await db.prepare(
    "INSERT OR IGNORE INTO tool_runs(idempotency_key,session_id,server_id,tool_name,status) VALUES(?,?,?,?,'claimed')"
  ).bind(key, sessionId, serverId, toolName).run();
  const row = await db.prepare("SELECT * FROM tool_runs WHERE idempotency_key=?").bind(key).first();
  return { ...row, created: (inserted.meta?.changes || 0) > 0 };
}

export async function getToolRun(db, key) {
  return db.prepare("SELECT * FROM tool_runs WHERE idempotency_key=?").bind(key).first();
}

export async function markToolExecuting(db, key) {
  const result = await db.prepare(
    "UPDATE tool_runs SET status='executing',updated_at=CURRENT_TIMESTAMP WHERE idempotency_key=? AND status='claimed'"
  ).bind(key).run();
  return { changed: (result.meta?.changes || 0) > 0 };
}

export async function finishToolRun(db, key, result, error = null) {
  await db.prepare(
    "UPDATE tool_runs SET status=?,result=?,error=?,updated_at=CURRENT_TIMESTAMP WHERE idempotency_key=?"
  ).bind(
    error ? "failed" : "completed",
    result == null ? null : String(result),
    error ? String(error) : null,
    key
  ).run();
}

export async function databaseUsage(db) {
  try {
    // D1 exposes the allocated database size in query metadata. PRAGMA page_count
    // is not consistently available through the Workers binding API.
    const result = await db.prepare("SELECT 1 AS ok").all();
    const bytes = Number(result.meta?.size_after);
    if (!Number.isFinite(bytes) || bytes < 0) throw new Error("D1 size_after metadata is unavailable.");
    const limitBytes = 500 * 1024 * 1024;
    return {
      bytes, limitBytes,
      percent: Math.min(100, bytes / limitBytes * 100),
      available: true,
      source: "D1 query metadata",
      note: "Allocated D1 size from query metadata. 500 MB is the Free-plan per-database limit; Paid plans allow up to 10 GB."
    };
  } catch (error) {
    return {
      bytes: null, limitBytes: 500 * 1024 * 1024, percent: null,
      available: false,
      note: "D1 did not return size_after metadata: " + String(error?.message || error)
    };
  }
}

export async function cleanupOldLogs(db) {
  const usage = await databaseUsage(db);
  if (!usage.available || usage.percent < 85) {
    await db.prepare("DELETE FROM auth_attempts WHERE updated_at < datetime('now','-1 day')").run();
    return { deleted: 0, usage };
  }

  const messages = await db.prepare(
    "DELETE FROM messages WHERE id IN (SELECT id FROM messages WHERE role IN ('event','tool') ORDER BY created_at ASC LIMIT 1000)"
  ).run();
  const runs = await db.prepare(
    "DELETE FROM tool_runs WHERE status IN ('completed','failed') AND created_at < datetime('now','-30 days')"
  ).run();
  const attempts = await db.prepare(
    "DELETE FROM auth_attempts WHERE updated_at < datetime('now','-1 day')"
  ).run();

  return {
    deleted: (messages.meta?.changes || 0) + (runs.meta?.changes || 0) + (attempts.meta?.changes || 0),
    usage: await databaseUsage(db)
  };
}

function safeJSON(value) {
  try { return value ? JSON.parse(value) : null; }
  catch { return null; }
}


export async function deleteSession(db, id) {
  await db.batch([
    db.prepare("DELETE FROM tool_runs WHERE session_id=?").bind(id),
    db.prepare("DELETE FROM session_summaries WHERE session_id=?").bind(id),
    db.prepare("DELETE FROM messages WHERE session_id=?").bind(id),
    db.prepare("DELETE FROM sessions WHERE id=?").bind(id)
  ]);
}

export async function claimProcessSlot(db, sessionId) {
  const result = await db.prepare(
    "INSERT OR IGNORE INTO workflow_slots(slot,session_id) " +
    "SELECT slot, ? FROM (SELECT 1 AS slot UNION ALL SELECT 2) AS available " +
    "WHERE NOT EXISTS(SELECT 1 FROM workflow_slots WHERE slot=available.slot) " +
    "ORDER BY slot LIMIT 1"
  ).bind(sessionId).run();
  return (result.meta?.changes || 0) > 0;
}
export async function releaseProcessSlot(db, sessionId) {
  await db.prepare("DELETE FROM workflow_slots WHERE session_id=?").bind(sessionId).run();
}
