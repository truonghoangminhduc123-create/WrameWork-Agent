import { initDB, addMessage, createSession, getMessages, getSession, listSessions, updateSession, getSetting, putSetting, listMCP, saveMCP, deleteMCP, databaseUsage, cleanupOldLogs } from "./db.js";
import { syncTools } from "./mcp.js";
import { HTML } from "./ui.js";
export { AgentWorkflow } from "./workflow.js";

const encoder = new TextEncoder();
const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers } });
const cookieName = "wramework_session";
const SESSION_SECONDS = 7 * 24 * 60 * 60;

function constantTimeEqual(a, b) {
  const aa = encoder.encode(a), bb = encoder.encode(b);
  let diff = aa.length ^ bb.length;
  const n = Math.max(aa.length, bb.length);
  for (let i = 0; i < n; i++) diff |= (aa[i] || 0) ^ (bb[i] || 0);
  return diff === 0;
}
async function hmac(secret, value) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(value));
  return btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
async function makeToken(secret) {
  const payload = btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + SESSION_SECONDS, nonce: crypto.randomUUID() })).replace(/=+$/g, "");
  return payload + "." + await hmac(secret, payload);
}
async function validToken(request, secret) {
  const raw = request.headers.get("Cookie") || "";
  const token = raw.split(";").map(x => x.trim()).find(x => x.startsWith(cookieName + "="))?.slice(cookieName.length + 1);
  if (!token) return false;
  const [payload, signature] = token.split(".");
  if (!payload || !signature) return false;
  if (!constantTimeEqual(await hmac(secret, payload), signature)) return false;
  try { return JSON.parse(atob(payload)).exp > Math.floor(Date.now() / 1000); } catch { return false; }
}
function secureCookie(value, maxAge = SESSION_SECONDS) {
  return cookieName + "=" + value + "; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=" + maxAge;
}
async function readBody(request) {
  const length = Number(request.headers.get("Content-Length") || 0);
  if (length > 1024 * 1024) throw new Error("Request body too large");
  return request.json();
}
function checkOrigin(request) {
  const origin = request.headers.get("Origin");
  if (!origin) return true;
  return new URL(origin).host === new URL(request.url).host;
}
async function encryptSecret(secret, keyText) {
  if (!keyText) throw new Error("Set ENCRYPTION_KEY secret before saving provider credentials.");
  const raw = Uint8Array.from(atob(keyText), c => c.charCodeAt(0));
  if (raw.length !== 32) throw new Error("ENCRYPTION_KEY must be base64-encoded 32 bytes.");
  const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoder.encode(secret));
  return { iv: btoa(String.fromCharCode(...iv)), data: btoa(String.fromCharCode(...new Uint8Array(cipher))) };
}
async function decryptSecret(value, keyText) {
  if (!value || !keyText) return "";
  const raw = Uint8Array.from(atob(keyText), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["decrypt"]);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: Uint8Array.from(atob(value.iv), c => c.charCodeAt(0)) }, key, Uint8Array.from(atob(value.data), c => c.charCodeAt(0)));
  return new TextDecoder().decode(plain);
}
async function loadLLM(env) {
  const stored = await getSetting(env.DB, "llm", null);
  if (!stored) return null;
  return { ...stored, api_key: stored.api_key_encrypted ? await decryptSecret(stored.api_key_encrypted, env.ENCRYPTION_KEY) : "" };
}
async function routeAPI(request, env, path) {
  if (!env.user_password) return json({ error: "Server is not configured: missing user_password secret." }, 503);
  if (path === "/login" && request.method === "POST") {
    if (!checkOrigin(request)) return json({ error: "Invalid origin" }, 403);
    const body = await readBody(request);
    if (typeof body.password !== "string" || !constantTimeEqual(body.password, env.user_password)) return json({ error: "Incorrect password" }, 401);
    return json({ ok: true }, 200, { "Set-Cookie": secureCookie(await makeToken(env.user_password)) });
  }
  if (path === "/logout" && request.method === "POST") return json({ ok: true }, 200, { "Set-Cookie": secureCookie("", 0) });
  if (!await validToken(request, env.user_password)) return json({ error: "Unauthorized" }, 401);
  if (!checkOrigin(request)) return json({ error: "Invalid origin" }, 403);

  if (path === "/state" && request.method === "GET") return json({ sessions: await listSessions(env.DB) });
  if (path === "/sessions" && request.method === "GET") return json({ sessions: await listSessions(env.DB) });
  if (path.startsWith("/sessions/") && request.method === "GET") {
    const sessionId = path.slice("/sessions/".length);
    const session = await getSession(env.DB, sessionId);
    if (!session) return json({ error: "Session not found" }, 404);
    return json({ session, messages: await getMessages(env.DB, sessionId) });
  }
  if (path === "/chat" && request.method === "POST") {
    const body = await readBody(request);
    const message = String(body.message || "").trim();
    if (!message || message.length > 30000) return json({ error: "Message must be between 1 and 30,000 characters." }, 400);
    const effort = ["low", "medium", "high", "max"].includes(body.effort) ? body.effort : "medium";
    const sessionId = body.session_id || await createSession(env.DB, message.slice(0, 80), effort);
    const session = await getSession(env.DB, sessionId);
    if (!session) return json({ error: "Session not found" }, 404);
    await addMessage(env.DB, sessionId, "user", message);
    const instance = await env.AGENT_WORKFLOW.create({ id: crypto.randomUUID(), params: { sessionId, userMessage: message, effort } });
    await updateSession(env.DB, sessionId, { status: "running", workflow_id: instance.id });
    return json({ accepted: true, session_id: sessionId, workflow_id: instance.id }, 202);
  }
  if (path === "/settings" && request.method === "GET") {
    const llm = await getSetting(env.DB, "llm", null);
    return json({ llm: llm ? { ...llm, api_key_encrypted: undefined, api_key: undefined } : null, has_api_key: !!llm?.api_key_encrypted, system_prompt: await getSetting(env.DB, "system_prompt", "") });
  }
  if (path === "/settings" && request.method === "PUT") {
    const body = await readBody(request);
    const previous = await getSetting(env.DB, "llm", {});
    const llm = { ...(body.llm || {}) };
    if (llm.api_key) llm.api_key_encrypted = await encryptSecret(llm.api_key, env.ENCRYPTION_KEY);
    else if (previous.api_key_encrypted) llm.api_key_encrypted = previous.api_key_encrypted;
    delete llm.api_key;
    await putSetting(env.DB, "llm", llm);
    await putSetting(env.DB, "system_prompt", String(body.system_prompt || ""));
    return json({ ok: true });
  }
  if (path === "/mcp" && request.method === "GET") {
    const servers = await listMCP(env.DB);
    return json({ servers: servers.map(s => ({ id: s.id, name: s.name, url: s.url, auth_type: s.auth_type, tools: (s.tools || []).map(t => ({ name: t.name, description: t.description, enabled: t.enabled !== false })) })) });
  }
  if (path === "/mcp/sync" && request.method === "POST") {
    const body = await readBody(request);
    if (!body.url?.startsWith("https://")) return json({ error: "MCP server URL must use HTTPS." }, 400);
    const result = await syncTools(env.DB, body);
    return json(result);
  }
  if (path.startsWith("/mcp/") && request.method === "DELETE") {
    await deleteMCP(env.DB, path.slice(5));
    return json({ ok: true });
  }
  if (path === "/usage" && request.method === "GET") return json(await databaseUsage(env.DB));
  if (path === "/cleanup" && request.method === "POST") return json(await cleanupOldLogs(env.DB));
  return json({ error: "Not found" }, 404);
}

export default {
  async fetch(request, env) {
    try {
      await initDB(env.DB);
      const url = new URL(request.url);
      if (url.pathname === "/" && request.method === "GET") return new Response(HTML, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
      if (url.pathname.startsWith("/api/")) {
        const path = url.pathname.slice(4);
        return await routeAPI(request, env, path);
      }
      return new Response("Not found", { status: 404 });
    } catch (error) {
      return json({ error: error?.message || "Internal server error" }, 500);
    }
  }
};
