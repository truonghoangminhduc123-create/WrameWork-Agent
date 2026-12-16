import { getMCP, saveOAuthCache, saveMCP } from "./db.js";

const MCP_VERSION = "2025-06-18";
const MAX_TOOL_OUTPUT = 50 * 1024;

function truncate(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (new TextEncoder().encode(text).length <= MAX_TOOL_OUTPUT) return text;
  let out = text;
  while (new TextEncoder().encode(out).length > MAX_TOOL_OUTPUT - 64) out = out.slice(0, Math.floor(out.length * 0.9));
  return out + "\n[Truncated: MCP result exceeded 50 KB]";
}

async function oauthToken(db, server) {
  const cfg = server.auth_config || {};
  const cached = server.oauth_cache;
  if (cached?.access_token && cached.expires_at > Date.now() + 30000) return cached.access_token;
  if (!cfg.token_url || !cfg.client_id || !cfg.client_secret) throw new Error("OAuth configuration is incomplete");
  const body = new URLSearchParams({ grant_type: "client_credentials", client_id: cfg.client_id, client_secret: cfg.client_secret });
  if (cfg.scope) body.set("scope", cfg.scope);
  const response = await fetch(cfg.token_url, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" }, body, signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error("OAuth token endpoint returned HTTP " + response.status);
  const data = await response.json();
  if (!data.access_token) throw new Error("OAuth response did not contain access_token");
  await saveOAuthCache(db, server.id, { access_token: data.access_token, expires_at: Date.now() + Number(data.expires_in || 3600) * 1000 });
  return data.access_token;
}

async function headersFor(db, server) {
  const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": MCP_VERSION };
  if (server.auth_type === "bearer" && server.auth_config?.token) headers.Authorization = "Bearer " + server.auth_config.token;
  if (server.auth_type === "oauth") headers.Authorization = "Bearer " + await oauthToken(db, server);
  return headers;
}

async function parseMCPResponse(response) {
  const type = response.headers.get("content-type") || "";
  if (type.includes("text/event-stream")) {
    const text = await response.text();
    const dataLines = text.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trim());
    const payloads = dataLines.filter(Boolean).map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
    if (!payloads.length) throw new Error("MCP SSE response contained no JSON data");
    return payloads[payloads.length - 1];
  }
  return response.json();
}

async function rpc(server, headers, method, params = {}, id = 1, sessionId = null) {
  const h = { ...headers };
  if (sessionId) h["MCP-Session-Id"] = sessionId;
  const response = await fetch(server.url, { method: "POST", headers: h, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }), signal: AbortSignal.timeout(45000) });
  if (!response.ok) throw new Error("MCP HTTP " + response.status + " for " + method);
  const data = await parseMCPResponse(response);
  if (data.error) throw new Error(data.error.message || "MCP JSON-RPC error");
  return { result: data.result, sessionId: response.headers.get("MCP-Session-Id") || sessionId };
}

export async function syncTools(db, serverInput) {
  const server = { ...serverInput, id: serverInput.id || crypto.randomUUID() };
  if (!server.url?.startsWith("https://")) throw new Error("MCP endpoint must use HTTPS");
  const headers = await headersFor(db, server);
  const init = await rpc(server, headers, "initialize", { protocolVersion: MCP_VERSION, capabilities: {}, clientInfo: { name: "WrameWork AI", version: "1.0.0" } }, 1);
  const sessionId = init.sessionId;
  const h = { ...headers, "MCP-Protocol-Version": init.result?.protocolVersion || MCP_VERSION };
  const listed = await rpc(server, h, "tools/list", {}, 2, sessionId);
  const tools = (listed.result?.tools || []).map(tool => ({ name: tool.name, description: tool.description || "", inputSchema: tool.inputSchema || { type: "object", properties: {} }, enabled: true }));
  await saveMCP(db, { ...server, tools });
  return { id: server.id, serverInfo: init.result?.serverInfo || null, tools };
}

export async function callMCPTool(db, serverId, toolName, args) {
  const server = await getMCP(db, serverId);
  if (!server || !server.enabled) throw new Error("MCP server is missing or disabled");
  const tool = (server.tools || []).find(t => t.name === toolName && t.enabled !== false);
  if (!tool) throw new Error("Tool is unavailable or disabled: " + toolName);
  const headers = await headersFor(db, server);
  const result = await rpc(server, headers, "tools/call", { name: toolName, arguments: args || {} }, Date.now() % 100000000);
  return truncate(result.result?.content ?? result.result ?? {});
}

export async function discoverTools(db) {
  const { results = [] } = await db.prepare("SELECT id,name,tools_json FROM mcp_servers WHERE enabled=1").all();
  const all = [];
  for (const row of results) {
    let tools = [];
    try { tools = JSON.parse(row.tools_json || "[]"); } catch {}
    for (const tool of tools) if (tool.enabled !== false) all.push({ ...tool, server_id: row.id, server_name: row.name });
  }
  return all;
}
