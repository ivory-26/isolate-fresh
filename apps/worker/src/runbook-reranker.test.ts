import { describe, expect, test } from "bun:test";
import type { Logger } from "@isolate/shared";
import {
	FIXED_SYNTHETIC_RUNBOOK_QUERY,
	FIXED_SYNTHETIC_RUNBOOK_QUERY_ID,
	PUBLIC_RUNBOOK_CORPUS,
} from "./runbook-corpus";
import {
	createSuperlinkedRunbookReranker,
	DEFAULT_SUPERLINKED_SIE_BASE_URL,
	DEFAULT_SUPERLINKED_SIE_MODEL,
	loadRunbookRerankerConfig,
} from "./runbook-reranker";

function makeFakeLogger() {
	const entries: Array<{ level: string; message: string; fields?: unknown }> =
		[];
	const logger: Logger = {
		debug(message, fields) {
			entries.push({ level: "debug", message, fields });
		},
		info(message, fields) {
			entries.push({ level: "info", message, fields });
		},
		warn(message, fields) {
			entries.push({ level: "warn", message, fields });
		},
		error(message, fields) {
			entries.push({ level: "error", message, fields });
		},
		child() {
			return logger;
		},
	};
	return { logger, entries };
}

function requireReranker(
	fn: ReturnType<typeof createSuperlinkedRunbookReranker>,
) {
	if (!fn) {
		throw new Error("expected enabled reranker function");
	}
	return fn;
}

describe("loadRunbookRerankerConfig", () => {
	test("defaults to disabled with official SIE model and base URL", () => {
		const config = loadRunbookRerankerConfig({});
		expect(config.enabled).toBe(false);
		expect(config.apiKey).toBeUndefined();
		expect(config.baseUrl).toBe(DEFAULT_SUPERLINKED_SIE_BASE_URL);
		expect(config.model).toBe(DEFAULT_SUPERLINKED_SIE_MODEL);
		expect(config.timeoutMs).toBe(4_000);
	});

	test("rejects out-of-bounds timeoutMs", () => {
		expect(() =>
			loadRunbookRerankerConfig({
				SUPERLINKED_RUNBOOK_RERANK_ENABLED: "true",
				SUPERLINKED_SIE_TIMEOUT_MS: "50",
			}),
		).toThrow();
	});
});

describe("createSuperlinkedRunbookReranker", () => {
	test("returns null and makes zero calls when disabled", () => {
		let calls = 0;
		const reranker = createSuperlinkedRunbookReranker(
			loadRunbookRerankerConfig({}),
			{
				fetchFn: async () => {
					calls += 1;
					throw new Error("should not be called");
				},
			},
		);
		expect(reranker).toBeNull();
		expect(calls).toBe(0);
	});

	test("missing API key makes zero calls and returns deterministic baseline ordering", async () => {
		let calls = 0;
		const { logger } = makeFakeLogger();
		const reranker = requireReranker(
			createSuperlinkedRunbookReranker(
				loadRunbookRerankerConfig({
					SUPERLINKED_RUNBOOK_RERANK_ENABLED: "true",
				}),
				{
					logger,
					now: () => new Date("2026-12-03T18:00:00.000Z"),
					fetchFn: async () => {
						calls += 1;
						throw new Error("should not be called");
					},
				},
			),
		);

		const result = await reranker();
		expect(calls).toBe(0);
		expect(result.mode).toBe("baseline_fallback");
		expect(result.reason).toBe("missing_config");
		expect(result.queryId).toBe(FIXED_SYNTHETIC_RUNBOOK_QUERY_ID);
		expect(result.topThree.map((item) => item.id)).toEqual(["0", "1", "2"]);
		expect(result.contextItems.map((item) => item.url)).toEqual(
			PUBLIC_RUNBOOK_CORPUS.slice(0, 3).map((item) => item.url),
		);
	});

	test("fake SIE response changes top-3 ordering and sends only fixed query and allowlisted excerpts", async () => {
		const requests: Array<{
			url: string;
			method: string | undefined;
			auth: string | null;
			body: {
				query: { text: string };
				items: Array<{ id: string; text: string }>;
			};
		}> = [];
		const { logger, entries } = makeFakeLogger();
		const secretKey = "sie-test-secret-key-do-not-log";

		const reranker = requireReranker(
			createSuperlinkedRunbookReranker(
				loadRunbookRerankerConfig({
					SUPERLINKED_RUNBOOK_RERANK_ENABLED: "true",
					SUPERLINKED_SIE_API_KEY: secretKey,
				}),
				{
					logger,
					now: () => new Date("2026-12-03T18:00:00.000Z"),
					fetchFn: async (input, init) => {
						const headers = new Headers(init?.headers);
						requests.push({
							url: String(input),
							method: init?.method,
							auth: headers.get("Authorization"),
							body: JSON.parse(String(init?.body)),
						});
						return new Response(
							JSON.stringify({
								model: DEFAULT_SUPERLINKED_SIE_MODEL,
								scores: [
									{ item_id: "0", score: 0.12, rank: 5 },
									{ item_id: "1", score: 0.18, rank: 4 },
									{ item_id: "2", score: 0.21, rank: 3 },
									{ item_id: "3", score: 0.94, rank: 0 },
									{ item_id: "4", score: 0.88, rank: 1 },
									{ item_id: "5", score: 0.91, rank: 2 },
								],
								usage: { prompt_tokens: 310, total_tokens: 310 },
							}),
							{ status: 200, headers: { "Content-Type": "application/json" } },
						);
					},
				},
			),
		);

		const result = await reranker();
		expect(requests).toHaveLength(1);
		const req = requests[0];
		expect(req?.url).toBe(
			"https://api.superlinked.com/v1/score/Qwen%2FQwen3-Reranker-0.6B",
		);
		expect(req?.method).toBe("POST");
		expect(req?.auth).toBe(`Bearer ${secretKey}`);
		expect(req?.body.query.text).toBe(FIXED_SYNTHETIC_RUNBOOK_QUERY);
		expect(req?.body.items.map((item) => item.id)).toEqual([
			"0",
			"1",
			"2",
			"3",
			"4",
			"5",
		]);

		expect(result.mode).toBe("reranked");
		expect(result.reason).toBe("ok");
		expect(result.topThree.map((item) => item.id)).toEqual(["3", "5", "4"]);
		expect(result.topThree.map((item) => item.rank)).toEqual([1, 2, 3]);
		expect(result.topThree[0]?.url).toBe(PUBLIC_RUNBOOK_CORPUS[3]?.url);
		expect(result.contextItems).toHaveLength(3);
		expect(result.contextItems.map((item) => item.url)).toEqual([
			PUBLIC_RUNBOOK_CORPUS[3]?.url,
			PUBLIC_RUNBOOK_CORPUS[5]?.url,
			PUBLIC_RUNBOOK_CORPUS[4]?.url,
		]);
		expect(result.usage).toEqual({ promptTokens: 310, totalTokens: 310 });
		expect(JSON.stringify(entries)).not.toContain(secretKey);
		expect(JSON.stringify(result)).not.toContain(secretKey);
	});

	test("429 rate limit makes exactly one request with no waiting and falls back to baseline", async () => {
		let calls = 0;
		const reranker = requireReranker(
			createSuperlinkedRunbookReranker(
				loadRunbookRerankerConfig({
					SUPERLINKED_RUNBOOK_RERANK_ENABLED: "true",
					SUPERLINKED_SIE_API_KEY: "sie-key",
				}),
				{
					fetchFn: async () => {
						calls += 1;
						return new Response(JSON.stringify({ code: "RATE_LIMIT" }), {
							status: 429,
							headers: {
								"Retry-After": "30",
								"X-SIE-Error-Code": "RATE_LIMIT",
							},
						});
					},
				},
			),
		);

		const result = await reranker();
		expect(calls).toBe(1);
		expect(result.mode).toBe("baseline_fallback");
		expect(result.reason).toBe("rate_limited");
		expect(result.topThree.map((item) => item.id)).toEqual(["0", "1", "2"]);
	});

	test("503 cold start makes exactly one request with no capacity waiting and falls back to baseline", async () => {
		let calls = 0;
		const reranker = requireReranker(
			createSuperlinkedRunbookReranker(
				loadRunbookRerankerConfig({
					SUPERLINKED_RUNBOOK_RERANK_ENABLED: "true",
					SUPERLINKED_SIE_API_KEY: "sie-key",
				}),
				{
					fetchFn: async () => {
						calls += 1;
						return new Response(JSON.stringify({ code: "PROVISIONING" }), {
							status: 503,
							headers: { "Retry-After": "45" },
						});
					},
				},
			),
		);

		const result = await reranker();
		expect(calls).toBe(1);
		expect(result.mode).toBe("baseline_fallback");
		expect(result.reason).toBe("cold_start");
		expect(result.topThree.map((item) => item.id)).toEqual(["0", "1", "2"]);
	});

	test("timeout makes exactly one request and falls back to baseline", async () => {
		let calls = 0;
		const reranker = requireReranker(
			createSuperlinkedRunbookReranker(
				loadRunbookRerankerConfig({
					SUPERLINKED_RUNBOOK_RERANK_ENABLED: "true",
					SUPERLINKED_SIE_API_KEY: "sie-key",
					SUPERLINKED_SIE_TIMEOUT_MS: "250",
				}),
				{
					fetchFn: async () => {
						calls += 1;
						const error = new Error("timed out");
						error.name = "TimeoutError";
						throw error;
					},
				},
			),
		);

		const result = await reranker();
		expect(calls).toBe(1);
		expect(result.mode).toBe("baseline_fallback");
		expect(result.reason).toBe("timeout");
		expect(result.topThree.map((item) => item.id)).toEqual(["0", "1", "2"]);
	});

	test("provider 500 error falls back to baseline after one request", async () => {
		let calls = 0;
		const reranker = requireReranker(
			createSuperlinkedRunbookReranker(
				loadRunbookRerankerConfig({
					SUPERLINKED_RUNBOOK_RERANK_ENABLED: "true",
					SUPERLINKED_SIE_API_KEY: "sie-key",
				}),
				{
					fetchFn: async () => {
						calls += 1;
						return new Response("internal error", { status: 500 });
					},
				},
			),
		);

		const result = await reranker();
		expect(calls).toBe(1);
		expect(result.mode).toBe("baseline_fallback");
		expect(result.reason).toBe("provider_error");
		expect(result.topThree.map((item) => item.id)).toEqual(["0", "1", "2"]);
	});

	test("out-of-range item_id in SIE response falls back to baseline", async () => {
		let calls = 0;
		const reranker = requireReranker(
			createSuperlinkedRunbookReranker(
				loadRunbookRerankerConfig({
					SUPERLINKED_RUNBOOK_RERANK_ENABLED: "true",
					SUPERLINKED_SIE_API_KEY: "sie-key",
				}),
				{
					fetchFn: async () => {
						calls += 1;
						return new Response(
							JSON.stringify({
								scores: [
									{ item_id: "3", score: 0.95 },
									{ item_id: "99", score: 0.99 },
								],
							}),
							{ status: 200, headers: { "Content-Type": "application/json" } },
						);
					},
				},
			),
		);

		const result = await reranker();
		expect(calls).toBe(1);
		expect(result.mode).toBe("baseline_fallback");
		expect(result.reason).toBe("invalid_result");
		expect(result.topThree.map((item) => item.id)).toEqual(["0", "1", "2"]);
	});

	test("malformed JSON in SIE response falls back to baseline", async () => {
		let calls = 0;
		const reranker = requireReranker(
			createSuperlinkedRunbookReranker(
				loadRunbookRerankerConfig({
					SUPERLINKED_RUNBOOK_RERANK_ENABLED: "true",
					SUPERLINKED_SIE_API_KEY: "sie-key",
				}),
				{
					fetchFn: async () => {
						calls += 1;
						return new Response("{not-json", { status: 200 });
					},
				},
			),
		);

		const result = await reranker();
		expect(calls).toBe(1);
		expect(result.mode).toBe("baseline_fallback");
		expect(result.reason).toBe("invalid_result");
		expect(result.topThree.map((item) => item.id)).toEqual(["0", "1", "2"]);
	});
});
