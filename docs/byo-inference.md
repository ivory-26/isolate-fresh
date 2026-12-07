# Bring-your-own inference API and agent adapters

| Field | Value |
|---|---|
| Audience | Operators configuring Isolate deployments and maintainers reviewing custom agent adapters |
| Scope | Server-side official OpenAI API selection (`INFERENCE_PROVIDER=openai`), T3 Code Codex app-server adapter (`INFERENCE_PROVIDER=codex`), and trusted operator-registered BYO agent adapters (`INFERENCE_PROVIDER=custom`) |
| Offline default | `INFERENCE_PROVIDER=none`, `SANDBOX_PROVIDER=null` |
| Out of scope | Hosted per-user BYOK storage/UI, consumer-session tokens, browser automation, arbitrary uploaded code, and request-selected endpoints |

## 1. Overview

Isolate supports six explicit inference modes via `INFERENCE_PROVIDER`:

| Mode | Purpose | Required server-side config | Fallback behavior |
|---|---|---|---|
| `none` (default) | Offline development and key-free tests | None | Unconfigured runtime (fails closed on task execution) |
| `meta` | Dev and pre-production (`muse-spark-1.3-contributor`) | `META_API_KEY` | Fails closed (`MISSING_CONFIG` / `VALIDATION_FAILED`) |
| `baseten` | Production (`meta-models/muse-spark-open-1026`) | `BASETEN_API_KEY` | Fails closed |
| `openai` | Official non-Meta API via OpenAI Chat Completions | `OPENAI_API_KEY`, optional `OPENAI_MODEL_ID` | Fails closed |
| `codex` | Official OpenAI Codex App-Server adapter (T3 Code JSON-RPC protocol) | `CODEX_API_KEY` or `OPENAI_API_KEY`, optional `CODEX_MODEL_ID` | Fails closed |
| `custom` | Operator-registered reviewed `ByoAgentAdapter` | `CUSTOM_AGENT_ID` + registered `customAgents` entry | Fails closed |

There is **no boot-time network call** and **no silent fallback** between `meta`, `baseten`, `openai`, `codex`, or `custom`.

---

## 2. Official OpenAI API (`INFERENCE_PROVIDER=openai`)

### Configuration and credential type

- **API:** Official OpenAI Responses API (`/v1/responses`) and Chat Completions API (`/v1/chat/completions`) (`https://api.openai.com/v1` by default, HTTPS only).
- **Credential type:** Server-side **OpenAI API key** (`OPENAI_API_KEY`) provisioned for your operator-controlled deployment in the deployment secret manager. Do **not** use consumer/ChatGPT session tokens or browser cookies.
- **Flexible model selection (`OPENAI_MODEL_ID`):** Defaults to `gpt-4.1-mini`. Any valid OpenAI model identifier matching `^[a-zA-Z0-9._:-]+$` (<= 200 chars, e.g., `gpt-4.1-mini`, `gpt-5.3-codex`, `gpt-6-luna`, fine-tuned IDs) is accepted; malformed identifiers containing spaces, slashes, or control characters fail closed with `VALIDATION_FAILED`.
- **API mode (`OPENAI_API_MODE`):** Defaults to `auto` (`responses` for GPT-6+ / Codex / `computer-use` models; `chat` otherwise) or can be pinned explicitly to `responses` or `chat`.
- **Wire tool mapping:** Canonical Isolate tool names (`repo.read_file`, `git.push_branch`, etc.) are mapped on the wire to `^[a-zA-Z0-9_-]+$` (`repo__read_file`, `git__push_branch`) while policy decisions and audit records retain canonical names.
- **Optional endpoint override (`OPENAI_BASE_URL`):** Must be a valid `https://` URL without embedded credentials, query strings, or fragments (`<= 2048` characters). Request-selected endpoints from task payloads or browser input are never accepted.

---

## 3. Official OpenAI Codex App-Server Adapter (`INFERENCE_PROVIDER=codex`)

Modeled on [`pingdotgg/t3code`](https://github.com/pingdotgg/t3code)'s `codex app-server` JSON-RPC 2.0 integration (`packages/mastra/src/agents/codex-protocol.ts` and `packages/mastra/src/agents/codex.ts`):

- **Runtime protocol:** Spawns `@openai/codex` (`codex app-server --listen stdio://`), completes `initialize` / `initialized`, authenticates via JSON-RPC `account/login/start` (`{ type: "apiKey", apiKey }`), starts a thread in `sandbox: "read-only"` + `approvalPolicy: "never"` + `ephemeral: true`, and bridges `WiredToolCollection` as `dynamicTools` (`item/tool/call`).
- **Host isolation:** Runs with an ephemeral temp `CODEX_HOME`, an empty temp `cwd`, host secrets scrubbed from the child environment, and native connectors/plugins/apps/hooks/multi-agent disabled in `config.toml`. Direct host command or file-change approval requests fail closed (`decline` / `denied`), forcing repository actions through Isolate's `createTaskTools` / `SandboxToolBackend` boundary.
- **Credential type:** Official API key via `CODEX_API_KEY` (or explicit `OPENAI_API_KEY` fallback only when `INFERENCE_PROVIDER=codex`). Consumer/ChatGPT browser session cookies are rejected/out of scope.
- **Flexible model selection (`CODEX_MODEL_ID`):** Defaults to `gpt-5.3-codex`. Supports T3 Code aliases (`5.3`, `5.3-spark`, `5.4`) and any valid model identifier matching `^[a-zA-Z0-9._:-]+$` (e.g., `gpt-5.3-codex`, `gpt-6-luna`, `gpt-4.1-mini`); malformed values fail closed with `VALIDATION_FAILED` in `packages/mastra/src/agents/codex.ts`.
- **Optional overrides:** `CODEX_BASE_URL` (strict `https://` URL without credentials/query/hash) and `CODEX_BINARY_PATH` (default `codex`).
- **Usage & failure mapping:** Uses T3 Code delta accumulation (`thread/tokenUsage/updated` total vs `last` breakdown) and normalizes Codex `codexErrorInfo` / HTTP errors into sanitized `PlatformError`s with `cost_usd: null` unless `COST_PRICE_TABLE` supplies a price entry.

---

## 4. Data Boundaries, Terms, Retention, and Billing (OpenAI & Codex)

- **Data sent:** Task prompts built by the worker (`goal`, `fileOwnership`, `acceptanceCriteria`, bounded repository excerpts/tool outputs, and bounded incident context bundles) plus declared tool schemas (`repo.*`, `git.*`, and incident-scoped read-only connector tools).
- **Never sent or exposed:** Deployment secrets (`OPENAI_API_KEY`, `CODEX_API_KEY`, `DATABASE_URL`, GitHub App private keys, webhook HMAC secrets) and customer relay credentials never enter browser bundles, model prompts, sandbox environment variables, logs, `run_events`, or OTLP traces.

Before enabling `INFERENCE_PROVIDER=openai` or `INFERENCE_PROVIDER=codex`, operators must review and accept OpenAI's governing terms and data controls:

- **Terms:** [OpenAI Services Agreement](https://openai.com/policies/services-agreement/)
- **Data & privacy controls:** [OpenAI API Data Controls](https://developers.openai.com/api/docs/guides/your-data)
- **Model training & retention:** Under OpenAI's API data controls, API inputs and outputs submitted with an API key are not used to train OpenAI models by default; default abuse-monitoring logs may be retained for up to 30 days unless your organization is approved for Zero Data Retention (ZDR) on supported endpoints.
- **Credential-sharing restrictions:** OpenAI's Services Agreement and key policies prohibit sharing one account's API keys across unrelated third parties or pasting keys into client/browser interfaces. Keep `OPENAI_API_KEY` and `CODEX_API_KEY` strictly server-side for an operator-controlled deployment (hosted per-tenant BYOK storage is deferred out of scope).
- **Billing & cost tracking:** All token charges are billed directly to the OpenAI organization/project that owns the configured API key. Isolate enforces `WORKER_MAX_TOKENS_PER_TASK`, `WORKER_MAX_OUTPUT_TOKENS_PER_TURN`, and `WORKER_MAX_AGENT_STEPS` regardless of provider. Usage rows record `cost_usd: null` ("unknown") unless you explicitly configure `COST_PRICE_TABLE` for the selected model ID.

---

## 5. Reviewed BYO Agent Adapters (`INFERENCE_PROVIDER=custom`)

Operators can supply a reviewed custom agent implementation without bypassing Isolate's security, policy, or spend controls:

1. Implement `ByoAgentAdapter` (`packages/mastra/src/agents/byo-agent.ts`) — or wrap `createCodexByoAgentAdapter(...)` directly.
2. Register the adapter in `createByoAgentRegistry()` inside your trusted worker composition root (never via dynamic file paths, `eval`, or uploaded user code).
3. Wire it either via `selectRuntimeFactory({ INFERENCE_PROVIDER: "custom", CUSTOM_AGENT_ID: "<id>" }, connectorTools, { customAgents })` or via `bootstrapWorkers(..., { taskExecution: { createRuntime: createCustomAgentRuntimeFactory(adapter) } })`.

Platform guarantees enforced by `createByoAgentRuntime`:
- **Bounded inputs & outputs:** Rejects prompts exceeding `BYO_AGENT_MAX_PROMPT_CHARS` (256 KiB) or `WORKER_MODEL_CONTEXT_WINDOW`, and rejects responses exceeding `BYO_AGENT_MAX_OUTPUT_CHARS` (64 KiB).
- **Tool policy & approvals:** Only the task's policy-gated `WiredToolCollection` (`createTaskTools`) is handed to the adapter; sensitive actions (`git.push_branch`, PR creation, scoped writes) remain gated by `POLICY_DENIED` / `APPROVAL_REQUIRED` and payload-SHA approvals.
- **Deadlines, retries & usage:** Honors `AbortSignal` before and during execution, classifies failures through `toProviderError`, respects `maxTaskTokens` / `priorTaskTokens`, and persists usage with `null` cost when unpriced.

### Runnable offline example

A self-contained example registers a reviewed `ByoAgentAdapter` backed by an injected fake transport and executes a benign sample task (`repo.read_file` succeeds while `git.push_branch` is denied with `APPROVAL_REQUIRED`) through `bootstrapWorkers`:

```bash
INFERENCE_PROVIDER=none SANDBOX_PROVIDER=null bun run apps/worker/src/examples/byo-agent-example.ts
```

Source: [`apps/worker/src/examples/byo-agent-example.ts`](../apps/worker/src/examples/byo-agent-example.ts).

---

## 6. Configure, Rotate, and Disable Guide

### Configure (OpenAI or Codex)
Set in your deployment secret manager (never commit to `.env` or source):

```dotenv
# Option A: Official OpenAI Chat Completions
INFERENCE_PROVIDER=openai
OPENAI_API_KEY=<server-side-openai-api-key>
OPENAI_MODEL_ID=gpt-4.1-mini

# Option B: Official OpenAI Codex App-Server adapter (requires `codex` CLI binary)
# INFERENCE_PROVIDER=codex
# CODEX_API_KEY=<server-side-codex-or-openai-api-key>
# CODEX_MODEL_ID=gpt-5.3-codex
# CODEX_BINARY_PATH=codex

# Optional: only set when routing through an approved HTTPS gateway
# OPENAI_BASE_URL=https://api.openai.com/v1
# CODEX_BASE_URL=https://api.openai.com/v1
# Optional: configure per-model USD pricing if cost_usd caps are required
# COST_PRICE_TABLE={"models":[{"modelId":"gpt-5.3-codex","promptTokenUsdPerMillion":1.75,"completionTokenUsdPerMillion":14}]}
```

Restart the worker process so `createConfiguredWorkerComposition` loads the new configuration.

### Rotate
1. Generate a new project-scoped API key in your OpenAI organization dashboard.
2. Update `OPENAI_API_KEY` or `CODEX_API_KEY` in the deployment secret manager and restart/roll the worker so new jobs pick up the new key.
3. Verify one bounded task completes cleanly, then revoke the old API key in OpenAI.

### Disable
- Set `INFERENCE_PROVIDER=none` (and unset `OPENAI_API_KEY`, `CODEX_API_KEY`, or `CUSTOM_AGENT_ID`) in the deployment configuration and restart the worker.
- When `INFERENCE_PROVIDER=none`, `selectRuntimeFactory` returns `undefined`, no provider configuration is read, and tasks fail closed with `MISSING_CONFIG` without making outbound model calls.
