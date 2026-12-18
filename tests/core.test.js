import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { estimateTokens, fitContext, resolveTimeoutMs } from "../src/llm.js";
import { validateMCPUrl } from "../src/mcp.js";

test("workflow step configs use only fields Cloudflare Workflows accepts", async () => {
  // Regression: `step.do(name, { retries: { limit: 0 } }, fn)` throws
  // WorkflowFatalError at runtime ("Step config ... is in a invalid format"),
  // which killed every run before the first model call while the Test button
  // (which bypasses the workflow) kept working. Omitting the config object
  // entirely is the valid way to get zero retries.
  const source = await readFile(new URL("../src/workflow.js", import.meta.url), "utf8");
  const offenders = [];
  for (const match of source.matchAll(/step\.do\(/g)) {
    // Capture the full argument list up to the matching close paren.
    const args = source.slice(match.index).split(");", 1)[0];
    if (/\{\s*retries\s*:/.test(args)) offenders.push(args.slice(0, 90));
  }
  assert.deepEqual(offenders, [], "step.do must not pass a retries config object: " + JSON.stringify(offenders));
});

test("fetch calls avoid options that need non-default compatibility flags", async () => {
  // Regression: `redirect: "error"` throws
  // "Invalid redirect value. Use \"follow\" or \"manual\". To use \"error\",
  // enable the fetch_redirect_error compatibility flag" on every fetch()
  // unless the deployment enables that flag, so connecting any MCP server
  // crashed. "manual" is valid everywhere, never follows redirects, and lets
  // the caller report the 3xx explicitly.
  const files = ["src/mcp.js", "src/index.js", "src/llm.js", "src/workflow.js", "src/hyoai.js", "src/security.js", "src/db.js", "src/migrate.js"];
  const offenders = [];
  for (const file of files) {
    let source;
    try { source = await readFile(new URL("../" + file, import.meta.url), "utf8"); }
    catch { continue; }
    // Strip // comments: they may legitimately mention the forbidden value
    // while explaining why it is not used.
    source = source.replace(/^[ \t]*\/\/.*$/gm, "").replace(/\/\/(?!https?:).*$/gm, "");
    for (const match of source.matchAll(/\bredirect\s*:\s*(["'])(.*?)\1/g)) {
      if (match[2] === "error") offenders.push(file + ": redirect:\"" + match[2] + "\"");
    }
  }
  assert.deepEqual(offenders, [], "fetch redirect option must be \"manual\" or \"follow\": " + JSON.stringify(offenders));
});

test("token estimator returns a finite positive estimate", () => {
  const estimate = estimateTokens("Xin chào WrameWork-Agent");
  assert.ok(Number.isFinite(estimate));
  assert.ok(estimate > 0);
});

test("provider timeout follows configuration, clamped to a safe range", () => {
  // The timeout must never be a hardcoded constant: reasoning models need
  // 30-120s per call, but nothing should exceed the 180s ceiling.
  assert.equal(resolveTimeoutMs({ timeout_ms: 120000 }), 120000);
  assert.equal(resolveTimeoutMs({ timeout_ms: 999999 }), 180000);
  assert.equal(resolveTimeoutMs({ timeout_ms: 10 }), 10000);
  assert.equal(resolveTimeoutMs({}), 90000);
  assert.equal(resolveTimeoutMs(null), 90000);
});

test("context fitting keeps the newest complete tool-call/result exchange", () => {
  const messages = [
    { role: "system", content: "You are a helpful agent." },
    { role: "user", content: "old context ".repeat(5000) },
    {
      role: "assistant",
      content: "I will inspect the service.",
      detail: {
        tool_calls: [{ id: "call_1", api_name: "mcp_server_inspect", arguments: { target: "service" } }]
      }
    },
    {
      role: "tool",
      content: "Service is healthy.",
      detail: { tool_call_id: "call_1", api_name: "mcp_server_inspect" }
    },
    { role: "user", content: "What did the inspection find?" }
  ];

  const fitted = fitContext(messages, 2048, 512);
  const toolResult = fitted.messages.find(message =>
    message.role === "tool" && message.detail?.tool_call_id === "call_1"
  );
  const finalUser = fitted.messages.at(-1);

  // The newest exchange must survive even under a tight budget.
  assert.ok(toolResult, "matching tool result must be retained");
  assert.equal(finalUser?.role, "user", "the latest user turn must be retained");
  assert.ok(fitted.dropped > 0, "old context should be trimmed");
  assert.ok(fitted.estimatedTokens <= fitted.budget);
});

test("context budget never collapses below a usable floor", () => {
  // 2K window + 20K of tool catalog: the input budget must stay >= 1024
  // tokens so the conversation never becomes unreadable for the model.
  const fitted = fitContext(
    [{ role: "system", content: "policy" }, { role: "user", content: "hello" }],
    2048, 512, 20000
  );
  assert.ok(fitted.budget >= 1024);
  assert.equal(fitted.messages.at(-1).content, "hello");
});

test("context fitting preserves a system message and the latest user turn", () => {
  const fitted = fitContext([
    { role: "system", content: "System policy" },
    { role: "user", content: "Earlier ".repeat(4000) },
    { role: "assistant", content: "Earlier answer" },
    { role: "user", content: "Latest request" }
  ], 2048, 512);

  assert.equal(fitted.messages[0].role, "system");
  assert.equal(fitted.messages.at(-1).content.includes("Latest request"), true);
});

test("MCP URL validator accepts HTTPS endpoints", () => {
  assert.equal(
    validateMCPUrl("https://mcp.example.com/mcp", "example.com"),
    "https://mcp.example.com/mcp"
  );
});

test("MCP URL validator rejects insecure, local and non-allowlisted endpoints", () => {
  assert.throws(() => validateMCPUrl("http://mcp.example.com/mcp"), /HTTPS/);
  assert.throws(() => validateMCPUrl("https://127.0.0.1/mcp"), /Private/);
  assert.throws(() => validateMCPUrl("https://10.0.0.5/mcp"), /Private/);
  assert.throws(() => validateMCPUrl("https://[::1]/mcp"), /Private/);
  assert.throws(() => validateMCPUrl("https://outside.invalid/mcp", "trusted.example"), /MCP_ALLOWED_HOSTS/);
});

test("MCP URL validator rejects credentials embedded in URLs", () => {
  assert.throws(() => validateMCPUrl("https://user:password@mcp.example.com/mcp"), /credentials/);
});
