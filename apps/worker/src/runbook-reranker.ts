import {
	CONTEXT_SHA256_PATTERN,
	type ContextItem,
	type Logger,
	MAX_CONTEXT_EXCERPT_CHARS,
	MAX_CONTEXT_TITLE_CHARS,
} from "@isolate/shared";
import { z } from "zod";
import {
	FIXED_SYNTHETIC_RUNBOOK_QUERY,
	FIXED_SYNTHETIC_RUNBOOK_QUERY_ID,
	PUBLIC_RUNBOOK_CORPUS,
	type RunbookCorpusEntry,
} from "./runbook-corpus";

export const DEFAULT_SUPERLINKED_SIE_BASE_URL = "https://api.superlinked.com";
export const DEFAULT_SUPERLINKED_SIE_MODEL = "Qwen/Qwen3-Reranker-0.6B";
export const DEFAULT_SUPERLINKED_SIE_TIMEOUT_MS = 4_000;
export const MIN_SUPERLINKED_SIE_TIMEOUT_MS = 250;
export const MAX_SUPERLINKED_SIE_TIMEOUT_MS = 15_000;

export const MAX_RUNBOOK_CORPUS_ITEMS = 8;
export const MAX_RUNBOOK_QUERY_CHARS = 512;
export const MAX_RUNBOOK_EXCERPT_CHARS = 800;
export const MAX_RANKED_RUNBOOKS = 3;

export type RunbookRerankerConfig = {
	readonly enabled: boolean;
	readonly apiKey: string | undefined;
	readonly baseUrl: string;
	readonly model: string;
	readonly timeoutMs: number;
};

export type RunbookRerankMode = "reranked" | "baseline_fallback";

export type RunbookRerankReason =
	| "ok"
	| "missing_config"
	| "timeout"
	| "rate_limited"
	| "cold_start"
	| "provider_error"
	| "invalid_result";

export type RankedRunbookItem = {
	readonly id: string;
	readonly title: string;
	readonly url: string;
	readonly excerpt: string;
	readonly sha256: string;
	readonly score: number | null;
	readonly rank: number;
};

export type RunbookRerankUsage = {
	readonly promptTokens?: number;
	readonly totalTokens?: number;
};

export type RunbookRerankResult = {
	readonly mode: RunbookRerankMode;
	readonly reason: RunbookRerankReason;
	readonly model: string;
	readonly queryId: string;
	readonly topThree: readonly RankedRunbookItem[];
	readonly contextItems: readonly ContextItem[];
	readonly usage?: RunbookRerankUsage;
};

export type RunbookFetchFn = (
	input: string | URL,
	init?: RequestInit,
) => Promise<Response>;

export type RunbookRerankerDeps = {
	readonly fetchFn?: RunbookFetchFn;
	readonly now?: () => Date;
	readonly logger?: Logger;
	readonly corpus?: readonly RunbookCorpusEntry[];
	readonly query?: string;
	readonly queryId?: string;
};

const runbookRerankerConfigSchema = z.object({
	enabled: z.boolean().default(false),
	apiKey: z.string().trim().min(1).optional(),
	baseUrl: z
		.string()
		.trim()
		.url()
		.refine((value) => {
			const parsed = new URL(value);
			return (
				(parsed.protocol === "https:" || parsed.protocol === "http:") &&
				parsed.username === "" &&
				parsed.password === ""
			);
		}, "SIE base URL must be http(s) without credentials")
		.default(DEFAULT_SUPERLINKED_SIE_BASE_URL),
	model: z
		.string()
		.trim()
		.min(1)
		.max(128)
		.default(DEFAULT_SUPERLINKED_SIE_MODEL),
	timeoutMs: z.coerce
		.number()
		.int()
		.min(MIN_SUPERLINKED_SIE_TIMEOUT_MS)
		.max(MAX_SUPERLINKED_SIE_TIMEOUT_MS)
		.default(DEFAULT_SUPERLINKED_SIE_TIMEOUT_MS),
});

/**
 * Loads opt-in Superlinked SIE Serverless configuration from env.
 * Disabled by default; never throws on missing API key (degrades to baseline).
 */
export function loadRunbookRerankerConfig(
	env: Record<string, string | undefined> = process.env,
): RunbookRerankerConfig {
	const enabledRaw =
		env.SUPERLINKED_RUNBOOK_RERANK_ENABLED?.trim().toLowerCase();
	const parsed = runbookRerankerConfigSchema.safeParse({
		enabled: enabledRaw === "true" || enabledRaw === "1",
		...(env.SUPERLINKED_SIE_API_KEY?.trim()
			? { apiKey: env.SUPERLINKED_SIE_API_KEY.trim() }
			: {}),
		...(env.SUPERLINKED_SIE_BASE_URL?.trim()
			? { baseUrl: env.SUPERLINKED_SIE_BASE_URL.trim() }
			: {}),
		...(env.SUPERLINKED_SIE_MODEL?.trim()
			? { model: env.SUPERLINKED_SIE_MODEL.trim() }
			: {}),
		...(env.SUPERLINKED_SIE_TIMEOUT_MS?.trim()
			? { timeoutMs: env.SUPERLINKED_SIE_TIMEOUT_MS.trim() }
			: {}),
	});
	if (!parsed.success) {
		throw new Error(
			"runbook reranker config invalid: check SUPERLINKED_* environment values",
		);
	}
	return {
		enabled: parsed.data.enabled,
		apiKey: parsed.data.apiKey,
		baseUrl: parsed.data.baseUrl,
		model: parsed.data.model,
		timeoutMs: parsed.data.timeoutMs,
	};
}

const sieScoreEntrySchema = z.object({
	item_id: z.string().min(1),
	score: z.number().finite(),
	rank: z.number().int().nonnegative().optional(),
});

const sieScoreResponseSchema = z.object({
	model: z.string().optional(),
	scores: z.array(sieScoreEntrySchema).min(1),
	usage: z
		.object({
			prompt_tokens: z.number().int().nonnegative().optional(),
			total_tokens: z.number().int().nonnegative().optional(),
		})
		.optional(),
});

function toContextItem(
	item: RunbookCorpusEntry,
	fetchedAt: string,
): ContextItem {
	const title = item.title.slice(0, MAX_CONTEXT_TITLE_CHARS);
	const excerpt = item.excerpt.slice(0, MAX_CONTEXT_EXCERPT_CHARS);
	const sha256 = CONTEXT_SHA256_PATTERN.test(item.sha256)
		? item.sha256
		: "0".repeat(64);
	return {
		source: "generic",
		kind: "runbook",
		title,
		url: item.url,
		excerpt,
		fetchedAt,
		trustLevel: "untrusted",
		sha256,
	};
}

function buildBaselineResult(
	corpus: readonly RunbookCorpusEntry[],
	model: string,
	queryId: string,
	reason: RunbookRerankReason,
	fetchedAt: string,
): RunbookRerankResult {
	const top = corpus.slice(0, MAX_RANKED_RUNBOOKS);
	return {
		mode: "baseline_fallback",
		reason,
		model,
		queryId,
		topThree: top.map((entry, idx) => ({
			id: entry.id,
			title: entry.title,
			url: entry.url,
			excerpt: entry.excerpt,
			sha256: entry.sha256,
			score: null,
			rank: idx + 1,
		})),
		contextItems: top.map((entry) => toContextItem(entry, fetchedAt)),
	};
}

function isTimeoutError(error: unknown): boolean {
	if (error === null || typeof error !== "object") return false;
	const name = (error as { name?: unknown }).name;
	return name === "TimeoutError" || name === "AbortError";
}

/**
 * Creates a bounded, fail-open Superlinked SIE Serverless runbook reranker.
 *
 * Guarantees:
 * - Returns `null` when `config.enabled` is false (zero network calls).
 * - Makes at most ONE `POST /v1/score/{model}` request per run.
 * - Disables retries and capacity waiting: 429, 503, timeouts, provider errors,
 *   missing keys, and invalid/out-of-range responses immediately fall back to
 *   deterministic baseline ordering.
 * - Sends only the fixed synthetic query and allowlisted public excerpts.
 */
export function createSuperlinkedRunbookReranker(
	config: RunbookRerankerConfig,
	deps: RunbookRerankerDeps = {},
): (() => Promise<RunbookRerankResult>) | null {
	if (!config.enabled) {
		return null;
	}

	const fetchFn = deps.fetchFn ?? fetch;
	const now = deps.now ?? (() => new Date());
	const logger = deps.logger;
	const corpus = (deps.corpus ?? PUBLIC_RUNBOOK_CORPUS).slice(
		0,
		MAX_RUNBOOK_CORPUS_ITEMS,
	);
	const query = (deps.query ?? FIXED_SYNTHETIC_RUNBOOK_QUERY).slice(
		0,
		MAX_RUNBOOK_QUERY_CHARS,
	);
	const queryId = deps.queryId ?? FIXED_SYNTHETIC_RUNBOOK_QUERY_ID;

	return async function rerankRunbooks(): Promise<RunbookRerankResult> {
		const fetchedAt = now().toISOString();

		if (!config.apiKey) {
			logger?.warn("superlinked runbook rerank skipped: missing API key", {
				queryId,
				model: config.model,
			});
			return buildBaselineResult(
				corpus,
				config.model,
				queryId,
				"missing_config",
				fetchedAt,
			);
		}

		if (corpus.length === 0) {
			return buildBaselineResult(
				corpus,
				config.model,
				queryId,
				"invalid_result",
				fetchedAt,
			);
		}

		const endpoint = `${config.baseUrl.replace(/\/+$/, "")}/v1/score/${encodeURIComponent(config.model)}`;
		const body = JSON.stringify({
			query: { text: query },
			items: corpus.map((entry) => ({
				id: entry.id,
				text: entry.excerpt.slice(0, MAX_RUNBOOK_EXCERPT_CHARS),
			})),
		});

		let response: Response;
		try {
			response = await fetchFn(endpoint, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${config.apiKey}`,
					"Content-Type": "application/json",
				},
				body,
				signal: AbortSignal.timeout(config.timeoutMs),
				redirect: "error",
			});
		} catch (error) {
			const reason: RunbookRerankReason = isTimeoutError(error)
				? "timeout"
				: "provider_error";
			logger?.warn("superlinked runbook rerank failed; using baseline", {
				queryId,
				model: config.model,
				reason,
			});
			return buildBaselineResult(
				corpus,
				config.model,
				queryId,
				reason,
				fetchedAt,
			);
		}

		if (!response.ok) {
			const reason: RunbookRerankReason =
				response.status === 429
					? "rate_limited"
					: response.status === 503
						? "cold_start"
						: "provider_error";
			logger?.warn("superlinked runbook rerank non-ok status; using baseline", {
				queryId,
				model: config.model,
				status: response.status,
				reason,
			});
			return buildBaselineResult(
				corpus,
				config.model,
				queryId,
				reason,
				fetchedAt,
			);
		}

		let rawJson: unknown;
		try {
			rawJson = await response.json();
		} catch {
			logger?.warn("superlinked runbook rerank invalid json; using baseline", {
				queryId,
				model: config.model,
			});
			return buildBaselineResult(
				corpus,
				config.model,
				queryId,
				"invalid_result",
				fetchedAt,
			);
		}

		const parsed = sieScoreResponseSchema.safeParse(rawJson);
		if (!parsed.success) {
			logger?.warn(
				"superlinked runbook rerank schema mismatch; using baseline",
				{
					queryId,
					model: config.model,
				},
			);
			return buildBaselineResult(
				corpus,
				config.model,
				queryId,
				"invalid_result",
				fetchedAt,
			);
		}

		const corpusById = new Map<
			string,
			{ entry: RunbookCorpusEntry; index: number }
		>();
		corpus.forEach((entry, index) => {
			corpusById.set(entry.id, { entry, index });
		});

		const seenIds = new Set<string>();
		const scoredEntries: Array<{
			entry: RunbookCorpusEntry;
			baselineIndex: number;
			score: number;
		}> = [];

		for (const item of parsed.data.scores) {
			const match = corpusById.get(item.item_id);
			if (!match || seenIds.has(item.item_id)) {
				logger?.warn(
					"superlinked runbook rerank out-of-range or duplicate item_id; using baseline",
					{
						queryId,
						model: config.model,
					},
				);
				return buildBaselineResult(
					corpus,
					config.model,
					queryId,
					"invalid_result",
					fetchedAt,
				);
			}
			seenIds.add(item.item_id);
			scoredEntries.push({
				entry: match.entry,
				baselineIndex: match.index,
				score: item.score,
			});
		}

		scoredEntries.sort((a, b) => {
			if (b.score !== a.score) return b.score - a.score;
			return a.baselineIndex - b.baselineIndex;
		});

		const top = scoredEntries.slice(0, MAX_RANKED_RUNBOOKS);
		const usage = parsed.data.usage
			? {
					...(parsed.data.usage.prompt_tokens !== undefined
						? { promptTokens: parsed.data.usage.prompt_tokens }
						: {}),
					...(parsed.data.usage.total_tokens !== undefined
						? { totalTokens: parsed.data.usage.total_tokens }
						: {}),
				}
			: undefined;

		logger?.info("superlinked runbook rerank completed", {
			queryId,
			model: config.model,
			topIds: top.map((item) => item.entry.id),
			...(usage ?? {}),
		});

		return {
			mode: "reranked",
			reason: "ok",
			model: config.model,
			queryId,
			topThree: top.map((item, idx) => ({
				id: item.entry.id,
				title: item.entry.title,
				url: item.entry.url,
				excerpt: item.entry.excerpt,
				sha256: item.entry.sha256,
				score: item.score,
				rank: idx + 1,
			})),
			contextItems: top.map((item) => toContextItem(item.entry, fetchedAt)),
			...(usage ? { usage } : {}),
		};
	};
}
