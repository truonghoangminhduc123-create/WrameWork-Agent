const DEFAULTS = { api_type: "openai", base_url: "https://api.openai.com/v1", model: "gpt-4o-mini", max_context: 32000 };

function trimHistory(messages, maxTokens) {
  const budget = Math.max(1000, Number(maxTokens || 32000)) * 3;
  const kept = [];
  let chars = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const item = messages[i];
    const size = String(item.content || "").length + 80;
    if (kept.length && chars + size > budget) break;
    kept.unshift(item);
    chars += size;
  }
  return kept;
}

function effortOptions(config, effort) {
  const level = { low: 1024, medium: 4096, high: 8192, max: 16000 }[effort] || 4096;
  if (config.api_type === "anthropic") return { thinking: { type: "enabled", budget_tokens: level } };
  if (config.api_type === "gemini") return { thinkingConfig: { thinkingBudget: level } };
  return { reasoning_effort: effort === "max" ? "high" : effort };
}

function openAITools(tools) {
  return tools.map(t => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.inputSchema || { type: "object", properties: {} } } }));
}

export async function chatCompletion(configInput, messages, tools, effort = "medium") {
  const config = { ...DEFAULTS, ...(configInput || {}) };
  if (!config.api_key || !config.base_url || !config.model) throw new Error("Configure AI provider, endpoint, API key and model in Settings first.");
  const history = trimHistory(messages, config.max_context);
  const base = config.base_url.replace(/\/+$/, "");
  if (config.api_type === "anthropic") return anthropic(config, base, history, tools, effort);
  if (config.api_type === "gemini") return gemini(config, base, history, tools, effort);
  return openai(config, base, history, tools, effort);
}

async function openai(config, base, messages, tools, effort) {
  const response = await fetch(base.endsWith("/chat/completions") ? base : base + "/chat/completions", {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + config.api_key },
    body: JSON.stringify({ model: config.model, messages, tools: tools.length ? openAITools(tools) : undefined, tool_choice: tools.length ? "auto" : undefined, ...effortOptions(config, effort) }),
    signal: AbortSignal.timeout(90000)
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message || "LLM HTTP " + response.status);
  const message = data.choices?.[0]?.message;
  if (!message) throw new Error("LLM returned an empty response");
  return { content: message.content || "", tool_calls: (message.tool_calls || []).map(call => ({ id: call.id, name: call.function.name, arguments: parseArgs(call.function.arguments) })) };
}

async function anthropic(config, base, messages, tools, effort) {
  const system = messages.find(m => m.role === "system")?.content || "";
  const turns = messages.filter(m => m.role !== "system").map(m => ({ role: m.role === "assistant" ? "assistant" : "user", content: m.content }));
  const response = await fetch(base.endsWith("/messages") ? base : base + "/messages", {
    method: "POST", headers: { "Content-Type": "application/json", "x-api-key": config.api_key, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: config.model, max_tokens: 8192, system, messages: turns, tools: tools.map(t => ({ name: t.name, description: t.description, input_schema: t.inputSchema || { type: "object", properties: {} } })), thinking: effortOptions(config, effort).thinking }),
    signal: AbortSignal.timeout(90000)
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message || "Anthropic HTTP " + response.status);
  return { content: (data.content || []).filter(x => x.type === "text").map(x => x.text).join("\n"), tool_calls: (data.content || []).filter(x => x.type === "tool_use").map(x => ({ id: x.id, name: x.name, arguments: x.input })) };
}

async function gemini(config, base, messages, tools, effort) {
  const url = base.includes(":generateContent") ? base : base.replace(/\/$/, "") + "/models/" + encodeURIComponent(config.model) + ":generateContent";
  const contents = messages.filter(m => m.role !== "system").map(m => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content }] }));
  const response = await fetch(url + (url.includes("?") ? "&" : "?") + "key=" + encodeURIComponent(config.api_key), {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ systemInstruction: { parts: [{ text: messages.find(m => m.role === "system")?.content || "" }] }, contents, tools: tools.length ? [{ functionDeclarations: tools.map(t => ({ name: t.name, description: t.description, parameters: t.inputSchema })) }] : undefined, generationConfig: { thinkingConfig: effortOptions(config, effort).thinkingConfig } }),
    signal: AbortSignal.timeout(90000)
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message || "Gemini HTTP " + response.status);
  const parts = data.candidates?.[0]?.content?.parts || [];
  return { content: parts.filter(p => p.text).map(p => p.text).join("\n"), tool_calls: parts.filter(p => p.functionCall).map((p, i) => ({ id: "gemini-" + i, name: p.functionCall.name, arguments: p.functionCall.args || {} })) };
}

function parseArgs(value) {
  try { return JSON.parse(value || "{}"); } catch { return {}; }
}
