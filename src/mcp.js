import {
  getMCP, listMCP, saveMCP, deleteMCP, getMCPSession, setMCPSession
} from "./db.js";
import { seal, unseal } from "./security.js";

const PROTOCOL = "2025-06-18";
const MAX_RESULT_BYTES = 50 * 1024;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_ARGUMENT_BYTES = 256 * 1024;
const MAX_PAGES = 20;
const MAX_TOOLS_PER_SERVER = 100;

function isPrivateHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") ||
      host.endsWith(".internal") || host === "0.0.0.0" || host === "::" || host === "::1") return true;
  if (/^(127\.|10\.|192\.168\.|169\.254\.)/.test(host)) return true;
  const ipv4 = host.match(/^172\.(\d+)\./);
  if (ipv4 && Number(ipv4[1]) >= 16 && Number(ipv4[1]) <= 31) return true;
  if (/^(fc|fd|fe8|fe9|fea|feb)/i.test(host)) return true;
  if (host.startsWith("::ffff:")) return true;
  return false;
}

export function validateMCPUrl(value, allowedHosts = "") {
  let url;
  try { url = new URL(String(value || "")); }
  catch { throw new Error("MCP URL is invalid."); }

  if (url.protocol !== "https:") throw new Error("MCP endpoints must use HTTPS Streamable HTTP.");
  if (url.username || url.password) throw new Error("Do not embed credentials in the MCP URL.");
  if (url.port && !/^\d+$/.test(url.port)) throw new Error("MCP URL port is invalid.");
  if (isPrivateHost(url.hostname)) throw new Error("Private and loopback MCP destinations are blocked.");
  url.hash = "";

  const allow = String(allowedHosts || "").split(",").map(x => x.trim().toLowerCase()).filter(Boolean);
  if (allow.length && !allow.some(host => url.hostname.toLowerCase() === host || url.hostname.toLowerCase().endsWith("." + host))) {
    throw new Error("MCP hostname is not in MCP_ALLOWED_HOSTS.");
  }
  return url.toString();
}

function bounded(value, maxBytes = MAX_RESULT_BYTES) {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? {});
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return new TextDecoder().decode(bytes.slice(0, end)) + "\n[Output truncated at " + Math.floor(maxBytes / 1024) + " KB]";
}

async function readLimited(response, limit = MAX_RESPONSE_BYTES) {
  const declared = Number(response.headers.get("content-length") || 0);
  if (declared > limit) throw new Error("MCP response exceeded the 2 MB transport limit.");
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new Error("MCP response exceeded the 2 MB transport limit.");
    }
    chunks.push(value);
  }
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(joined);
}

async function parseResponse(response) {
  if (response.status === 202 || response.status === 204) return null;
  const contentType = (response.headers.get("content-type") || "").toLowerCase();
  const text = await readLimited(response);
  if (contentType.includes("application/json")) {
    try { return JSON.parse(text); }
    catch { throw new Error("MCP returned invalid JSON."); }
  }
  if (contentType.includes("text/event-stream")) {
    const parsed = [];
    for (const event of text.split(/\r?\n\r?\n/)) {
      const data = event.split(/\r?\n/)
        .filter(line => line.startsWith("data:"))
        .map(line => line.slice(5).trim())
        .join("\n");
      if (data && data !== "[DONE]") {
        try { parsed.push(JSON.parse(data)); } catch { /* Ignore non-JSON SSE comments/events. */ }
      }
    }
    if (!parsed.length) throw new Error("MCP returned an empty Streamable HTTP event stream.");
    for (let i = parsed.length - 1; i >= 0; i--) if (parsed[i]?.id !== undefined) return parsed[i];
    return parsed[parsed.length - 1];
  }
  if (!text) return null;
  try { return JSON.parse(text); }
  catch { throw new Error("Unexpected MCP response content type: " + contentType); }
}

async function authConfig(server, env) {
  const stored = server.auth_config || {};
  if (stored.encrypted) return await unseal(stored.encrypted, env.ENCRYPTION_KEY) || {};
  return stored;
}

async function authHeaders(server, env) {
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": PROTOCOL
  };
  const config = await authConfig(server, env);

  if (server.auth_type === "bearer") {
    if (!config.token) throw new Error("Bearer token is missing. Edit the MCP server credentials.");
    headers.Authorization = "Bearer " + config.token;
  } else if (server.auth_type === "oauth") {
    if (config.cached?.access_token && Number(config.cached.expires_at) > Date.now() + 30000) {
      headers.Authorization = "Bearer " + config.cached.access_token;
    } else {
      if (!config.token_url || !config.client_id) throw new Error("OAuth token endpoint and Client ID are required.");
      const tokenUrl = validateMCPUrl(config.token_url, env.MCP_ALLOWED_HOSTS);
      const grantType = config.grant_type === "authorization_code" && config.cached?.refresh_token ? "refresh_token" : (config.grant_type || "client_credentials");
      const body = new URLSearchParams({ grant_type: grantType, client_id: config.client_id });
      if (grantType === "refresh_token") {
        if (!config.cached?.refresh_token) throw new Error("OAuth session expired. Re-authorize this MCP server.");
        body.set("refresh_token", config.cached.refresh_token);
        if (config.client_secret) body.set("client_secret", config.client_secret);
      } else if (grantType === "client_credentials") {
        if (!config.client_secret) throw new Error("OAuth Client Secret is required.");
        body.set("client_secret", config.client_secret);
        if (config.scope) body.set("scope", config.scope);
      } else {
        throw new Error("Unsupported OAuth grant type.");
      }
      const response = await fetch(tokenUrl, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        // "manual", not "error": redirect:"error" requires the non-default
        // fetch_redirect_error compatibility flag and throws a TypeError on
        // every fetch() without it. "manual" works everywhere and still never
        // follows a redirect to an unvetted host.
        body, redirect: "manual", signal: AbortSignal.timeout(20000)
      });
      if (response.status >= 300 && response.status < 400) {
        throw Object.assign(
          new Error("OAuth token endpoint answered with HTTP " + response.status +
            " instead of a token. Point the Token URL at the final HTTPS endpoint."),
          { status: response.status });
      }
      let tokenData;
      try { tokenData = await parseResponse(response); }
      catch (error) { if (!response.ok) throw Object.assign(new Error("OAuth token request failed (HTTP " + response.status + ")."), { status: response.status }); throw error; }
      if (!response.ok || !tokenData?.access_token) throw Object.assign(new Error("OAuth token request failed (HTTP " + response.status + ")."), { status: response.status });
      const expiresIn = Math.max(60, Math.min(86400, Number(tokenData.expires_in) || 3600));
      config.cached = {
        access_token: tokenData.access_token,
        refresh_token: tokenData.refresh_token || config.cached?.refresh_token || null,
        expires_at: Date.now() + expiresIn * 1000
      };
      server.auth_config = { encrypted: await seal(config, env.ENCRYPTION_KEY) };
      await saveMCP(env.DB, server);
      headers.Authorization = "Bearer " + tokenData.access_token;
    }
  }
  return headers;
}

async function postRPC(db, server, baseHeaders, method, params = {}, requestId = crypto.randomUUID(), sessionId = null) {
  const headers = { ...baseHeaders };
  const storedSession = await getMCPSession(db, server.id);
  if (method === "initialize") {
    // Protocol negotiation is carried in initialize.params, not this header.
    delete headers["MCP-Protocol-Version"];
  } else {
    headers["MCP-Protocol-Version"] = storedSession?.protocol_version || PROTOCOL;
  }
  if (sessionId) headers["MCP-Session-Id"] = sessionId;

  const response = await fetch(server.url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }),
    // "manual" for the same reason as the OAuth fetch: it needs no
    // compatibility flag, never follows redirects, and lets us report a
    // meaningful error when the endpoint moved.
    redirect: "manual",
    signal: AbortSignal.timeout(45000)
  });

  if (response.status >= 300 && response.status < 400) {
    const target = response.headers.get("location") || "";
    const error = new Error(
      "MCP endpoint answered with HTTP " + response.status +
      (target ? " and tried to redirect to " + target.slice(0, 120) : "") +
      ". Streamable HTTP must be a direct HTTPS endpoint; update the MCP URL" +
      (target ? " or allow-list the redirect target in MCP_ALLOWED_HOSTS" : "") + "."
    );
    error.status = response.status;
    throw error;
  }

  if (response.status === 404 && sessionId) {
    await setMCPSession(db, server.id, null, PROTOCOL);
    throw Object.assign(new Error("MCP session expired. Reconnect this server and retry."), { retryable: false });
  }
  if (!response.ok) {
    const error = new Error("MCP " + method + " failed with HTTP " + response.status);
    error.status = response.status;
    error.retryable = response.status === 408 || response.status === 425 || response.status === 429 || response.status >= 500;
    throw error;
  }

  const data = await parseResponse(response);
  if (data?.error) {
    const error = new Error(data.error.message || "MCP JSON-RPC error");
    error.code = data.error.code;
    throw error;
  }
  if (data?.id !== undefined && String(data.id) !== String(requestId)) {
    throw new Error("MCP returned a JSON-RPC response with a mismatched request ID.");
  }
  return {
    result: data?.result ?? null,
    sessionId: response.headers.get("MCP-Session-Id") || sessionId
  };
}

async function initialize(db, server, headers) {
  const initialized = await postRPC(
    db, server, headers, "initialize",
    {
      protocolVersion: PROTOCOL,
      capabilities: {},
      clientInfo: { name: "WrameWork-Agent", version: "2.2.0" }
    },
    crypto.randomUUID()
  );
  const version = initialized.result?.protocolVersion || PROTOCOL;
  const sessionId = initialized.sessionId;
  await setMCPSession(db, server.id, sessionId, version);

  const notifyHeaders = { ...headers, "MCP-Protocol-Version": version };
  if (sessionId) notifyHeaders["MCP-Session-Id"] = sessionId;
  const notification = await fetch(server.url, {
    method: "POST",
    headers: notifyHeaders,
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    redirect: "manual",
    signal: AbortSignal.timeout(15000)
  });
  if (!notification.ok && notification.status !== 202 && notification.status !== 204) {
    throw new Error("MCP initialized notification failed (HTTP " + notification.status + ").");
  }
  return { sessionId, version };
}

async function listAllTools(db, server, headers, sessionId) {
  const all = [];
  let cursor = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await postRPC(
      db, server, headers, "tools/list", cursor ? { cursor } : {}, crypto.randomUUID(), sessionId
    );
    all.push(...(result.result?.tools || []));
    if (result.sessionId && result.sessionId !== sessionId) {
      sessionId = result.sessionId;
      const saved = await getMCPSession(db, server.id);
      await setMCPSession(db, server.id, sessionId, saved?.protocol_version || PROTOCOL);
    }
    cursor = result.result?.nextCursor || null;
    if (!cursor) return all;
    if (all.length > MAX_TOOLS_PER_SERVER) {
      throw new Error("MCP server exposes more than " + MAX_TOOLS_PER_SERVER + " tools.");
    }
  }
  throw new Error("MCP tools/list exceeded the pagination limit.");
}

function hashName(value) {
  let hash = 2166136261;
  for (const char of String(value)) {
    hash ^= char.codePointAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function safeToolName(serverId, name) {
  const serverPrefix = String(serverId).replace(/[^a-zA-Z0-9]/g, "").slice(0, 8) || "server";
  const clean = String(name).replace(/[^a-zA-Z0-9_-]/g, "_");
  const suffix = "_" + hashName(name);
  return ("mcp_" + serverPrefix + "_" + clean.slice(0, 64 - 4 - serverPrefix.length - suffix.length) + suffix).slice(0, 64);
}

function sanitizeSchema(schema, depth = 0) {
  if (!schema || typeof schema !== "object" || Array.isArray(schema) || depth > 8) {
    return { type: "object", properties: {} };
  }
  const allowed = [
    "type", "description", "properties", "required", "items", "enum",
    "additionalProperties", "minLength", "maxLength", "minimum", "maximum",
    "minItems", "maxItems", "minProperties", "maxProperties", "uniqueItems"
  ];
  const output = {};
  for (const key of allowed) {
    if (schema[key] === undefined) continue;
    if (key === "properties" && schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)) {
      output.properties = {};
      for (const [name, child] of Object.entries(schema.properties).slice(0, 100)) {
        output.properties[name.slice(0, 128)] = sanitizeSchema(child, depth + 1);
      }
    } else if (key === "items") {
      output.items = sanitizeSchema(schema.items, depth + 1);
    } else if (key === "enum" && Array.isArray(schema.enum)) {
      output.enum = schema.enum.slice(0, 100);
    } else if (key === "required" && Array.isArray(schema.required)) {
      output.required = schema.required.filter(x => typeof x === "string").slice(0, 100);
    } else if (key === "description") {
      output.description = String(schema.description).slice(0, 1000);
    } else {
      output[key] = schema[key];
    }
  }
  if (!output.type) output.type = "object";
  if (output.type === "object" && !output.properties) output.properties = {};
  return output;
}

function normalizeTools(serverId, serverName, remoteTools, oldTools = []) {
  const previous = new Map(oldTools.map(tool => [tool.name, tool]));
  const names = new Set();
  return remoteTools.map(tool => {
    const name = typeof tool?.name === "string" ? tool.name.trim() : "";
    if (!name || name.length > 128) throw new Error("MCP returned a tool with an invalid name.");
    if (names.has(name)) throw new Error("MCP returned duplicate tool names: " + name);
    names.add(name);
    const old = previous.get(name);
    return {
      name,
      api_name: safeToolName(serverId, name),
      description: String(tool.description || "").slice(0, 4000),
      inputSchema: sanitizeSchema(tool.inputSchema),
      enabled: old ? old.enabled !== false : true,
      server_name: serverName
    };
  });
}

export async function syncServer(db, env, input) {
  const id = input.id || crypto.randomUUID();
  const url = validateMCPUrl(input.url, env.MCP_ALLOWED_HOSTS);
  const existing = await getMCP(db, id);
  if (!existing && (await listMCP(db)).length >= 20) throw new Error("MCP server limit reached (20).");

  const authType = input.auth_type || existing?.auth_type || "none";
  const suppliedAuth = input.auth_config && typeof input.auth_config === "object" ? input.auth_config : {};
  let auth = suppliedAuth;
  if (existing && authType === existing.auth_type) {
    const previousAuth = await authConfig(existing, env);
    // Blank form fields mean "keep the saved credential". Non-empty values
    // replace only the fields the user actually supplied.
    auth = { ...previousAuth };
    for (const [key, value] of Object.entries(suppliedAuth)) {
      if (typeof value === "string" && value.trim()) auth[key] = value.trim();
      else if (value !== undefined && typeof value !== "string") auth[key] = value;
    }
  }
  const server = {
    id,
    name: String(input.name || existing?.name || "MCP Server").trim().slice(0, 80),
    url,
    auth_type: authType,
    auth_config: auth || {},
    tools: existing?.tools || [],
    enabled: input.enabled === undefined ? (existing ? !!existing.enabled : true) : input.enabled !== false
  };
  if (!["none", "bearer", "oauth"].includes(server.auth_type)) {
    throw new Error("Unsupported MCP authentication type.");
  }
  if (server.auth_type === "bearer" && !server.auth_config.token) {
    throw new Error("Bearer token is required for a new Bearer-authenticated MCP server.");
  }
  if (server.auth_type === "oauth" &&
      (!server.auth_config.client_id || !server.auth_config.token_url || (server.auth_config.grant_type !== "authorization_code" && !server.auth_config.client_secret))) {
    throw new Error("OAuth requires Client ID and Token URL; Client Secret is required for client-credentials mode.");
  }

  const headers = await authHeaders(server, env);
  const { sessionId, version } = await initialize(db, server, headers);
  const remoteTools = await listAllTools(db, server, headers, sessionId);
  if (remoteTools.length > MAX_TOOLS_PER_SERVER) {
    throw new Error("MCP server exposes more than " + MAX_TOOLS_PER_SERVER + " tools; reduce its tool list before connecting.");
  }
  const tools = normalizeTools(id, server.name, remoteTools, existing?.tools || []);
  server.auth_config = { encrypted: await seal(await authConfig(server, env), env.ENCRYPTION_KEY) };
  await saveMCP(db, { ...server, tools });
  return { id, protocolVersion: version, session: !!sessionId, tools };
}

export async function discoverTools(db) {
  const servers = await listMCP(db);
  return servers.filter(server => server.enabled).flatMap(server =>
    (server.tools || []).filter(tool => tool.enabled !== false).map(tool => ({
      ...tool, server_id: server.id, server_name: server.name
    }))
  );
}

export async function setToolState(db, serverId, toolName, enabled) {
  const server = await getMCP(db, serverId);
  if (!server) throw new Error("MCP server not found.");
  let found = false;
  server.tools = (server.tools || []).map(tool => {
    if (tool.name !== toolName) return tool;
    found = true;
    return { ...tool, enabled: !!enabled };
  });
  if (!found) throw new Error("MCP tool not found.");
  await saveMCP(db, server);
}

export async function setServerState(db, serverId, enabled) {
  const server = await getMCP(db, serverId);
  if (!server) throw new Error("MCP server not found.");
  await saveMCP(db, { ...server, enabled: !!enabled });
}

export async function removeServer(db, id) {
  await deleteMCP(db, id);
}

function validateArguments(schema, value, path = "arguments", depth = 0) {
  if (depth > 12) throw new Error("Tool arguments exceed the maximum nesting depth.");
  if (!schema || typeof schema !== "object") return;

  const type = schema.type;
  if (type === "object") {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(path + " must be an object.");
    const entries = Object.entries(value);
    if (schema.minProperties != null && entries.length < schema.minProperties) throw new Error(path + " has too few properties.");
    if (schema.maxProperties != null && entries.length > schema.maxProperties) throw new Error(path + " has too many properties.");
    for (const key of schema.required || []) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) throw new Error(path + " is missing required property: " + key);
    }
    for (const [key, item] of entries) {
      const child = schema.properties?.[key];
      if (child) validateArguments(child, item, path + "." + key, depth + 1);
      else if (schema.additionalProperties === false) throw new Error(path + " contains unsupported property: " + key);
    }
  } else if (type === "array") {
    if (!Array.isArray(value)) throw new Error(path + " must be an array.");
    if (schema.minItems != null && value.length < schema.minItems) throw new Error(path + " has too few items.");
    if (schema.maxItems != null && value.length > schema.maxItems) throw new Error(path + " has too many items.");
    if (schema.uniqueItems && new Set(value.map(item => JSON.stringify(item))).size !== value.length) {
      throw new Error(path + " must contain unique items.");
    }
    if (schema.items) value.forEach((item, index) => validateArguments(schema.items, item, path + "[" + index + "]", depth + 1));
  } else if (type === "string") {
    if (typeof value !== "string") throw new Error(path + " must be a string.");
    if (schema.minLength != null && value.length < schema.minLength) throw new Error(path + " is too short.");
    if (schema.maxLength != null && value.length > schema.maxLength) throw new Error(path + " is too long.");
  } else if (type === "integer") {
    if (!Number.isInteger(value)) throw new Error(path + " must be an integer.");
  } else if (type === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(path + " must be a finite number.");
  } else if (type === "boolean" && typeof value !== "boolean") {
    throw new Error(path + " must be a boolean.");
  } else if (type === "null" && value !== null) {
    throw new Error(path + " must be null.");
  }

  if (schema.enum && !schema.enum.some(item => JSON.stringify(item) === JSON.stringify(value))) {
    throw new Error(path + " is not an allowed value.");
  }
  if (typeof value === "number") {
    if (schema.minimum != null && value < schema.minimum) throw new Error(path + " is below the minimum.");
    if (schema.maximum != null && value > schema.maximum) throw new Error(path + " exceeds the maximum.");
  }
}

export async function invokeTool(db, env, serverId, toolName, args) {
  const server = await getMCP(db, serverId);
  if (!server || !server.enabled) throw new Error("MCP server is disabled or missing.");
  const tool = (server.tools || []).find(item => item.name === toolName && item.enabled !== false);
  if (!tool) throw new Error("MCP tool is disabled or missing.");

  const argumentsValue = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  if (new TextEncoder().encode(JSON.stringify(argumentsValue)).length > MAX_ARGUMENT_BYTES) {
    throw new Error("Tool arguments exceed the 256 KB limit.");
  }
  validateArguments(tool.inputSchema, argumentsValue);

  const headers = await authHeaders(server, env);
  let session = await getMCPSession(db, serverId);
  // A row with a null session ID represents a stateless Streamable HTTP server
  // that has already completed initialization.
  if (!session) {
    await initialize(db, server, headers);
    session = await getMCPSession(db, serverId);
  }

  let response;
  try {
    response = await postRPC(
      db, server, headers, "tools/call",
      { name: toolName, arguments: argumentsValue },
      crypto.randomUUID(), session?.session_id || null
    );
    if (response.sessionId && response.sessionId !== session?.session_id) {
      await setMCPSession(db, serverId, response.sessionId, session?.protocol_version || PROTOCOL);
    }
  } catch (error) {
    if (!/session expired/i.test(error?.message || "")) throw error;
    await initialize(db, server, headers);
    session = await getMCPSession(db, serverId);
    response = await postRPC(
      db, server, headers, "tools/call",
      { name: toolName, arguments: argumentsValue },
      crypto.randomUUID(), session?.session_id || null
    );
  }

  const result = response.result || {};
  return {
    text: bounded(result.content ?? result),
    isError: !!result.isError
  };
}
