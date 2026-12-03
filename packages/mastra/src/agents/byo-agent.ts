import { PlatformError } from "@isolate/shared";
import type { WiredToolCollection } from "../tools/registry";
import type { UsagePriceTable } from "./baseten";
import type { ProviderCapabilities } from "./registry";
import {
	assertValidCaps,
	estimatePromptTokens,
	limitSummary,
	mapUsage,
	nextTurnTokenReservation,
	throwIfAborted,
	toolNamesFrom,
	withProviderRetry,
} from "./runtime";
import type {
	AgentTurnCaps,
	AgentTurnRecord,
	AgentUsageListener,
	CodingAgentRuntime,
	TaskContext,
} from "./types";

/**
 * Operator-registered BYO agent adapter contract and runtime wrapper (Issue #2).
 *
 * A reviewed custom agent receives only the bounded task context, prompt,
 * AbortSignal and policy-gated `WiredToolCollection`. Token caps, prompt/output
 * bounds, tool authorization, approvals, error normalization and usage mapping
 * remain strictly under platform control.
 */

export const BYO_AGENT_MAX_PROMPT_CHARS = 256 * 1024;
export const BYO_AGENT_MAX_OUTPUT_CHARS = 64 * 1024;
const ADAPTER_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MAX_ADAPTER_NAME_CHARS = 100;
const DEFAULT_PROVIDER_ID = "custom";
const DEFAULT_MODEL_ID = "custom-agent";

export type ByoAgentAdapterInput = {
	readonly prompt: string;
	readonly context: TaskContext;
	readonly signal: AbortSignal;
	readonly tools: WiredToolCollection;
	readonly caps?: AgentTurnCaps;
};

export type ByoAgentUsage = {
	readonly promptTokens: number;
	readonly completionTokens: number;
	readonly totalTokens?: number;
};

export type ByoAgentAdapterOutput = {
	readonly text: string;
	readonly usage?: ByoAgentUsage | null;
	readonly toolCalls?: readonly string[];
};

export type ByoAgentAdapter = {
	readonly id: string;
	readonly name: string;
	readonly providerId?: string;
	readonly modelId?: string;
	runTurn(input: ByoAgentAdapterInput): Promise<ByoAgentAdapterOutput>;
};

export type ByoAgentRuntimeOptions = {
	tools?: WiredToolCollection;
	onRecord?: (record: AgentTurnRecord) => Promise<void>;
	onUsage?: AgentUsageListener;
	caps?: AgentTurnCaps;
	priceTable?: UsagePriceTable;
};

export type ByoAgentRuntime = CodingAgentRuntime & {
	readonly turns: AgentTurnRecord[];
	readonly totalTokensUsed: number;
};

export function validateByoAgentAdapter(adapter: ByoAgentAdapter): void {
	if (!ADAPTER_ID_PATTERN.test(adapter.id)) {
		throw new PlatformError(
			"VALIDATION_FAILED",
			"custom agent id must match ^[a-z0-9][a-z0-9_-]{0,63}$",
		);
	}
	const trimmedName = adapter.name.trim();
	if (trimmedName.length === 0 || trimmedName.length > MAX_ADAPTER_NAME_CHARS) {
		throw new PlatformError(
			"VALIDATION_FAILED",
			`custom agent name must be 1-${MAX_ADAPTER_NAME_CHARS} characters`,
		);
	}
	if (typeof adapter.runTurn !== "function") {
		throw new PlatformError(
			"VALIDATION_FAILED",
			"custom agent adapter must implement runTurn()",
		);
	}
}

function buildByoCapabilities(
	tools: WiredToolCollection | undefined,
	caps: AgentTurnCaps | undefined,
): ProviderCapabilities {
	return Object.freeze({
		streaming: false,
		toolCalls: tools !== undefined && Object.keys(tools).length > 0,
		approvals: true,
		session: false,
		context: caps?.contextWindowTokens !== undefined,
	});
}

async function runWithAbortRace<T>(
	invoke: () => Promise<T>,
	signal: AbortSignal,
): Promise<T> {
	throwIfAborted(signal);
	let cleanup: (() => void) | undefined;
	const abortPromise = new Promise<never>((_, reject) => {
		const onAbort = (): void => {
			const reason = (signal as AbortSignal & { reason?: unknown }).reason;
			reject(
				reason ?? Object.assign(new Error("aborted"), { name: "AbortError" }),
			);
		};
		signal.addEventListener("abort", onAbort, { once: true });
		cleanup = () => signal.removeEventListener("abort", onAbort);
	});
	try {
		return await Promise.race([invoke(), abortPromise]);
	} finally {
		cleanup?.();
	}
}

function mapByoUsageInput(
	usage: ByoAgentUsage | null | undefined,
): Record<string, unknown> | undefined {
	if (usage === null || usage === undefined) return undefined;
	if (
		typeof usage.promptTokens !== "number" ||
		!Number.isInteger(usage.promptTokens) ||
		usage.promptTokens < 0 ||
		typeof usage.completionTokens !== "number" ||
		!Number.isInteger(usage.completionTokens) ||
		usage.completionTokens < 0
	) {
		throw new PlatformError(
			"VALIDATION_FAILED",
			"custom agent reported invalid token usage",
		);
	}
	if (
		usage.totalTokens !== undefined &&
		(typeof usage.totalTokens !== "number" ||
			!Number.isInteger(usage.totalTokens) ||
			usage.totalTokens < 0)
	) {
		throw new PlatformError(
			"VALIDATION_FAILED",
			"custom agent reported invalid total token usage",
		);
	}
	return {
		promptTokens: usage.promptTokens,
		completionTokens: usage.completionTokens,
		...(usage.totalTokens === undefined
			? {}
			: { totalTokens: usage.totalTokens }),
	};
}

/**
 * Wraps an operator-supplied {@link ByoAgentAdapter} with platform budgets,
 * prompt/output bounds, cancellation, error classification and usage tracking.
 */
export function createByoAgentRuntime(
	adapter: ByoAgentAdapter,
	options: ByoAgentRuntimeOptions = {},
): ByoAgentRuntime {
	validateByoAgentAdapter(adapter);
	if (options.caps) {
		assertValidCaps(options.caps);
	}
	const caps = options.caps;
	const tools = options.tools ?? ({} as WiredToolCollection);
	const model = {
		providerId: adapter.providerId?.trim() || DEFAULT_PROVIDER_ID,
		modelId: adapter.modelId?.trim() || adapter.id || DEFAULT_MODEL_ID,
	};
	const capabilities = buildByoCapabilities(tools, caps);
	const turns: AgentTurnRecord[] = [];
	let nextTurn = 0;
	let totalTokensUsed = caps?.priorTaskTokens ?? 0;
	let lastTurnTokens = 0;
	const onRecord = options.onRecord;
	const onUsage = options.onUsage;

	return {
		id: adapter.id,
		name: adapter.name.trim(),
		capabilities,
		turns,
		get totalTokensUsed() {
			return totalTokensUsed;
		},
		async runTurn(input) {
			throwIfAborted(input.signal);
			if (
				caps &&
				(totalTokensUsed >= caps.maxTaskTokens ||
					totalTokensUsed + lastTurnTokens > caps.maxTaskTokens)
			) {
				throw new PlatformError(
					"BUDGET_EXCEEDED",
					"task token budget exhausted",
				);
			}

			const turn = ++nextTurn;
			const started: AgentTurnRecord = {
				turn,
				status: "started",
				toolCalls: [],
				summary: null,
				usage: null,
			};
			turns.push(started);

			try {
				if (input.prompt.length > BYO_AGENT_MAX_PROMPT_CHARS) {
					throw new PlatformError(
						"BUDGET_EXCEEDED",
						"prompt exceeds custom agent input bound",
					);
				}
				if (caps?.contextWindowTokens !== undefined) {
					const estimatedPromptTokens = estimatePromptTokens(input.prompt);
					if (
						estimatedPromptTokens + caps.maxOutputTokensPerTurn >
						caps.contextWindowTokens
					) {
						throw new PlatformError(
							"BUDGET_EXCEEDED",
							"prompt exceeds configured context window",
						);
					}
				}

				const result = await withProviderRetry(
					() =>
						runWithAbortRace(
							() =>
								adapter.runTurn({
									prompt: input.prompt,
									context: input.context,
									signal: input.signal,
									tools,
									...(caps === undefined ? {} : { caps }),
								}),
							input.signal,
						),
					input.signal,
					caps?.providerRetryAttempts ?? 0,
				);

				if (typeof result?.text !== "string") {
					throw new PlatformError(
						"AGENT_EXECUTION_FAILED",
						"custom agent returned a non-string response",
					);
				}
				if (result.text.length > BYO_AGENT_MAX_OUTPUT_CHARS) {
					throw new PlatformError(
						"BUDGET_EXCEEDED",
						"custom agent output exceeds maximum length",
					);
				}

				const rawUsage = mapByoUsageInput(result.usage);
				const usage = mapUsage(rawUsage, model, options.priceTable);
				if (usage !== null) {
					totalTokensUsed += usage.totalTokens;
				}
				lastTurnTokens = nextTurnTokenReservation(lastTurnTokens, usage);
				if (usage !== null && onUsage) {
					await onUsage(usage);
				}
				if (
					caps !== undefined &&
					result.text === "" &&
					usage !== null &&
					usage.completionTokens >= caps.maxOutputTokensPerTurn
				) {
					throw new PlatformError(
						"BUDGET_EXCEEDED",
						"agent turn exhausted its output budget",
					);
				}

				const toolCalls = toolNamesFrom(
					(result.toolCalls ?? []).map((name) => ({ toolName: name })),
				);
				const finished: AgentTurnRecord = {
					turn,
					status: "finished",
					toolCalls,
					summary: result.text === "" ? null : limitSummary(result.text),
					usage,
				};
				turns[turn - 1] = finished;
				if (onRecord) {
					await onRecord(finished);
				}
				return result.text;
			} catch (error) {
				const failed: AgentTurnRecord = {
					turn,
					status: "failed",
					toolCalls: [],
					summary: limitSummary(
						error instanceof Error ? error.message : String(error),
					),
					usage: null,
				};
				turns[turn - 1] = failed;
				if (onRecord) {
					await onRecord(failed);
				}
				throw error;
			}
		},
	};
}

/**
 * Trusted in-process registry for operator-reviewed BYO agent adapters.
 * Rejects duplicate ids and never loads arbitrary paths or unreviewed code.
 */
export type ByoAgentRegistry = {
	register(adapter: ByoAgentAdapter): ByoAgentAdapter;
	get(id: string): ByoAgentAdapter | undefined;
	has(id: string): boolean;
	list(): readonly string[];
};

export function createByoAgentRegistry(
	initial: readonly ByoAgentAdapter[] = [],
): ByoAgentRegistry {
	const entries = new Map<string, ByoAgentAdapter>();
	const register = (adapter: ByoAgentAdapter): ByoAgentAdapter => {
		validateByoAgentAdapter(adapter);
		if (entries.has(adapter.id)) {
			throw new PlatformError(
				"VALIDATION_FAILED",
				`custom agent "${adapter.id}" is already registered`,
			);
		}
		entries.set(adapter.id, adapter);
		return adapter;
	};
	for (const adapter of initial) {
		register(adapter);
	}
	return {
		register,
		get: (id) => entries.get(id),
		has: (id) => entries.has(id),
		list: () => Array.from(entries.keys()),
	};
}
