import { describe, expect, test } from "bun:test";
import {
	type AgentTurnRecord,
	type AgentUsage,
	CONNECTOR_TOOL_RISKS,
	type CodexAppServerSpawnFn,
	type CodexStdioTransport,
	type SandboxToolBackend,
	type TaskContext,
	type ToolDecisionRecord,
	type WiredToolOutput,
} from "@isolate/mastra";
import { PlatformError } from "@isolate/shared";
import {
	createBasetenRuntimeFactory,
	createCodexRuntimeFactory,
	createCustomAgentRuntimeFactory,
	createMetaRuntimeFactory,
	createOpenAIAgentRuntimeFactory,
	createTaskTools,
} from "./runtime-factory";

const backend: SandboxToolBackend = {
	async readFile() {
		return { content: "", truncated: false };
	},
	async listFiles() {
		return [];
	},
	async search() {
		return [];
	},
	async exec() {
		return {
			exitCode: 0,
			stdout: "",
			stderr: "",
			durationMs: 0,
			truncated: false,
		};
	},
	async git() {
		return {
			exitCode: 0,
			stdout: "",
			stderr: "",
			durationMs: 0,
			truncated: false,
		};
	},
};

const caps = {
	maxOutputTokensPerTurn: 16,
	maxTaskTokens: 512,
	maxSteps: 2,
};

describe("createBasetenRuntimeFactory", () => {
	test("fails closed without the key", () => {
		expect(() => createBasetenRuntimeFactory({})).toThrow(/BASETEN_API_KEY/);
	});

	test("builds a runtime with and without a sandbox binding", () => {
		const factory = createBasetenRuntimeFactory({
			BASETEN_API_KEY: "test-key",
			BASETEN_MODEL_ID: "meta-models/muse-spark-open-1026",
		});
		const plain = factory({ caps });
		expect(plain.id).toBe("coding-agent");
		expect(plain.name).toBe("Coding Agent");
		expect(plain.capabilities).toMatchObject({
			streaming: false,
			toolCalls: true,
			approvals: true,
			session: false,
		});

		const bound = factory({
			caps,
			sandboxBackend: backend,
			toolContext: {
				organizationId: "11111111-1111-4111-8111-111111111111",
				taskId: "22222222-2222-4222-8222-222222222222",
			},
		});
		expect(bound.id).toBe("coding-agent");
	});

	test("builds a Meta runtime pinned to the contributor model", () => {
		const factory = createMetaRuntimeFactory({ META_API_KEY: "test-meta-key" });
		const runtime = factory({ caps });
		expect(runtime.id).toBe("coding-agent");
		expect(runtime.name).toBe("Coding Agent");
		expect(runtime.capabilities.toolCalls).toBe(true);
		expect(runtime.capabilities.streaming).toBe(false);
	});

	test("Meta factory fails closed without its key or with another model", () => {
		expect(() => createMetaRuntimeFactory({})).toThrow(/META_API_KEY/);
		expect(() =>
			createMetaRuntimeFactory({
				META_API_KEY: "test-meta-key",
				META_MODEL_ID: "muse-spark-1.3",
			}),
		).toThrow(/META_MODEL_ID/);
	});
});

const SAMPLE_CONTEXT: TaskContext = {
	taskId: "22222222-2222-4222-8222-222222222222",
	organizationId: "11111111-1111-4111-8111-111111111111",
	goal: "Inspect file",
	repoUrl: "https://example.invalid/repo.git",
	baseBranch: "main",
	isolatedBranch: "task/test",
	fileOwnership: ["src/a.ts"],
	acceptanceCriteria: ["done"],
	limits: {
		max_agent_turns: 2,
		max_repair_attempts: 0,
		max_duration_ms: 30_000,
	},
};

describe("createOpenAIAgentRuntimeFactory", () => {
	test("fails closed without key or with malformed model id", () => {
		expect(() => createOpenAIAgentRuntimeFactory({})).toThrow(/OPENAI_API_KEY/);
		expect(() =>
			createOpenAIAgentRuntimeFactory({
				OPENAI_API_KEY: "test-openai-key",
				OPENAI_MODEL_ID: "unsupported/model",
			}),
		).toThrow(/OPENAI_MODEL_ID/);
	});

	test("runs with injected transport, preserves tool gating and leaves unpriced cost null", async () => {
		let callCount = 0;
		const fetchImpl = (async () => {
			callCount += 1;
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
										id: "call_read",
										type: "function",
										function: {
											name: "repo__read_file",
											arguments: JSON.stringify({ path: "src/a.ts" }),
										},
									},
									{
										id: "call_push",
										type: "function",
										function: { name: "git__push_branch", arguments: "{}" },
									},
								],
							},
						},
					],
					usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
				});
			}
			return Response.json({
				id: "chatcmpl-2",
				model: "gpt-4.1-mini",
				choices: [
					{
						finish_reason: "stop",
						message: { role: "assistant", content: "inspected" },
					},
				],
				usage: { prompt_tokens: 35, completion_tokens: 5, total_tokens: 40 },
			});
		}) as unknown as typeof fetch;

		const factory = createOpenAIAgentRuntimeFactory(
			{ OPENAI_API_KEY: "test-openai-key" },
			{ fetchImpl },
		);
		const decisions: ToolDecisionRecord[] = [];
		const records: AgentTurnRecord[] = [];
		const usages: AgentUsage[] = [];
		const runtime = factory({
			caps: { maxOutputTokensPerTurn: 64, maxTaskTokens: 512, maxSteps: 3 },
			sandboxBackend: backend,
			toolContext: {
				organizationId: SAMPLE_CONTEXT.organizationId,
				taskId: SAMPLE_CONTEXT.taskId,
				fileOwnership: SAMPLE_CONTEXT.fileOwnership,
			},
			onToolDecision(record) {
				decisions.push(record);
			},
			async onRecord(record) {
				records.push(record);
			},
			onUsage(usage) {
				usages.push(usage);
			},
		});

		const text = await runtime.runTurn({
			prompt: "Inspect src/a.ts",
			context: SAMPLE_CONTEXT,
			signal: new AbortController().signal,
		});
		expect(text).toBe("inspected");
		expect(decisions.map((d) => [d.tool, d.outcome, d.reason])).toEqual([
			["repo.read_file", "executed", null],
			["git.push_branch", "denied", "APPROVAL_REQUIRED"],
		]);
		expect(records[0]?.toolCalls).toEqual([
			"repo.read_file",
			"git.push_branch",
		]);
		expect(usages).toHaveLength(1);
		expect(usages[0]?.providerId).toBe("openai");
		expect(usages[0]?.costUsd).toBeNull();
	});

	test("routes flexible model gpt-6-luna to /responses with sanitized wire tools", async () => {
		const urls: string[] = [];
		let callCount = 0;
		const fetchImpl = (async (input: string | URL | Request) => {
			urls.push(String(input));
			callCount += 1;
			if (callCount === 1) {
				return Response.json({
					id: "resp-worker-1",
					model: "gpt-6-luna",
					status: "completed",
					output: [
						{
							type: "function_call",
							call_id: "fc_read",
							name: "repo__read_file",
							arguments: JSON.stringify({ path: "src/a.ts" }),
						},
					],
					usage: { input_tokens: 40, output_tokens: 15, total_tokens: 55 },
				});
			}
			return Response.json({
				id: "resp-worker-2",
				model: "gpt-6-luna",
				status: "completed",
				output: [
					{
						type: "message",
						content: [{ type: "output_text", text: "luna inspected" }],
					},
				],
				usage: { input_tokens: 70, output_tokens: 8, total_tokens: 78 },
			});
		}) as unknown as typeof fetch;

		const factory = createOpenAIAgentRuntimeFactory(
			{ OPENAI_API_KEY: "test-openai-key", OPENAI_MODEL_ID: "gpt-6-luna" },
			{ fetchImpl },
		);
		const decisions: ToolDecisionRecord[] = [];
		const records: AgentTurnRecord[] = [];
		const runtime = factory({
			caps: { maxOutputTokensPerTurn: 64, maxTaskTokens: 512, maxSteps: 3 },
			sandboxBackend: backend,
			toolContext: {
				organizationId: SAMPLE_CONTEXT.organizationId,
				taskId: SAMPLE_CONTEXT.taskId,
				fileOwnership: SAMPLE_CONTEXT.fileOwnership,
			},
			onToolDecision(record) {
				decisions.push(record);
			},
			async onRecord(record) {
				records.push(record);
			},
		});

		const text = await runtime.runTurn({
			prompt: "Inspect src/a.ts",
			context: SAMPLE_CONTEXT,
			signal: new AbortController().signal,
		});
		expect(text).toBe("luna inspected");
		expect(urls).toEqual([
			"https://api.openai.com/v1/responses",
			"https://api.openai.com/v1/responses",
		]);
		expect(decisions.map((d) => [d.tool, d.outcome])).toEqual([
			["repo.read_file", "executed"],
		]);
		expect(records[0]?.toolCalls).toEqual(["repo.read_file"]);
	});

	test("normalizes provider error responses through PlatformError", async () => {
		const fetchImpl = (async () =>
			Response.json(
				{ error: { message: "rate limited", code: "rate_limit_exceeded" } },
				{ status: 429 },
			)) as unknown as typeof fetch;
		const factory = createOpenAIAgentRuntimeFactory(
			{ OPENAI_API_KEY: "test-openai-key" },
			{ fetchImpl },
		);
		const runtime = factory({ caps });
		await expect(
			runtime.runTurn({
				prompt: "go",
				context: SAMPLE_CONTEXT,
				signal: new AbortController().signal,
			}),
		).rejects.toMatchObject({ code: "RATE_LIMITED", retryable: true });
	});
});

describe("createCustomAgentRuntimeFactory", () => {
	test("validates adapter eagerly and wires task tools + budgets", async () => {
		expect(() =>
			createCustomAgentRuntimeFactory({
				id: "INVALID",
				name: "Bad",
				async runTurn() {
					return { text: "ok" };
				},
			}),
		).toThrow(PlatformError);

		const decisions: ToolDecisionRecord[] = [];
		const usages: AgentUsage[] = [];
		const factory = createCustomAgentRuntimeFactory({
			id: "operator-byo",
			name: "Operator BYO",
			providerId: "custom",
			modelId: "operator-v1",
			async runTurn({ tools }) {
				await tools["repo.read_file"]?.execute?.(
					{ path: "src/a.ts" },
					{} as never,
				);
				await tools["git.push_branch"]?.execute?.({}, {} as never);
				return {
					text: "custom ok",
					usage: { promptTokens: 12, completionTokens: 8 },
					toolCalls: ["repo.read_file", "git.push_branch"],
				};
			},
		});

		const runtime = factory({
			caps,
			sandboxBackend: backend,
			toolContext: {
				organizationId: SAMPLE_CONTEXT.organizationId,
				taskId: SAMPLE_CONTEXT.taskId,
				fileOwnership: SAMPLE_CONTEXT.fileOwnership,
			},
			onToolDecision(record) {
				decisions.push(record);
			},
			onUsage(usage) {
				usages.push(usage);
			},
		});

		const text = await runtime.runTurn({
			prompt: "run custom",
			context: SAMPLE_CONTEXT,
			signal: new AbortController().signal,
		});
		expect(text).toBe("custom ok");
		expect(decisions.map((d) => [d.tool, d.outcome, d.reason])).toEqual([
			["repo.read_file", "executed", null],
			["git.push_branch", "denied", "APPROVAL_REQUIRED"],
		]);
		expect(usages).toEqual([
			{
				providerId: "custom",
				modelId: "operator-v1",
				promptTokens: 12,
				completionTokens: 8,
				totalTokens: 20,
				costUsd: null,
			},
		]);
	});
});

describe("createTaskTools", () => {
	test("threads the tool audit hook to wired sandbox tools (allowed and denied)", async () => {
		const decisions: ToolDecisionRecord[] = [];
		const tools = createTaskTools({
			backend,
			toolContext: {
				organizationId: "11111111-1111-4111-8111-111111111111",
				taskId: "22222222-2222-4222-8222-222222222222",
			},
			onToolDecision: (record) => {
				decisions.push(record);
			},
		});
		const read = tools["repo.read_file"].execute;
		const push = tools["git.push_branch"].execute;
		if (read === undefined || push === undefined) {
			throw new Error("wired tools are missing execute");
		}
		await read({ path: "src/a.ts" }, {} as never);
		await push({}, {} as never);

		expect(decisions).toMatchObject([
			{ tool: "repo.read_file", outcome: "executed", reason: null },
			{
				tool: "git.push_branch",
				outcome: "denied",
				reason: "APPROVAL_REQUIRED",
			},
		]);
		for (const decision of decisions) {
			expect(decision.argumentsSha256).toMatch(/^[0-9a-f]{64}$/);
			expect(decision.durationMs).toBeGreaterThanOrEqual(0);
		}
	});

	test("merges the connector surface over the sandbox tools", async () => {
		const decisions: ToolDecisionRecord[] = [];
		const tools = createTaskTools({
			backend,
			toolContext: {
				organizationId: "11111111-1111-4111-8111-111111111111",
				taskId: "22222222-2222-4222-8222-222222222222",
				incidentSource: "sentry",
			},
			onToolDecision: (record) => {
				decisions.push(record);
			},
			connectorTools: {
				implementations: {
					"sentry.list_issues": async () => ({
						ok: true,
						data: { issues: [] },
					}),
				},
				riskFor: CONNECTOR_TOOL_RISKS,
			},
		});

		// Only the reporting connector's tools reach the model.
		expect(tools["datadog.search_logs"]).toBeUndefined();
		const connector = tools["sentry.list_issues"].execute;
		const read = tools["repo.read_file"].execute;
		if (connector === undefined || read === undefined) {
			throw new Error("wired tools are missing execute");
		}
		const connectorOutput = (await connector(
			{},
			{} as never,
		)) as WiredToolOutput;
		expect(connectorOutput).toEqual({
			state: "executed",
			audited: true,
			value: { ok: true, data: { issues: [] } },
		});
		// The sandbox surface is still wired on the same registry.
		const readOutput = (await read(
			{ path: "src/a.ts" },
			{} as never,
		)) as WiredToolOutput;
		expect(readOutput.state).toBe("executed");
		expect(decisions.map((decision) => decision.tool)).toEqual([
			"sentry.list_issues",
			"repo.read_file",
		]);
	});

	test("ordinary tasks receive no connector tools at all", () => {
		const tools = createTaskTools({
			backend,
			toolContext: {
				organizationId: "11111111-1111-4111-8111-111111111111",
				taskId: "22222222-2222-4222-8222-222222222222",
			},
			connectorTools: {
				implementations: {
					"sentry.list_issues": async () => ({ ok: true, data: {} }),
				},
				riskFor: CONNECTOR_TOOL_RISKS,
			},
		});
		expect(tools["sentry.list_issues"]).toBeUndefined();
		expect(tools["repo.read_file"]).toBeDefined();
	});
});

function createFakeCodexSpawner(
	onRpc: (
		msg: Record<string, unknown>,
		emit: (payload: Record<string, unknown>) => void,
	) => void,
): CodexAppServerSpawnFn {
	return () => {
		const queue: string[] = [];
		let notify: (() => void) | null = null;
		let closed = false;
		let resolveExit: ((code: number | null) => void) | null = null;
		const exited = new Promise<number | null>((resolve) => {
			resolveExit = resolve;
		});
		const emit = (payload: Record<string, unknown>): void => {
			if (closed) return;
			queue.push(`${JSON.stringify(payload)}\n`);
			notify?.();
			notify = null;
		};
		const finish = (): void => {
			if (closed) return;
			closed = true;
			notify?.();
			notify = null;
			resolveExit?.(0);
		};
		let buf = "";
		const transport: CodexStdioTransport = {
			stdin: {
				write(chunk) {
					buf += chunk;
					let idx = buf.indexOf("\n");
					while (idx !== -1) {
						const line = buf.slice(0, idx).replace(/\r$/, "");
						buf = buf.slice(idx + 1);
						if (line.length > 0) {
							onRpc(JSON.parse(line) as Record<string, unknown>, emit);
						}
						idx = buf.indexOf("\n");
					}
				},
				end: finish,
			},
			stdout: {
				async *[Symbol.asyncIterator]() {
					while (!closed || queue.length > 0) {
						if (queue.length > 0) {
							yield queue.shift() as string;
							continue;
						}
						await new Promise<void>((r) => {
							notify = r;
						});
					}
				},
			},
			kill: finish,
			exited,
		};
		return { transport, isolatedWorkingDir: "/tmp/codex-empty-cwd" };
	};
}

describe("createCodexRuntimeFactory", () => {
	test("fails closed without key or with malformed model id and accepts flexible models", () => {
		expect(() => createCodexRuntimeFactory({})).toThrow(
			/CODEX_API_KEY or OPENAI_API_KEY/,
		);
		expect(() =>
			createCodexRuntimeFactory({
				CODEX_API_KEY: "test-codex-key",
				CODEX_MODEL_ID: "invalid/codex-model",
			}),
		).toThrow(PlatformError);
		expect(
			typeof createCodexRuntimeFactory({
				CODEX_API_KEY: "test-codex-key",
				CODEX_MODEL_ID: "gpt-6-luna",
			}),
		).toBe("function");
	});

	test("runs with injected T3 Code app-server transport, preserves tool gating and records usage", async () => {
		const spawnAppServer = createFakeCodexSpawner((msg, emit) => {
			if (msg.method === "initialize") emit({ id: msg.id, result: {} });
			else if (msg.method === "account/login/start")
				emit({ id: msg.id, result: {} });
			else if (msg.method === "thread/start")
				emit({ id: msg.id, result: { thread: { id: "thr-1" } } });
			else if (msg.method === "turn/start") {
				emit({ id: msg.id, result: { turn: { id: "trn-1" } } });
				emit({
					id: 501,
					method: "item/tool/call",
					params: {
						threadId: "thr-1",
						turnId: "trn-1",
						callId: "c1",
						tool: "repo__read_file",
						arguments: { path: "src/a.ts" },
					},
				});
				emit({
					id: 502,
					method: "item/tool/call",
					params: {
						threadId: "thr-1",
						turnId: "trn-1",
						callId: "c2",
						tool: "git__push_branch",
						arguments: {},
					},
				});
			} else if (msg.id === 502) {
				emit({
					method: "thread/tokenUsage/updated",
					params: {
						threadId: "thr-1",
						turnId: "trn-1",
						tokenUsage: {
							total: {
								inputTokens: 25,
								cachedInputTokens: 0,
								cacheWriteInputTokens: 0,
								outputTokens: 7,
								reasoningOutputTokens: 0,
								totalTokens: 32,
							},
							last: {
								inputTokens: 25,
								cachedInputTokens: 0,
								cacheWriteInputTokens: 0,
								outputTokens: 7,
								reasoningOutputTokens: 0,
								totalTokens: 32,
							},
							modelContextWindow: null,
						},
					},
				});
				emit({
					method: "turn/completed",
					params: {
						threadId: "thr-1",
						turn: {
							id: "trn-1",
							status: "completed",
							items: [
								{
									type: "agentMessage",
									id: "m1",
									text: "codex inspected",
									delivery: null,
									questions: null,
								},
							],
							error: null,
						},
					},
				});
			}
		});

		const factory = createCodexRuntimeFactory(
			{ CODEX_API_KEY: "test-codex-key" },
			{ spawnAppServer },
		);
		const decisions: ToolDecisionRecord[] = [];
		const usages: AgentUsage[] = [];
		const runtime = factory({
			caps,
			sandboxBackend: backend,
			toolContext: {
				organizationId: SAMPLE_CONTEXT.organizationId,
				taskId: SAMPLE_CONTEXT.taskId,
				fileOwnership: SAMPLE_CONTEXT.fileOwnership,
			},
			onToolDecision(record) {
				decisions.push(record);
			},
			onUsage(usage) {
				usages.push(usage);
			},
		});

		const text = await runtime.runTurn({
			prompt: "Inspect src/a.ts",
			context: SAMPLE_CONTEXT,
			signal: new AbortController().signal,
		});
		expect(text).toBe("codex inspected");
		expect(decisions.map((d) => [d.tool, d.outcome, d.reason])).toEqual([
			["repo.read_file", "executed", null],
			["git.push_branch", "denied", "APPROVAL_REQUIRED"],
		]);
		expect(usages).toEqual([
			{
				providerId: "codex",
				modelId: "gpt-5.3-codex",
				promptTokens: 25,
				completionTokens: 7,
				totalTokens: 32,
				costUsd: null,
			},
		]);
	});
});
