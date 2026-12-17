import test from "node:test";
import assert from "node:assert/strict";
import { estimateTokens, fitContext } from "../src/llm.js";
import { validateMCPUrl } from "../src/mcp.js";

test("token estimator returns a finite positive estimate", () => {
  const estimate = estimateTokens("Xin chào WrameWork-Agent");
  assert.ok(Number.isFinite(estimate));
  assert.ok(estimate > 0);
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
  const assistantCall = fitted.messages.find(message =>
    message.role === "assistant" && message.detail?.tool_calls?.some(call => call.id === "call_1")
  );
  const toolResult = fitted.messages.find(message =>
    message.role === "tool" && message.detail?.tool_call_id === "call_1"
  );

  assert.ok(assistantCall, "assistant tool-call request must be retained");
  assert.ok(toolResult, "matching tool result must be retained");
  assert.ok(fitted.messages.some(message => message.role === "user" && message.content.includes("inspection")));
  assert.ok(fitted.dropped > 0, "old context should be trimmed");
  assert.ok(fitted.estimatedTokens <= fitted.budget);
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
