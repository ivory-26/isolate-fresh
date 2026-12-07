import { describe, expect, test } from "bun:test";
import { PlatformError } from "@isolate/shared";
import type { SandboxToolBackend } from "../tools/sandbox-backend";
import { wireSandboxTools } from "../tools/sandbox-tools";
import {
	isSupportedOpenAIModelId,
	OPENAI_DEFAULT_BASE_URL,
	OPENAI_DEFAULT_MODEL_ID,
	OPENAI_PROVIDER_ID,
	openaiModelConfig,
} from "./openai";
import { resolveModelDescriptor } from "./registry";
import { createMastraAgentRuntime } from "./runtime";
import { type AgentUsage, defineCodingAgent, type TaskContext } from "./types";
import { createWireToolNameMaps, mapToolsToWireNames } from "./wire-tools";

const KEY = "test-openai-key-never-echoed";

const CONTEXT: TaskContext = {
	taskId: "11111111-1111-4111-8111-111111111111",
	organizationId: "22222222-2222-4222-8222-222222222222",
	goal: "Inspect README.md",
	repoUrl: "https://example.invalid/repo.git",
	baseBranch: "main",
	isolatedBranch: "task/openai-test",
	fileOwnership: ["README.md"],
	acceptanceCriteria: ["README.md inspected"],
	limits: {
		max_agent_turns: 2,
		max_repair_attempts: 0,
		max_duration_ms: 30_000,
	},
};

const BACKEND: SandboxToolBackend = {
	async readFile(path: string) {
		return { content: `file:${path}`, truncated: false };
	},
	async listFiles() {
		return ["README.md"];
	},
	async search() {
		return [];
	},
	async exec() {
		return {
			exitCode: 0,
			stdout: "",
			stderr: "",
			durationMs: 1,
			truncated: false,
		};
	},
	async git() {
		return {
			exitCode: 0,
			stdout: "",
			stderr: "",
			durationMs: 1,
			truncated: false,
		};
	},
};

describe("openaiModelConfig", () => {
	test("defaults to official OpenAI endpoint and allowlisted model", () => {
		expect(openaiModelConfig({ OPENAI_API_KEY: `  ${KEY}  ` })).toEqual({
			providerId: OPENAI_PROVIDER_ID,
			modelId: OPENAI_DEFAULT_MODEL_ID,
			url: OPENAI_DEFAULT_BASE_URL,
			apiKey: KEY,
		});
	});

	test("accepts flexible model overrides, OPENAI_API_MODE routing, and normalized https base urls", () => {
		const config = openaiModelConfig({
			OPENAI_API_KEY: KEY,
			OPENAI_MODEL_ID: "gpt-4.1",
			OPENAI_BASE_URL: "https://gateway.example.test/v1/",
		});
		expect(config.modelId).toBe("gpt-4.1");
		expect(config.url).toBe("https://gateway.example.test/v1");
		expect(config.api).toBeUndefined();
		expect(isSupportedOpenAIModelId("gpt-4.1")).toBe(true);
		expect(isSupportedOpenAIModelId("gpt-6-luna")).toBe(true);
		expect(isSupportedOpenAIModelId("ft:gpt-4.1:org:custom:1")).toBe(true);
		expect(isSupportedOpenAIModelId("not/a-valid-model")).toBe(false);
		expect(isSupportedOpenAIModelId("bad model")).toBe(false);

		const luna = openaiModelConfig({
			OPENAI_API_KEY: KEY,
			OPENAI_MODEL_ID: "gpt-6-luna",
		});
		expect(luna.modelId).toBe("gpt-6-luna");
		expect(luna.api).toBe("responses");

		const forcedResponses = openaiModelConfig({
			OPENAI_API_KEY: KEY,
			OPENAI_MODEL_ID: "gpt-4.1-mini",
			OPENAI_API_MODE: "responses",
		});
		expect(forcedResponses.api).toBe("responses");

		const forcedChat = openaiModelConfig({
			OPENAI_API_KEY: KEY,
			OPENAI_MODEL_ID: "gpt-6-luna",
			OPENAI_API_MODE: "chat",
		});
		expect(forcedChat.api).toBeUndefined();
	});

	test("missing or blank key fails closed with MISSING_CONFIG", () => {
		for (const env of [{}, { OPENAI_API_KEY: "   " }]) {
			let caught: unknown;
			try {
				openaiModelConfig(env);
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(PlatformError);
			expect((caught as PlatformError).code).toBe("MISSING_CONFIG");
			expect((caught as PlatformError).message).toBe(
				"OPENAI_API_KEY is required when INFERENCE_PROVIDER=openai",
			);
		}
	});

	test("rejects control characters in key without echoing secret", () => {
		const badKey = "bad-secret\r\nX-Injected: 1";
		let caught: unknown;
		try {
			openaiModelConfig({ OPENAI_API_KEY: badKey });
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(PlatformError);
		expect((caught as PlatformError).code).toBe("VALIDATION_FAILED");
		expect(String(caught)).not.toContain("bad-secret");
	});

	test("rejects malformed model ids and invalid OPENAI_API_MODE without echoing raw env value", () => {
		for (const badModel of [
			"arbitrary-vendor/unapproved-model",
			"bad model name",
			"model\r\ninjected",
			"a".repeat(250),
		]) {
			let caught: unknown;
			try {
				openaiModelConfig({ OPENAI_API_KEY: KEY, OPENAI_MODEL_ID: badModel });
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(PlatformError);
			expect((caught as PlatformError).code).toBe("VALIDATION_FAILED");
			expect(String(caught)).not.toContain(badModel);
		}

		expect(() =>
			openaiModelConfig({ OPENAI_API_KEY: KEY, OPENAI_API_MODE: "ws" }),
		).toThrow(PlatformError);
	});

	test("rejects non-https, credential-bearing, query-bearing, and oversized URLs", () => {
		const cases = [
			"http://api.openai.com/v1",
			"not a url",
			"https://user:pass@api.openai.com/v1",
			"https://api.openai.com/v1?apiKey=secret",
			"https://api.openai.com/v1#frag",
			`https://api.openai.com/${"a".repeat(2100)}`,
		];
		for (const value of cases) {
			let caught: unknown;
			try {
				openaiModelConfig({ OPENAI_API_KEY: KEY, OPENAI_BASE_URL: value });
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(PlatformError);
			expect((caught as PlatformError).code).toBe("VALIDATION_FAILED");
			expect(String(caught)).not.toContain("secret");
			expect(String(caught)).not.toContain("user:pass");
		}
	});
});

describe("OpenAI runtime with injected transport", () => {
	test("runs real Agent.generate() tool loop, records usage with null cost when unpriced, and preserves tool policy", async () => {
		const requests: Array<{ url: string; auth: string | null; body: unknown }> =
			[];
		let callCount = 0;
		const fetchImpl = (async (
			input: string | URL | Request,
			init?: RequestInit,
		) => {
			callCount += 1;
			const headers = new Headers(init?.headers);
			requests.push({
				url: String(input),
				auth: headers.get("authorization"),
				body:
					typeof init?.body === "string" ? JSON.parse(init.body) : init?.body,
			});
			if (callCount === 1) {
				return Response.json({
					id: "chatcmpl-1",
					model: "gpt-4.1-mini",
					choices: [
						{
							finish_reason: "tool_calls",
							message: {
								role: "assistant",
								content: null,
								tool_calls: [
									{
										id: "call_1",
										type: "function",
										function: {
											name: "repo__read_file",
											arguments: JSON.stringify({ path: "README.md" }),
										},
									},
									{
										id: "call_2",
										type: "function",
										function: {
											name: "git__push_branch",
											arguments: "{}",
										},
									},
								],
							},
						},
					],
					usage: {
						prompt_tokens: 40,
						completion_tokens: 12,
						total_tokens: 52,
					},
				});
			}
			return Response.json({
				id: "chatcmpl-2",
				model: "gpt-4.1-mini",
				choices: [
					{
						finish_reason: "stop",
						message: {
							role: "assistant",
							content: "README inspected safely.",
						},
					},
				],
				usage: {
					prompt_tokens: 60,
					completion_tokens: 8,
					total_tokens: 68,
				},
			});
		}) as unknown as typeof fetch;

		const model = openaiModelConfig({ OPENAI_API_KEY: KEY });
		const decisions: Array<{
			tool: string;
			outcome: string;
			reason: string | null;
		}> = [];
		const wired = wireSandboxTools(BACKEND, {
			onDecision(record) {
				decisions.push({
					tool: record.tool,
					outcome: record.outcome,
					reason: record.reason,
				});
			},
		}).forTask({
			organizationId: CONTEXT.organizationId,
			taskId: CONTEXT.taskId,
			scopes: [],
			fileOwnership: CONTEXT.fileOwnership,
		});

		const agent = defineCodingAgent(model, {
			id: "coding-agent",
			name: "Coding Agent",
			instructions: "Inspect files safely.",
			tools: wired,
			maxSteps: 3,
			fetchImpl,
		});

		const usages: AgentUsage[] = [];
		const runtime = createMastraAgentRuntime(agent, {
			id: "coding-agent",
			name: "Coding Agent",
			capabilities: resolveModelDescriptor(OPENAI_PROVIDER_ID).capabilities,
			model: { providerId: model.providerId, modelId: model.modelId },
			caps: {
				maxOutputTokensPerTurn: 128,
				maxTaskTokens: 500,
				maxSteps: 3,
			},
			onUsage(usage) {
				usages.push(usage);
			},
		});

		const text = await runtime.runTurn({
			prompt: "Inspect README.md",
			context: CONTEXT,
			signal: new AbortController().signal,
		});

		expect(text).toBe("README inspected safely.");
		expect(requests).toHaveLength(2);
		expect(requests[0]?.url).toBe("https://api.openai.com/v1/chat/completions");
		expect(requests[0]?.auth).toBe(`Bearer ${KEY}`);
		const firstBody = requests[0]?.body as {
			tools?: Array<{ function?: { name?: string } }>;
		};
		expect(
			firstBody.tools?.some(
				(tool) => tool.function?.name === "repo__read_file",
			),
		).toBe(true);
		expect(decisions).toEqual([
			{ tool: "repo.read_file", outcome: "executed", reason: null },
			{
				tool: "git.push_branch",
				outcome: "denied",
				reason: "APPROVAL_REQUIRED",
			},
		]);
		expect(usages).toHaveLength(1);
		expect(usages[0]).toMatchObject({
			providerId: "openai",
			modelId: "gpt-4.1-mini",
			costUsd: null,
		});
		expect(runtime.totalTokensUsed).toBeGreaterThan(0);
	});

	test("routes gpt-6-luna through /v1/responses with sanitized wire tool names and canonical audit", async () => {
		const requests: Array<{ url: string; body: unknown }> = [];
		let callCount = 0;
		const fetchImpl = (async (
			input: string | URL | Request,
			init?: RequestInit,
		) => {
			callCount += 1;
			requests.push({
				url: String(input),
				body:
					typeof init?.body === "string" ? JSON.parse(init.body) : init?.body,
			});
			if (callCount === 1) {
				return Response.json({
					id: "resp_1",
					model: "gpt-6-luna",
					status: "completed",
					output: [
						{
							type: "function_call",
							call_id: "fc_1",
							name: "repo__read_file",
							arguments: JSON.stringify({ path: "README.md" }),
						},
						{
							type: "function_call",
							call_id: "fc_2",
							name: "git__push_branch",
							arguments: "{}",
						},
					],
					usage: {
						input_tokens: 49,
						output_tokens: 21,
						total_tokens: 70,
					},
				});
			}
			return Response.json({
				id: "resp_2",
				model: "gpt-6-luna",
				status: "completed",
				output: [
					{
						type: "message",
						content: [
							{ type: "output_text", text: "Luna inspected README safely." },
						],
					},
				],
				usage: {
					input_tokens: 80,
					output_tokens: 12,
					total_tokens: 92,
				},
			});
		}) as unknown as typeof fetch;

		const model = openaiModelConfig({
			OPENAI_API_KEY: KEY,
			OPENAI_MODEL_ID: "gpt-6-luna",
		});
		expect(model.api).toBe("responses");

		const decisions: Array<{
			tool: string;
			outcome: string;
			reason: string | null;
		}> = [];
		const wired = wireSandboxTools(BACKEND, {
			onDecision(record) {
				decisions.push({
					tool: record.tool,
					outcome: record.outcome,
					reason: record.reason,
				});
			},
		}).forTask({
			organizationId: CONTEXT.organizationId,
			taskId: CONTEXT.taskId,
			scopes: [],
			fileOwnership: CONTEXT.fileOwnership,
		});
		const mapped = mapToolsToWireNames(wired);

		const agent = defineCodingAgent(model, {
			id: "coding-agent",
			name: "Coding Agent",
			instructions: "Inspect files safely.",
			tools: mapped.tools,
			sanitizeToolNames: false,
			maxSteps: 3,
			fetchImpl,
		});

		const usages: AgentUsage[] = [];
		const runtime = createMastraAgentRuntime(agent, {
			id: "coding-agent",
			name: "Coding Agent",
			capabilities: resolveModelDescriptor(OPENAI_PROVIDER_ID).capabilities,
			model: { providerId: model.providerId, modelId: model.modelId },
			toolNameMap: mapped.wireToCanonical,
			caps: {
				maxOutputTokensPerTurn: 128,
				maxTaskTokens: 500,
				maxSteps: 3,
			},
			onUsage(usage) {
				usages.push(usage);
			},
		});

		const text = await runtime.runTurn({
			prompt: "Inspect README.md",
			context: CONTEXT,
			signal: new AbortController().signal,
		});

		expect(text).toBe("Luna inspected README safely.");
		expect(requests).toHaveLength(2);
		expect(requests[0]?.url).toBe("https://api.openai.com/v1/responses");
		const firstBody = requests[0]?.body as {
			model?: string;
			max_output_tokens?: number;
			tools?: Array<{ type?: string; name?: string }>;
		};
		expect(firstBody.model).toBe("gpt-6-luna");
		expect(firstBody.max_output_tokens).toBe(128);
		expect(
			firstBody.tools?.every((t) => /^[a-zA-Z0-9_-]+$/.test(t.name ?? "")),
		).toBe(true);
		expect(firstBody.tools?.some((t) => t.name === "repo__read_file")).toBe(
			true,
		);
		const secondBody = requests[1]?.body as {
			input?: Array<{ type?: string; call_id?: string }>;
		};
		expect(
			secondBody.input?.some(
				(item) =>
					item.type === "function_call_output" && item.call_id === "fc_1",
			),
		).toBe(true);
		expect(decisions).toEqual([
			{ tool: "repo.read_file", outcome: "executed", reason: null },
			{
				tool: "git.push_branch",
				outcome: "denied",
				reason: "APPROVAL_REQUIRED",
			},
		]);
		expect(runtime.turns[0]?.toolCalls).toEqual([
			"repo.read_file",
			"git.push_branch",
		]);
		expect(usages[0]).toMatchObject({
			providerId: "openai",
			modelId: "gpt-6-luna",
			costUsd: null,
		});
		expect(runtime.totalTokensUsed).toBe(162);
	});

	test("computes cost only when a trusted price table supplies an entry", async () => {
		const fetchImpl = (async () =>
			Response.json({
				id: "chatcmpl-priced",
				model: "gpt-4.1-mini",
				choices: [
					{
						finish_reason: "stop",
						message: { role: "assistant", content: "ok" },
					},
				],
				usage: {
					prompt_tokens: 1000,
					completion_tokens: 500,
					total_tokens: 1500,
				},
			})) as unknown as typeof fetch;

		const model = openaiModelConfig({ OPENAI_API_KEY: KEY });
		const agent = defineCodingAgent(model, {
			id: "coding-agent",
			name: "Coding Agent",
			instructions: "Respond.",
			fetchImpl,
		});
		const usages: AgentUsage[] = [];
		const runtime = createMastraAgentRuntime(agent, {
			id: "coding-agent",
			name: "Coding Agent",
			model: { providerId: model.providerId, modelId: model.modelId },
			priceTable: {
				"gpt-4.1-mini": {
					promptUsdPerMillion: 0.4,
					completionUsdPerMillion: 1.6,
				},
			},
			onUsage(usage) {
				usages.push(usage);
			},
		});
		await runtime.runTurn({
			prompt: "hi",
			context: CONTEXT,
			signal: new AbortController().signal,
		});
		expect(usages[0]?.costUsd).toBeCloseTo(0.0012, 10);
	});

	test("normalizes 401 auth and 429 rate-limit HTTP errors without leaking keys", async () => {
		const authFailFetch = (async () =>
			Response.json(
				{ error: { message: `bad key ${KEY}`, type: "invalid_request_error" } },
				{ status: 401 },
			)) as unknown as typeof fetch;
		const model = openaiModelConfig({ OPENAI_API_KEY: KEY });
		const authRuntime = createMastraAgentRuntime(
			defineCodingAgent(model, {
				id: "coding-agent",
				name: "Coding Agent",
				instructions: "Respond.",
				fetchImpl: authFailFetch,
			}),
			{
				id: "coding-agent",
				name: "Coding Agent",
				model: { providerId: model.providerId, modelId: model.modelId },
				caps: {
					maxOutputTokensPerTurn: 64,
					maxTaskTokens: 256,
					maxSteps: 1,
					providerRetryAttempts: 2,
				},
			},
		);

		let authError: unknown;
		try {
			await authRuntime.runTurn({
				prompt: "hi",
				context: CONTEXT,
				signal: new AbortController().signal,
			});
		} catch (error) {
			authError = error;
		}
		expect(authError).toBeInstanceOf(PlatformError);
		expect((authError as PlatformError).code).toBe("AGENT_EXECUTION_FAILED");
		expect((authError as PlatformError).retryable).toBe(false);
		expect((authError as PlatformError).message).not.toContain(KEY);

		let attempts = 0;
		const rateLimitedThenOk = (async () => {
			attempts += 1;
			if (attempts === 1) {
				return Response.json(
					{
						error: {
							message: "rate limit exceeded",
							code: "rate_limit_exceeded",
						},
					},
					{ status: 429 },
				);
			}
			return Response.json({
				id: "chatcmpl-retry",
				model: "gpt-4.1-mini",
				choices: [
					{
						finish_reason: "stop",
						message: { role: "assistant", content: "recovered" },
					},
				],
				usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
			});
		}) as unknown as typeof fetch;

		const retryRuntime = createMastraAgentRuntime(
			defineCodingAgent(model, {
				id: "coding-agent",
				name: "Coding Agent",
				instructions: "Respond.",
				fetchImpl: rateLimitedThenOk,
			}),
			{
				id: "coding-agent",
				name: "Coding Agent",
				model: { providerId: model.providerId, modelId: model.modelId },
				caps: {
					maxOutputTokensPerTurn: 64,
					maxTaskTokens: 256,
					maxSteps: 1,
					providerRetryAttempts: 1,
				},
			},
		);

		const text = await retryRuntime.runTurn({
			prompt: "hi",
			context: CONTEXT,
			signal: new AbortController().signal,
		});
		expect(text).toBe("recovered");
		expect(attempts).toBe(2);
	});

	test("honors AbortSignal cancellation without hitting transport", async () => {
		let calls = 0;
		const fetchImpl = (async () => {
			calls += 1;
			return Response.json({});
		}) as unknown as typeof fetch;
		const model = openaiModelConfig({ OPENAI_API_KEY: KEY });
		const runtime = createMastraAgentRuntime(
			defineCodingAgent(model, {
				id: "coding-agent",
				name: "Coding Agent",
				instructions: "Respond.",
				fetchImpl,
			}),
			{
				id: "coding-agent",
				name: "Coding Agent",
				model: { providerId: model.providerId, modelId: model.modelId },
			},
		);

		const controller = new AbortController();
		controller.abort(new PlatformError("LEASE_LOST", "lease expired"));
		await expect(
			runtime.runTurn({
				prompt: "hi",
				context: CONTEXT,
				signal: controller.signal,
			}),
		).rejects.toMatchObject({ code: "LEASE_LOST" });
		expect(calls).toBe(0);
	});
});

describe("wire tool name mapping", () => {
	test("maps dotted names to ^[a-zA-Z0-9_-]+$ with deterministic collision suffixing", () => {
		const maps = createWireToolNameMaps([
			"repo.read",
			"repo:read",
			"repo__read",
		]);
		expect(maps.canonicalToWire.get("repo.read")).toBe("repo__read");
		expect(maps.canonicalToWire.get("repo:read")).toBe("repo__read_2");
		expect(maps.canonicalToWire.get("repo__read")).toBe("repo__read_3");
		expect(maps.wireToCanonical.get("repo__read")).toBe("repo.read");
		expect(maps.wireToCanonical.get("repo__read_2")).toBe("repo:read");
		expect(maps.wireToCanonical.get("repo__read_3")).toBe("repo__read");
		expect(maps.wireToCanonical.get("repo.read")).toBe("repo.read");
	});
});
