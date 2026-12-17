import {
  addMessage, createSession, claimSession, getMessages, getSession, updateSession
} from "./db.js";

export const HYOAI_ORIGIN = "https://tools.zenetys.com";

const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), {
  status,
  headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers }
});

function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}

function equalSecret(a, b) {
  const x = new TextEncoder().encode(String(a));
  const y = new TextEncoder().encode(String(b));
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}

async function readBody(request) {
  const length = Number(request.headers.get("Content-Length") || 0);
  if (length > 1024 * 1024) throw Object.assign(new Error("Request exceeds 1 MB."), { status: 413 });
  const raw = await request.text();
  if (new TextEncoder().encode(raw).length > 1024 * 1024) {
    throw Object.assign(new Error("Request exceeds 1 MB."), { status: 413 });
  }
  try { return JSON.parse(raw || "{}"); }
  catch { throw Object.assign(new Error("Invalid JSON body."), { status: 400 }); }
}

function openAIError(message, type = "invalid_request_error") {
  return { error: { message, type } };
}

function normalizeMessages(input) {
  if (!Array.isArray(input) || input.length < 1 || input.length > 200) {
    throw Object.assign(new Error("messages must contain between 1 and 200 items."), { status: 400 });
  }
  const result = [];
  let total = 0;
  for (const item of input) {
    const role = String(item?.role || "");
    if (!["system", "user", "assistant"].includes(role)) continue;
    const content = typeof item.content === "string"
      ? item.content
      : Array.isArray(item.content)
        ? item.content.filter(part => part?.type === "text").map(part => String(part.text || "")).join("\n")
        : "";
    total += content.length;
    if (content.length > 30000 || total > 180000) {
      throw Object.assign(new Error("Conversation content exceeds the supported limit."), { status: 413 });
    }
    if (content) result.push({ role, content });
  }
  if (!result.some(item => item.role === "user")) {
    throw Object.assign(new Error("At least one user message is required."), { status: 400 });
  }
  return result;
}

async function runAgent(env, messages, effort) {
  const system = messages.filter(m => m.role === "system").map(m => m.content).join("\n\n").slice(0, 12000);
  const conversation = messages.filter(m => m.role !== "system");
  const firstUser = conversation.findIndex(m => m.role === "user");
  if (system && firstUser >= 0) {
    conversation[firstUser] = {
      ...conversation[firstUser],
      content: "[Additional instructions from the chat client]\n" + system + "\n\n" + conversation[firstUser].content
    };
  }
  const latestUser = [...conversation].reverse().find(m => m.role === "user");
  const sessionId = await createSession(env.DB, (latestUser?.content || "HYOAI conversation").slice(0, 90), effort);
  for (const message of conversation) {
    await addMessage(env.DB, sessionId, message.role, message.content);
  }
  if (!await claimSession(env.DB, sessionId)) {
    throw Object.assign(new Error("Could not start the agent session."), { status: 409 });
  }
  try {
    const workflow = await env.AGENT_WORKFLOW.create({
      id: crypto.randomUUID(),
      params: { sessionId, effort }
    });
    await updateSession(env.DB, sessionId, { workflow_id: workflow.id, effort });
  } catch (error) {
    await updateSession(env.DB, sessionId, { status: "failed" }).catch(() => null);
    throw error;
  }

  // The agent runs as a Cloudflare Workflow. Keep the OpenAI-compatible request
  // open while the durable workflow executes, then return its final answer.
  const deadline = Date.now() + 240000;
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 1000));
    const session = await getSession(env.DB, sessionId);
    if (!session) throw new Error("Agent session disappeared.");
    if (session.status === "completed") {
      const stored = await getMessages(env.DB, sessionId, 500);
      const answer = [...stored].reverse().find(m => m.role === "assistant");
      return { content: answer?.content || "The agent completed without a text response.", sessionId };
    }
    if (session.status === "failed") {
      const stored = await getMessages(env.DB, sessionId, 500);
      const failure = [...stored].reverse().find(m => m.role === "event");
      throw Object.assign(new Error(failure?.content || "The agent workflow failed."), { status: 502 });
    }
  }
  throw Object.assign(new Error("The agent is still running. Retry after checking the WrameWork-Agent session status."), { status: 504 });
}

async function streamCompletion(env, messages, effort, cors) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const send = value => controller.enqueue(encoder.encode("data: " + JSON.stringify(value) + "\n\n"));
      try {
        const result = await runAgent(env, messages, effort);
        const id = "chatcmpl-" + crypto.randomUUID();
        const created = Math.floor(Date.now() / 1000);
        send({ id, object: "chat.completion.chunk", created, model: "wramework-agent",
          choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] });
        send({ id, object: "chat.completion.chunk", created, model: "wramework-agent",
          choices: [{ index: 0, delta: { content: result.content }, finish_reason: null }] });
        send({ id, object: "chat.completion.chunk", created, model: "wramework-agent",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
      } catch (error) {
        send({ error: { message: error?.message || "Agent request failed.", type: "server_error" } });
      } finally {
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      }
    }
  });
  return new Response(stream, {
    status: 200,
    headers: {
      ...cors,
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no"
    }
  });
}

export async function handleHyoaiRequest(request, env, path, allowedOrigin) {
  const origin = request.headers.get("Origin") || "";
  const cors = origin === allowedOrigin ? corsHeaders(allowedOrigin) : {};
  if (request.method === "OPTIONS") {
    if (origin !== allowedOrigin) return new Response(null, { status: 403 });
    return new Response(null, { status: 204, headers: cors });
  }
  if (origin && origin !== allowedOrigin) return json(openAIError("Origin is not allowed."), 403);
  if (!env.HYOAI_API_KEY) return json(openAIError("Worker secret HYOAI_API_KEY is not configured.", "server_error"), 503, cors);
  const auth = request.headers.get("Authorization") || "";
  const supplied = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!equalSecret(supplied, env.HYOAI_API_KEY)) {
    return json(openAIError("Invalid API key." , "authentication_error"), 401, { ...cors, "WWW-Authenticate": "Bearer" });
  }

  if (path === "/v1/models" && request.method === "GET") {
    return json({
      object: "list",
      data: [{ id: "wramework-agent", object: "model", created: 0, owned_by: "wramework" }]
    }, 200, cors);
  }

  if (path === "/v1/chat/completions" && request.method === "POST") {
    try {
      const body = await readBody(request);
      const messages = normalizeMessages(body.messages);
      const effort = ["low", "medium", "high", "max"].includes(body.reasoning_effort)
        ? body.reasoning_effort : "medium";
      if (body.stream === true) return streamCompletion(env, messages, effort, cors);
      const result = await runAgent(env, messages, effort);
      return json({
        id: "chatcmpl-" + crypto.randomUUID(),
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: "wramework-agent",
        choices: [{ index: 0, message: { role: "assistant", content: result.content }, finish_reason: "stop" }],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        metadata: { session_id: result.sessionId }
      }, 200, cors);
    } catch (error) {
      const status = Number(error?.status) >= 400 && Number(error.status) <= 599 ? Number(error.status) : 500;
      return json(openAIError(error?.message || "Agent request failed.", status === 401 ? "authentication_error" : "server_error"), status, cors);
    }
  }
  return json(openAIError("Not found."), 404, cors);
}
