# Bring-your-own inference API and agent adapters

| Field | Value |
|---|---|
| Audience | Operators configuring Isolate deployments and maintainers reviewing custom agent adapters |
| Scope | Server-side official OpenAI API selection (`INFERENCE_PROVIDER=openai`) and trusted operator-registered BYO agent adapters (`INFERENCE_PROVIDER=custom`) |
| Offline default | `INFERENCE_PROVIDER=none`, `SANDBOX_PROVIDER=null` |
| Out of scope | Hosted per-user BYOK storage/UI, consumer-session tokens, browser automation, arbitrary uploaded code, and request-selected endpoints |

## 1. Overview

Isolate supports five explicit inference modes via `INFERENCE_PROVIDER`:

| Mode | Purpose | Required server-side config | Fallback behavior |
|---|---|---|---|
| `none` (default) | Offline development and key-free tests | None | Unconfigured runtime (fails closed on task execution) |
| `meta` | Dev and pre-production (`muse-spark-1.3-contributor`) | `META_API_KEY` | Fails closed (`MISSING_CONFIG` / `VALIDATION_FAILED`) |
| `baseten` | Production (`meta-models/muse-spark-open-1026`) | `BASETEN_API_KEY` | Fails closed |
| `openai` | Official non-Meta API via OpenAI Chat Completions | `OPENAI_API_KEY`, optional `OPENAI_MODEL_ID` | Fails closed |
| `custom` | Operator-registered reviewed `ByoAgentAdapter` | `CUSTOM_AGENT_ID` + registered `customAgents` entry | Fails closed |

There is **no boot-time network call** and **no silent fallback** between providers or accounts.

---

## 2. Official OpenAI API (`INFERENCE_PROVIDER=openai`)

### Configuration and credential type

- **API:** Official OpenAI Chat Completions API (`https://api.openai.com/v1` by default, HTTPS only).
- **Credential type:** Server-side **OpenAI API key** (`OPENAI_API_KEY`) provisioned for your operator-controlled deployment in the deployment secret manager. Do **not** use consumer/ChatGPT session tokens or browser cookies.
- **Supported models (`OPENAI_MODEL_ID`):** Defaults to `gpt-4.1-mini`. Allowed values are constrained to the explicit catalog allowlist in `packages/mastra/src/agents/openai.ts` (`gpt-4.1`, `gpt-4.1-mini`, `gpt-4.1-nano`, `gpt-4o`, `gpt-4o-mini`, `gpt-5`, `gpt-5-mini`, `gpt-5-nano`, `gpt-5.1`, `gpt-5.2`, `gpt-5.3-codex`, `gpt-5.4`, `gpt-5.4-mini`, `gpt-5.4-nano`, `o3`, `o3-mini`, `o4-mini`). Any unallowlisted or malformed value fails closed with `VALIDATION_FAILED`.
- **Optional endpoint override (`OPENAI_BASE_URL`):** Must be a valid `https://` URL without embedded credentials, query strings, or fragments (`<= 2048` characters). Request-selected endpoints from task payloads or browser input are never accepted.

### Data sent and credential boundaries

- **Data sent to OpenAI:** Task prompts built by the worker (`goal`, `fileOwnership`, `acceptanceCriteria`, bounded repository excerpts/tool outputs, and bounded incident context bundles) plus declared tool schemas (`repo.*`, `git.*`, and incident-scoped read-only connector tools).
- **Never sent or exposed:** Deployment secrets (`OPENAI_API_KEY`, `DATABASE_URL`, GitHub App private keys, webhook HMAC secrets) and customer relay credentials never enter browser bundles, model prompts, sandbox environment variables, logs, `run_events`, or OTLP traces.

### Provider terms, retention/training controls, and billing

Before enabling `INFERENCE_PROVIDER=openai`, operators must review and accept OpenAI's governing terms and data controls:

- **Terms:** [OpenAI Services Agreement](https://openai.com/policies/services-agreement/)
- **Data & privacy controls:** [OpenAI API Data Controls](https://developers.openai.com/api/docs/guides/your-data)
- **Model training & retention:** Under OpenAI's API data controls, API inputs and outputs are not used to train OpenAI models by default; default abuse-monitoring logs may be retained for up to 30 days unless your organization is approved for Zero Data Retention (ZDR) on supported endpoints.
- **Credential-sharing restrictions:** OpenAI's Services Agreement and key policies prohibit sharing one account's API keys across unrelated third parties or pasting keys into client/browser interfaces. Keep `OPENAI_API_KEY` strictly server-side for an operator-controlled deployment (hosted per-tenant BYOK storage is deferred out of scope).
- **Billing & cost tracking:** All token charges are billed directly to the OpenAI organization/project that owns `OPENAI_API_KEY`. Isolate enforces `WORKER_MAX_TOKENS_PER_TASK`, `WORKER_MAX_OUTPUT_TOKENS_PER_TURN`, and `WORKER_MAX_AGENT_STEPS` regardless of provider. Usage rows record `cost_usd: null` ("unknown") unless you explicitly configure `COST_PRICE_TABLE` for the selected model ID.

---

## 3. Reviewed BYO Agent Adapters (`INFERENCE_PROVIDER=custom`)

Operators can supply a reviewed custom agent implementation without bypassing Isolate's security, policy, or spend controls:

1. Implement `ByoAgentAdapter` (`packages/mastra/src/agents/byo-agent.ts`).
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

## 4. Configure, Rotate, and Disable Guide

### Configure (OpenAI)
Set in your deployment secret manager (never commit to `.env` or source):

```dotenv
INFERENCE_PROVIDER=openai
OPENAI_API_KEY=<server-side-openai-api-key>
OPENAI_MODEL_ID=gpt-4.1-mini
# Optional: only set when routing through an approved HTTPS gateway
# OPENAI_BASE_URL=https://api.openai.com/v1
# Optional: configure per-model USD pricing if cost_usd caps are required
# COST_PRICE_TABLE={"models":[{"modelId":"gpt-4.1-mini","promptTokenUsdPerMillion":0.4,"completionTokenUsdPerMillion":1.6}]}
```

Restart the worker process so `createConfiguredWorkerComposition` loads the new configuration.

### Rotate
1. Generate a new project-scoped API key in your OpenAI organization dashboard.
2. Update `OPENAI_API_KEY` in the deployment secret manager and restart/roll the worker so new jobs pick up the new key.
3. Verify one bounded task completes cleanly, then revoke the old API key in OpenAI.

### Disable
- Set `INFERENCE_PROVIDER=none` (and unset `OPENAI_API_KEY` or `CUSTOM_AGENT_ID`) in the deployment configuration and restart the worker.
- When `INFERENCE_PROVIDER=none`, `selectRuntimeFactory` returns `undefined`, no provider configuration is read, and tasks fail closed with `MISSING_CONFIG` without making outbound model calls.
