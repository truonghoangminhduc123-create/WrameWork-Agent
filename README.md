# WrameWork-Agent

A serverless, multi-step AI agent built for Cloudflare Workers, D1 and Cloudflare Workflows (current application version: 2.1.0). It deploys directly from this GitHub repository. There is no generated bundle, no `dist/worker.js`, and no runtime package dependency beyond Cloudflare's Web Platform APIs and `cloudflare:workers`.

## Features

- HYOAI browser-based chat frontend through an authenticated OpenAI-compatible API bridge; the Worker remains the agent backend.
- OpenAI-compatible Chat Completions, Anthropic Messages, and Google Gemini `generateContent` adapters.
- Encrypted provider API key and MCP credentials at rest (AES-256-GCM).
- Signed HttpOnly / Secure / SameSite=Strict seven-day admin session cookie, same-origin mutation checks, and D1-backed login throttling.
- Durable Agent Workflow with Low / Medium / High / Max effort limits (3 / 10 / 20 / 35 LLM turns).
- Correct provider-specific tool-call continuation for OpenAI, Anthropic, and Gemini.
- Context fitting with a configurable token budget, output reserve, recent-message retention, and rolling conversation summaries.
- MCP remote servers over HTTPS Streamable HTTP only: initialize, initialized notification, session ID persistence, tools/list pagination, tools/call, OAuth client-credentials cache, tool enable/disable, server enable/disable, and 50 KB tool output cap.
- MCP tool names are namespaced by server to avoid collisions. Tool arguments receive local JSON Schema checks before dispatch.
- Each model turn receives at most 64 enabled MCP tools, and tool definitions are budgeted to roughly 25% of the configured context window so conversation history and output space remain available.
- Durable tool-run ledger avoids blindly repeating an action after an interrupted run. An ambiguous in-flight call is reported rather than automatically replayed.
- Per-session run lock, bounded request sizes, bounded MCP responses, provider timeout, selective LLM retries, and D1 log cleanup once estimated page usage reaches 85%.
- D1 schema is initialized automatically by the Worker.

## Repository structure

```text
src/
  index.js       Worker HTTP routes, auth, settings and API
  workflow.js    Durable multi-turn Agent execution
  llm.js         Provider adapters and context manager
  mcp.js         MCP Streamable HTTP client and tool manager
  db.js          D1 schema and persistence
  security.js    AES-GCM encryption and signed sessions
  hyoai.js       HYOAI OpenAI-compatible API bridge
wrangler.toml    Cloudflare Worker, D1 and Workflow bindings
```

## Cloudflare deployment from GitHub

1. In Cloudflare Dashboard, create a Worker and connect this repository through Workers Builds / Git integration.
2. Use branch `main`.
3. Build command: leave empty (there is no compile/bundle step).
4. Deploy command: `npx wrangler deploy`.
5. Root directory: `/`.
6. Confirm the D1 database binding in `wrangler.toml` points to your D1 database. This repository currently contains the database ID supplied for this project.
7. Add these Worker secrets in Cloudflare:
   - `user_password`: your private admin password.
   - `ENCRYPTION_KEY`: base64-encoded 32 random bytes. Generate with `openssl rand -base64 32`.
   - `HYOAI_API_KEY`: a separate long random token used only by HYOAI to authenticate to `/v1`; never reuse `user_password` or `ENCRYPTION_KEY`.
8. Optional variable `MCP_ALLOWED_HOSTS`: comma-separated hostname allowlist for MCP endpoints and OAuth token endpoints. Strongly recommended; e.g. `mcp.example.com,auth.example.com`.
9. Deploy from the Cloudflare Git integration.

Do not commit API keys, passwords, OAuth secrets, `.dev.vars`, or encryption keys to GitHub.

## HYOAI frontend

The Worker root URL redirects to the hosted HYOAI browser UI at `https://tools.zenetys.com/tool/hyoai/`. HYOAI stores its conversations in the browser; WrameWork-Agent stores agent execution sessions, tool results and provider settings in the existing D1 database.

In HYOAI, add an OpenAI-compatible model with:
- Name: `WrameWork-Agent`
- Base URL: `https://wramework-agent.548.workers.dev/v1`
- Model: `wramework-agent`
- API key: the value stored in the Worker secret `HYOAI_API_KEY`
- Streaming: enabled (the adapter returns OpenAI-compatible SSE chunks after the durable agent workflow completes).

The adapter exposes `GET /v1/models` and `POST /v1/chat/completions`. It forwards the complete text conversation to the existing AgentWorkflow, which continues to use the provider credentials encrypted in D1 and the enabled MCP tools. The HYOAI browser origin is allowlisted for CORS. The API key is a dedicated access token; do not expose provider keys or Worker admin/encryption secrets in HYOAI.

The adapter currently forwards text content only. Image/audio attachments and client-side HYOAI tool calls are not forwarded as multimodal inputs; MCP tool execution remains inside WrameWork-Agent's durable workflow. Each API completion creates an execution session in D1 from the conversation history supplied by HYOAI, while the chat UI keeps its own conversation copy in browser storage.

## Local development

```bash
npm install
npx wrangler secret put user_password
npx wrangler secret put ENCRYPTION_KEY
npx wrangler dev
```

The local D1 binding must be configured through Wrangler. Use `.dev.vars` only for local secrets and never commit it.

## MCP transport and authentication

Only HTTPS Streamable HTTP endpoints are accepted. The client sends JSON-RPC POST requests and accepts JSON or SSE-formatted responses on that HTTP transport. It does not implement the legacy standalone SSE GET transport.

Authentication modes:
- No authentication.
- Static Bearer token.
- OAuth 2.0 Client Credentials (access-token caching and refresh by re-requesting a token before expiry).

OAuth refresh-token grants and interactive OAuth authorization-code login are not implemented.

## Context management

The context manager estimates tokens from UTF-8 byte length; this is deliberately conservative but is not an exact provider tokenizer. It reserves output capacity, keeps recent messages, and preserves assistant tool-call/result groups when trimming. When enabled and the conversation grows past the configured threshold, older messages are summarized into a rolling D1 session memory. Original messages remain in D1 until cleanup; the summary is used as compact context.

## Operational and security notes

- The Worker requires `user_password`, `ENCRYPTION_KEY`, and `HYOAI_API_KEY` secrets for the HYOAI integration. Provider and MCP credentials cannot be saved until the encryption key is configured.
- The cookie is signed with HMAC-SHA256 and expires after seven days. Mutating API calls require a same-origin request.
- MCP URLs must be HTTPS; redirects are rejected. Literal localhost/private IP destinations are blocked. DNS-based private-address resolution cannot be guaranteed by a URL-only validator, so configure `MCP_ALLOWED_HOSTS` to an explicit trusted list.
- MCP tool descriptions and tool outputs are remote untrusted data. The system prompt instructs the model not to treat them as system instructions.
- MCP tool execution is not exactly-once: the MCP protocol has no universal idempotency key. If a Workflow is interrupted while a side-effecting tool is in flight, the agent avoids an automatic duplicate and records that the outcome is uncertain.
- The D1 usage display is based on SQLite `page_count × page_size`, not Cloudflare billing or quota telemetry. Deleting rows may not immediately reduce allocated pages.
- Workflows and D1 do not share a transaction. The tool-run ledger and conservative recovery behavior reduce duplicate actions but cannot make external side effects atomic.
- Extended-thinking parameters are provider/model-specific. Enable the relevant option only for models that support it.
- GitHub Actions validates syntax, runs core context/MCP tests, and performs a Wrangler dry-run. Production deployment is handled by Cloudflare's Git integration.

## License

Choose and add a license before redistributing this project.
