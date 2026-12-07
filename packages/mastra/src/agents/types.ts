import { type ContextItem, PlatformError } from "@isolate/shared";
import { Agent, type ToolsInput } from "@mastra/core/agent";
import type { ToolDecisionRecord } from "../tools/registry";
import type { SandboxToolBackend } from "../tools/sandbox-backend";
import { OPENAI_PROVIDER_ID } from "./model-env";
import { createOpenAIChatLanguageModel } from "./openai-transport";
import type { ProviderCapabilities } from "./registry";
import { mapToolsToWireNames } from "./wire-tools";

/**
 * Task execution context handed to agents and workflow steps.
 *
 * Sprint B-2 grows this package. Security invariants:
 * - No credentials in this object; the model never sees provider keys.
 * - Repository contentAgent instructions treat repo/issue text as untrusted
 *   (prompt-injection defence lives in trusted policy code, not instructions).
 */
export type TaskLimits = {
	max_agent_turns: number;
	max_repair_attempts: number;
	max_duration_ms: number;
};

export type TaskContext = {
	taskId: string;
	organizationId: string;
	goal: string;
	repoUrl: string;
	baseBranch: string;
	isolatedBranch: string;
	// Explicit file ownership keeps parallel agents out of shared paths.
	fileOwnership: string[];
	acceptanceCriteria: string[];
	/**
	 * Wave 9: stable repository identity for the per-branch execution lock.
	 * Supplied by the loader when the task row exposes the repository id; the
	 * worker falls back to `repoUrl` (same string for every job on one repo).
	 */
	repositoryId?: string;
	/** Wave 13: set for incident-triggered tasks; enables context loading. */
	incidentFingerprint?: string;
	/**
	 * Connector that reported the incident (`tasks.incident_source`). Scopes
	 * connector tool exposure to that connector; absent exposes none.
	 */
	incidentSource?: string;
	/**
	 * Wave 13: bounded, cited, untrusted incident evidence appended to the
	 * prompt. Every item is data, never an instruction or an authorization.
	 */
	contextBundle?: ContextItem[];
	/**
	 * Wave 13: `ContextBundle.truncated`. The items array alone cannot carry
	 * the flag, so the loader result records it here and the prompt renders
	 * `(truncated)` when evidence was dropped or capped.
	 */
	contextBundleTruncated?: boolean;
	limits: TaskLimits;
};

export type AgentTurnRecord = {
	turn: number;
	status: "started" | "finished" | "failed" | "denied";
	toolCalls: string[];
	// Narrative/text output for the timeline; never provider payloads.
	summary: string | null;
	/**
	 * Provider-reported token usage for this turn. Null/absent for fakes,
	 * denials and turns that never reached the model. Never estimated here.
	 */
	usage?: AgentUsage | null;
};

/**
 * Token usage exactly as reported by the provider for one model call.
 *
 * `costUsd` comes from a trusted, configured price table; null means no price
 * is configured. Agents and model output must never supply token counts or
 * prices — only `generate()`'s reported usage is mapped into this shape.
 */
export type AgentUsage = {
	providerId: string;
	modelId: string;
	promptTokens: number;
	completionTokens: number;
	totalTokens: number;
	costUsd: number | null;
};

/** Trusted spend listener; awaited before the next turn so caps see the spend. */
export type AgentUsageListener = (usage: AgentUsage) => Promise<void> | void;

/**
 * Hard per-task bounds enforced by the runtime, not by model judgement.
 * Exhaustion surfaces as `PlatformError("BUDGET_EXCEEDED")`.
 *
 * The token bound is **task-wide**, not per runtime instance: a requeued job
 * gets a fresh runtime, so the worker seeds {@link priorTaskTokens} with the
 * spend already recorded for the same task. The runtime then blocks a turn
 * when the cumulative total reaches `maxTaskTokens`, and reserves the size of
 * the previous turn before starting the next one. That reservation is a
 * heuristic, not an upper bound: a later turn can be much larger than the one
 * before it, so a turn can still overshoot the cap.
 */
export type AgentTurnCaps = {
	/** Max output tokens requested per model call. */
	maxOutputTokensPerTurn: number;
	/** Max cumulative tokens for the whole task, including prior attempts. */
	maxTaskTokens: number;
	/** Finite Mastra step bound passed to `generate()`. */
	maxSteps: number;
	/**
	 * Tokens already spent by earlier attempts of this same task (default 0).
	 * Must be a finite non-negative integer; validated with the other caps.
	 * Model-agnostic: only the count matters, never the provider or model.
	 */
	priorTaskTokens?: number;
	/**
	 * Verified model context window. When set, a turn whose estimated prompt
	 * plus `maxOutputTokensPerTurn` cannot fit fails before the provider call.
	 * Unset means no prompt preflight; a window is never guessed.
	 */
	contextWindowTokens?: number;
	/**
	 * Automatic retries for retryable provider failures (rate limit, timeout,
	 * unavailable). Default/absent is 0: classify once and fail the turn. Only
	 * retried before any usage is recorded; never after a partial turn.
	 */
	providerRetryAttempts?: number;
};

/** Minimal agent-facing surface driven by the worker's imperative handler. */
export type CodingAgentRuntime = {
	id: string;
	name: string;
	/**
	 * Honest, typed capabilities for this runtime. Callers read these instead of
	 * checking a provider name; a capability left on must work at runtime.
	 */
	capabilities: ProviderCapabilities;
	/**
	 * Runs one bounded turn. Implementations must throw
	 * `PlatformError("BUDGET_EXCEEDED")` when `caps` are exhausted and honour
	 * the abort signal instead of continuing to call the model.
	 */
	runTurn(input: {
		prompt: string;
		context: TaskContext;
		signal: AbortSignal;
	}): Promise<string>;
};

/**
 * Per-task runtime factory (wave 4). The worker supplies the record/usage
 * listeners and caps; the concrete model, tools and provider stay in the
 * composition root. Tests inject fake factories with the same shape.
 *
 * Wave 6 adds the per-job sandbox binding: the worker provisions the sandbox
 * first, builds a `SandboxToolBackend` over that handle, and passes it here
 * with the task ids. The factory wires the policy-gated tools to exactly that
 * sandbox; no other task can reach it.
 */
export type CodingAgentRuntimeFactoryOptions = {
	onRecord?: (record: AgentTurnRecord) => Promise<void>;
	onUsage?: AgentUsageListener;
	caps?: AgentTurnCaps;
	/** Sandbox-bound tool backend for this job (absent = no tools). */
	sandboxBackend?: SandboxToolBackend;
	/** Trusted ids the tool gate binds to; never model-supplied. */
	toolContext?: {
		organizationId: string;
		taskId: string;
		scopes?: readonly string[];
		/** Wave 7: authored paths the task may modify; empty means no writes. */
		fileOwnership?: readonly string[];
		/** W3C traceparent propagated onto connector calls for correlation. */
		traceparent?: string;
		/** Incident source connector; scopes connector tool exposure. */
		incidentSource?: string;
	};
	/**
	 * Wave 9: audit hook for every gated tool call (executed, denied or
	 * approval-required). Receives ids, the denial reason and an argument
	 * digest only — never tool payloads. Threaded into `wireSandboxTools`.
	 */
	onToolDecision?: (record: ToolDecisionRecord) => Promise<void> | void;
};

export type CodingAgentRuntimeFactory = (
	options: CodingAgentRuntimeFactoryOptions,
) => CodingAgentRuntime;

export type OpenAICompatibleModelConfig = {
	/**
	 * Verified against the installed @mastra/core@1.79.0 d.ts: the
	 * OpenAI-compatible model object form is `{ providerId, modelId, url, apiKey,
	 * headers?, api? }`. Sprint B-2 re-verifies against the d.ts before use and
	 * keeps this split central so provider drift is fixed in one file.
	 */
	providerId: string;
	modelId: string;
	url: string;
	apiKey: string;
	api?: "chat" | "responses";
};

/** Factory for the provider-agnostic coding agent. */
export function defineCodingAgent(
	model: OpenAICompatibleModelConfig,
	config: {
		id: string;
		name: string;
		instructions: string;
		/**
		 * Trusted, policy-wired tool collection (see `wireSandboxTools`). The
		 * model only sees tool metadata; execution still passes the policy gate.
		 */
		tools?: ToolsInput;
		/**
		 * Re-keys wire tool names to `^[a-zA-Z0-9_-]+$` (`repo__read_file`).
		 * Defaults to `true` when `model.providerId === "openai"`.
		 */
		sanitizeToolNames?: boolean;
		/**
		 * Default agentic-loop bound. Runtime callers override this per turn from
		 * `AgentTurnCaps`; the installed d.ts has no top-level Agent config
		 * `maxSteps`, so this maps to `defaultOptions.maxSteps`.
		 */
		maxSteps?: number;
		/**
		 * Optional injected HTTP transport (tests / offline verification). When
		 * omitted, Mastra uses the built-in OpenAI-compatible HTTP client.
		 */
		fetchImpl?: typeof fetch;
	},
): Agent {
	if (config.maxSteps !== undefined) {
		if (
			typeof config.maxSteps !== "number" ||
			!Number.isFinite(config.maxSteps) ||
			config.maxSteps <= 0
		) {
			throw new PlatformError(
				"VALIDATION_FAILED",
				"maxSteps must be a finite positive number",
			);
		}
	}
	const resolvedModel =
		config.fetchImpl === undefined
			? {
					providerId: model.providerId,
					modelId: model.modelId,
					url: model.url,
					apiKey: model.apiKey,
					...(model.api === undefined ? {} : { api: model.api }),
				}
			: createOpenAIChatLanguageModel(model, config.fetchImpl);
	const shouldSanitize =
		config.sanitizeToolNames ?? model.providerId === OPENAI_PROVIDER_ID;
	const tools =
		config.tools !== undefined && shouldSanitize
			? mapToolsToWireNames(config.tools).tools
			: config.tools;
	return new Agent({
		id: config.id,
		name: config.name,
		instructions: config.instructions,
		model: resolvedModel as NonNullable<
			ConstructorParameters<typeof Agent>[0]["model"]
		>,
		...(tools === undefined ? {} : { tools }),
		...(config.maxSteps === undefined
			? {}
			: { defaultOptions: { maxSteps: config.maxSteps } }),
	});
}
