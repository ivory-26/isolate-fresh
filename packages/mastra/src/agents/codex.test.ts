import { describe, expect, test } from "bun:test";
import { PlatformError } from "@isolate/shared";
import type { SandboxToolBackend } from "../tools/sandbox-backend";
import { wireSandboxTools } from "../tools/sandbox-tools";
import { BYO_AGENT_MAX_OUTPUT_CHARS, createByoAgentRuntime } from "./byo-agent";
import {
	CODEX_DEFAULT_BASE_URL,
	CODEX_DEFAULT_BINARY_PATH,
	CODEX_DEFAULT_MODEL_ID,
	CODEX_PROVIDER_ID,
	type CodexAppServerSpawnFn,
	codexModelConfig,
	createCodexByoAgentAdapter,
	isSupportedCodexModelId,
	resolveCodexModelId,
} from "./codex";
import {
	buildCodexConfigToml,
	buildCodexProcessEnvironment,
	type CodexStdioTransport,
	CodexTurnUsageAccumulator,
	spawnCodexAppServerProcess,
} from "./codex-protocol";
import { resolveModelDescriptor } from "./registry";
import type { AgentTurnRecord, AgentUsage } from "./types";

const SAMPLE_CONTEXT = {
	taskId: "11111111-1111-4111-8111-111111111111",
	organizationId: "22222222-2222-4222-8222-222222222222",
	goal: "Inspect README safely using Codex adapter",
	repoUrl: "https://example.invalid/repo.git",
	baseBranch: "main",
	isolatedBranch: "task/codex",
	fileOwnership: ["README.md"],
	acceptanceCriteria: ["Tests pass"],
	limits: {
		max_agent_turns: 2,
		max_repair_attempts: 0,
		max_duration_ms: 10_000,
	},
};

type JsonRpcMessage = Record<string, unknown>;

function createFakeCodexServer(
	handler: (
		message: JsonRpcMessage,
		emit: (payload: JsonRpcMessage) => void,
	) => Promise<void> | void,
): {
	readonly spawnAppServer: CodexAppServerSpawnFn;
	readonly received: JsonRpcMessage[];
	readonly getClosed: () => boolean;
} {
	const received: JsonRpcMessage[] = [];
	let closed = false;

	const spawnAppServer: CodexAppServerSpawnFn = () => {
		const queue: string[] = [];
		let notifyQueue: (() => void) | null = null;
		let resolveExit: ((code: number | null) => void) | null = null;
		const exited = new Promise<number | null>((resolve) => {
			resolveExit = resolve;
		});

		const pushLine = (payload: JsonRpcMessage): void => {
			if (closed) return;
			queue.push(`${JSON.stringify(payload)}\n`);
			notifyQueue?.();
			notifyQueue = null;
		};

		const close = (code = 0): void => {
			if (closed) return;
			closed = true;
			notifyQueue?.();
			notifyQueue = null;
			resolveExit?.(code);
		};

		let writeBuffer = "";
		const transport: CodexStdioTransport = {
			stdin: {
				write(chunk: string) {
					writeBuffer += chunk;
					let newline = writeBuffer.indexOf("\n");
					while (newline !== -1) {
						const line = writeBuffer.slice(0, newline).replace(/\r$/, "");
						writeBuffer = writeBuffer.slice(newline + 1);
						if (line.length > 0) {
							const parsed = JSON.parse(line) as JsonRpcMessage;
							received.push(parsed);
							void Promise.resolve(handler(parsed, pushLine));
						}
						newline = writeBuffer.indexOf("\n");
					}
				},
				end() {
					close(0);
				},
			},
			stdout: {
				async *[Symbol.asyncIterator]() {
					while (!closed || queue.length > 0) {
						if (queue.length > 0) {
							yield queue.shift() as string;
							continue;
						}
						await new Promise<void>((resolve) => {
							notifyQueue = resolve;
						});
					}
				},
			},
			kill() {
				close(0);
			},
			exited,
		};

		return {
			transport,
			isolatedWorkingDir: "/tmp/isolate-codex-empty-cwd",
		};
	};

	return {
		spawnAppServer,
		received,
		getClosed: () => closed,
	};
}

describe("codexModelConfig", () => {
	const TEST_KEY = "test-codex-credential-not-secret";

	test("defaults to official Codex model, HTTPS base URL, and CLI binary", () => {
		const config = codexModelConfig({ CODEX_API_KEY: `  ${TEST_KEY}  ` });
		expect(config).toEqual({
			providerId: CODEX_PROVIDER_ID,
			modelId: CODEX_DEFAULT_MODEL_ID,
			url: CODEX_DEFAULT_BASE_URL,
			apiKey: TEST_KEY,
			binaryPath: CODEX_DEFAULT_BINARY_PATH,
		});
	});

	test("accepts explicit OPENAI_API_KEY fallback when CODEX_API_KEY is unset and prefers CODEX_API_KEY", () => {
		expect(codexModelConfig({ OPENAI_API_KEY: TEST_KEY }).apiKey).toBe(
			TEST_KEY,
		);
		expect(
			codexModelConfig({
				CODEX_API_KEY: "codex-primary",
				OPENAI_API_KEY: "openai-secondary",
			}).apiKey,
		).toBe("codex-primary");
	});

	test("resolves flexible Codex model overrides and T3 Code aliases", () => {
		const config = codexModelConfig({
			CODEX_API_KEY: TEST_KEY,
			CODEX_MODEL_ID: "5.3-spark",
			CODEX_BASE_URL: "https://gateway.example.test/v1/",
			CODEX_BINARY_PATH: "/usr/local/bin/codex",
		});
		expect(config.modelId).toBe("gpt-5.3-codex-spark");
		expect(config.url).toBe("https://gateway.example.test/v1");
		expect(config.binaryPath).toBe("/usr/local/bin/codex");
		expect(resolveCodexModelId("5.3")).toBe("gpt-5.3-codex");
		expect(resolveCodexModelId("5.4")).toBe("gpt-5.4");
		expect(resolveCodexModelId("gpt-6-luna")).toBe("gpt-6-luna");
		expect(isSupportedCodexModelId("gpt-5.3-codex")).toBe(true);
		expect(isSupportedCodexModelId("gpt-6-luna")).toBe(true);
		expect(isSupportedCodexModelId("custom.model:v1")).toBe(true);
		expect(isSupportedCodexModelId("invalid/model")).toBe(false);
		expect(isSupportedCodexModelId("bad model")).toBe(false);

		const lunaConfig = codexModelConfig({
			CODEX_API_KEY: TEST_KEY,
			CODEX_MODEL_ID: "gpt-6-luna",
		});
		expect(lunaConfig.modelId).toBe("gpt-6-luna");
	});

	test("missing or blank key fails closed with MISSING_CONFIG", () => {
		for (const env of [{}, { CODEX_API_KEY: "   ", OPENAI_API_KEY: "" }]) {
			let caught: unknown;
			try {
				codexModelConfig(env);
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(PlatformError);
			expect((caught as PlatformError).code).toBe("MISSING_CONFIG");
			expect((caught as PlatformError).message).toBe(
				"CODEX_API_KEY or OPENAI_API_KEY is required when INFERENCE_PROVIDER=codex",
			);
		}
	});

	test("rejects control chars, malformed model ids, and invalid URLs without echoing secrets", () => {
		const badSecret = "bad-codex-secret\r\ninjected";
		expect(() => codexModelConfig({ CODEX_API_KEY: badSecret })).toThrow(
			PlatformError,
		);
		try {
			codexModelConfig({ CODEX_API_KEY: badSecret });
		} catch (error) {
			expect(String(error)).not.toContain("bad-codex-secret");
		}

		const badModel = "arbitrary/unapproved-model";
		try {
			codexModelConfig({ CODEX_API_KEY: TEST_KEY, CODEX_MODEL_ID: badModel });
			throw new Error("expected VALIDATION_FAILED");
		} catch (error) {
			expect(error).toBeInstanceOf(PlatformError);
			expect((error as PlatformError).code).toBe("VALIDATION_FAILED");
			expect(String(error)).not.toContain(badModel);
		}

		for (const badUrl of [
			"http://api.openai.com/v1",
			"https://user:pass@api.openai.com/v1",
			"https://api.openai.com/v1?token=secret",
			"https://api.openai.com/v1#frag",
			`https://api.openai.com/${"a".repeat(2100)}`,
		]) {
			try {
				codexModelConfig({ CODEX_API_KEY: TEST_KEY, CODEX_BASE_URL: badUrl });
				throw new Error("expected VALIDATION_FAILED");
			} catch (error) {
				expect(error).toBeInstanceOf(PlatformError);
				expect((error as PlatformError).code).toBe("VALIDATION_FAILED");
				expect(String(error)).not.toContain("secret");
				expect(String(error)).not.toContain("user:pass");
			}
		}

		expect(() =>
			codexModelConfig({
				CODEX_API_KEY: TEST_KEY,
				CODEX_BINARY_PATH: "codex\ninjected",
			}),
		).toThrow(PlatformError);
	});
});

describe("Codex process isolation helpers", () => {
	test("scrubs host provider/DB secrets and sets isolated CODEX_HOME", () => {
		const env = buildCodexProcessEnvironment(
			{
				PATH: "/usr/bin",
				OPENAI_API_KEY: "host-openai",
				CODEX_API_KEY: "host-codex",
				DATABASE_URL: "postgres://user:pass@host/db",
				BASETEN_API_KEY: "host-baseten",
				MODAL_TOKEN_ID: "host-modal-id",
				MODAL_TOKEN_SECRET: "host-modal-secret",
			},
			"/tmp/isolated-codex-home",
		);
		expect(env.CODEX_HOME).toBe("/tmp/isolated-codex-home");
		expect(env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE).toBe("isolate-platform");
		expect(env.PATH).toBe("/usr/bin");
		expect(env.OPENAI_API_KEY).toBeUndefined();
		expect(env.CODEX_API_KEY).toBeUndefined();
		expect(env.DATABASE_URL).toBeUndefined();
		expect(env.BASETEN_API_KEY).toBeUndefined();
		expect(env.MODAL_TOKEN_ID).toBeUndefined();
		expect(env.MODAL_TOKEN_SECRET).toBeUndefined();
	});

	test("disables external features and writes custom base URL only when overridden", () => {
		const defaultToml = buildCodexConfigToml(CODEX_DEFAULT_BASE_URL);
		expect(defaultToml).toContain("connectors = false");
		expect(defaultToml).toContain("hooks = false");
		expect(defaultToml).not.toContain("openai_base_url");

		const customToml = buildCodexConfigToml("https://gateway.example.test/v1");
		expect(customToml).toContain(
			'openai_base_url = "https://gateway.example.test/v1"',
		);
	});
});

describe("createCodexByoAgentAdapter with injected T3 Code app-server protocol", () => {
	const KEY = "test-codex-key-never-echoed";

	test("runs initialize -> apiKey login -> read-only thread -> dynamicTools -> turn/completed with delta usage", async () => {
		const approvalDecisions: unknown[] = [];
		const fake = createFakeCodexServer(async (msg, emit) => {
			if (msg.method === "initialize") {
				emit({ id: msg.id, result: { userAgent: "codex/0.174.0" } });
				return;
			}
			if (msg.method === "account/login/start") {
				emit({ id: msg.id, result: { type: "apiKey" } });
				return;
			}
			if (msg.method === "thread/start") {
				emit({ id: msg.id, result: { thread: { id: "thread-1" } } });
				return;
			}
			if (msg.method === "turn/start") {
				emit({ id: msg.id, result: { turn: { id: "turn-1" } } });
				emit({
					method: "turn/started",
					params: { threadId: "thread-1", turn: { id: "turn-1" } },
				});
				emit({
					id: 901,
					method: "item/commandExecution/requestApproval",
					params: { threadId: "thread-1", turnId: "turn-1", itemId: "cmd-1" },
				});
				emit({
					id: 902,
					method: "item/tool/call",
					params: {
						threadId: "thread-1",
						turnId: "turn-1",
						callId: "call-read",
						tool: "repo__read_file",
						arguments: { path: "README.md" },
					},
				});
				emit({
					id: 903,
					method: "item/tool/call",
					params: {
						threadId: "thread-1",
						turnId: "turn-1",
						callId: "call-push",
						tool: "git__push_branch",
						arguments: {},
					},
				});
				return;
			}
			if (msg.id === 901) {
				approvalDecisions.push(msg.result);
				return;
			}
			if (msg.id === 903) {
				// Emit deltas and cumulative tokenUsage updates across two model steps.
				emit({
					method: "thread/tokenUsage/updated",
					params: {
						threadId: "thread-1",
						turnId: "turn-1",
						tokenUsage: {
							total: {
								inputTokens: 40,
								cachedInputTokens: 0,
								cacheWriteInputTokens: 0,
								outputTokens: 10,
								reasoningOutputTokens: 0,
								totalTokens: 50,
							},
							last: {
								inputTokens: 40,
								cachedInputTokens: 0,
								cacheWriteInputTokens: 0,
								outputTokens: 10,
								reasoningOutputTokens: 0,
								totalTokens: 50,
							},
							modelContextWindow: 128_000,
						},
					},
				});
				emit({
					method: "item/agentMessage/delta",
					params: {
						threadId: "thread-1",
						turnId: "turn-1",
						itemId: "msg-1",
						delta: "Read README ",
					},
				});
				emit({
					method: "item/agentMessage/delta",
					params: {
						threadId: "thread-1",
						turnId: "turn-1",
						itemId: "msg-1",
						delta: "cleanly.",
					},
				});
				emit({
					method: "thread/tokenUsage/updated",
					params: {
						threadId: "thread-1",
						turnId: "turn-1",
						tokenUsage: {
							total: {
								inputTokens: 60,
								cachedInputTokens: 0,
								cacheWriteInputTokens: 0,
								outputTokens: 18,
								reasoningOutputTokens: 2,
								totalTokens: 78,
							},
							last: {
								inputTokens: 20,
								cachedInputTokens: 0,
								cacheWriteInputTokens: 0,
								outputTokens: 8,
								reasoningOutputTokens: 2,
								totalTokens: 28,
							},
							modelContextWindow: 128_000,
						},
					},
				});
				emit({
					method: "turn/completed",
					params: {
						threadId: "thread-1",
						turn: {
							id: "turn-1",
							status: "completed",
							items: [
								{
									type: "agentMessage",
									id: "msg-1",
									text: "Read README cleanly.",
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

		const backend: SandboxToolBackend = {
			async readFile() {
				return { content: "# Isolate", truncated: false };
			},
			async listFiles() {
				return ["README.md"];
			},
			async search() {
				return [];
			},
			async exec() {
				throw new Error("unexpected host exec");
			},
			async git() {
				throw new Error("unexpected host git");
			},
		};
		const tools = wireSandboxTools(backend).forTask({
			organizationId: SAMPLE_CONTEXT.organizationId,
			taskId: SAMPLE_CONTEXT.taskId,
			scopes: [],
			fileOwnership: SAMPLE_CONTEXT.fileOwnership,
		});

		const usages: AgentUsage[] = [];
		const records: AgentTurnRecord[] = [];
		const adapter = createCodexByoAgentAdapter(
			codexModelConfig({ CODEX_API_KEY: KEY }),
			{ spawnAppServer: fake.spawnAppServer },
		);
		const runtime = createByoAgentRuntime(adapter, {
			tools,
			caps: { maxOutputTokensPerTurn: 128, maxTaskTokens: 512, maxSteps: 3 },
			onUsage(usage) {
				usages.push(usage);
			},
			async onRecord(record) {
				records.push(record);
			},
		});

		const reply = await runtime.runTurn({
			prompt: "Read README.md and summarize.",
			context: SAMPLE_CONTEXT,
			signal: new AbortController().signal,
		});

		expect(reply).toBe("Read README cleanly.");
		expect(fake.getClosed()).toBe(true);

		const threadStart = fake.received.find((m) => m.method === "thread/start");
		expect(threadStart?.params).toMatchObject({
			model: CODEX_DEFAULT_MODEL_ID,
			sandbox: "read-only",
			approvalPolicy: "never",
			ephemeral: true,
			cwd: "/tmp/isolate-codex-empty-cwd",
		});
		const turnStart = fake.received.find((m) => m.method === "turn/start");
		expect(turnStart?.params).toMatchObject({
			threadId: "thread-1",
			approvalPolicy: "never",
			sandboxPolicy: { type: "readOnly", networkAccess: false },
		});

		const loginReq = fake.received.find(
			(m) => m.method === "account/login/start",
		);
		expect(loginReq?.params).toEqual({ type: "apiKey", apiKey: KEY });

		expect(approvalDecisions).toEqual([{ decision: "decline" }]);

		const readResp = fake.received.find((m) => m.id === 902)?.result as {
			success: boolean;
			contentItems: Array<{ text: string }>;
		};
		expect(readResp.success).toBe(true);
		expect(JSON.parse(readResp.contentItems[0]?.text ?? "{}")).toMatchObject({
			state: "executed",
			audited: true,
			value: { content: "# Isolate" },
		});

		const pushResp = fake.received.find((m) => m.id === 903)?.result as {
			success: boolean;
			contentItems: Array<{ text: string }>;
		};
		expect(pushResp.success).toBe(false);
		expect(JSON.parse(pushResp.contentItems[0]?.text ?? "{}")).toEqual({
			state: "denied",
			reason: "APPROVAL_REQUIRED",
		});

		expect(usages).toEqual([
			{
				providerId: CODEX_PROVIDER_ID,
				modelId: CODEX_DEFAULT_MODEL_ID,
				promptTokens: 60,
				completionTokens: 18,
				totalTokens: 78,
				costUsd: null,
			},
		]);
		expect(records[0]).toMatchObject({
			turn: 1,
			status: "finished",
			toolCalls: ["repo.read_file", "git.push_branch"],
		});
	});

	test("validates descriptor alignment in MODEL_CATALOG", () => {
		const descriptor = resolveModelDescriptor(CODEX_PROVIDER_ID);
		expect(descriptor.modelId).toBe(CODEX_DEFAULT_MODEL_ID);
		expect(descriptor.supportsReasoning).toBe(true);
	});

	test("classifies Codex TurnError variants safely and rejects oversized output", async () => {
		for (const scenario of [
			{
				codexErrorInfo: "rateLimitExceeded",
				code: "RATE_LIMITED",
				retryable: true,
			},
			{
				codexErrorInfo: "unauthorized",
				code: "AGENT_EXECUTION_FAILED",
				retryable: false,
			},
			{
				codexErrorInfo: "contextWindowExceeded",
				code: "BUDGET_EXCEEDED",
				retryable: false,
			},
			{
				codexErrorInfo: "sessionBudgetExceeded",
				code: "BUDGET_EXCEEDED",
				retryable: false,
			},
			{
				codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 503 } },
				code: "INTEGRATION_UNAVAILABLE",
				retryable: true,
			},
		] as const) {
			const fake = createFakeCodexServer((msg, emit) => {
				if (msg.method === "initialize") {
					emit({ id: msg.id, result: {} });
				} else if (msg.method === "account/login/start") {
					emit({ id: msg.id, result: {} });
				} else if (msg.method === "thread/start") {
					emit({ id: msg.id, result: { thread: { id: "thread-err" } } });
				} else if (msg.method === "turn/start") {
					emit({ id: msg.id, result: { turn: { id: "turn-err" } } });
					emit({
						method: "turn/completed",
						params: {
							threadId: "thread-err",
							turn: {
								id: "turn-err",
								status: "failed",
								items: [],
								error: {
									message: `raw message containing ${KEY}`,
									codexErrorInfo: scenario.codexErrorInfo,
									additionalDetails: null,
								},
							},
						},
					});
				}
			});

			const runtime = createByoAgentRuntime(
				createCodexByoAgentAdapter(codexModelConfig({ CODEX_API_KEY: KEY }), {
					spawnAppServer: fake.spawnAppServer,
				}),
			);

			let caught: unknown;
			try {
				await runtime.runTurn({
					prompt: "hello",
					context: SAMPLE_CONTEXT,
					signal: new AbortController().signal,
				});
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(PlatformError);
			expect((caught as PlatformError).code).toBe(scenario.code);
			expect((caught as PlatformError).retryable).toBe(scenario.retryable);
			expect((caught as PlatformError).message).not.toContain(KEY);
			expect(fake.getClosed()).toBe(true);
		}

		// Oversized output triggers BYO_AGENT_MAX_OUTPUT_CHARS enforcement.
		const bigFake = createFakeCodexServer((msg, emit) => {
			if (msg.method === "initialize") emit({ id: msg.id, result: {} });
			else if (msg.method === "account/login/start")
				emit({ id: msg.id, result: {} });
			else if (msg.method === "thread/start")
				emit({ id: msg.id, result: { thread: { id: "thread-big" } } });
			else if (msg.method === "turn/start") {
				emit({ id: msg.id, result: { turn: { id: "turn-big" } } });
				emit({
					method: "turn/completed",
					params: {
						threadId: "thread-big",
						turn: {
							id: "turn-big",
							status: "completed",
							items: [
								{
									type: "agentMessage",
									id: "msg-big",
									text: "x".repeat(BYO_AGENT_MAX_OUTPUT_CHARS + 5),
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
		const bigRuntime = createByoAgentRuntime(
			createCodexByoAgentAdapter(codexModelConfig({ CODEX_API_KEY: KEY }), {
				spawnAppServer: bigFake.spawnAppServer,
			}),
		);
		await expect(
			bigRuntime.runTurn({
				prompt: "huge",
				context: SAMPLE_CONTEXT,
				signal: new AbortController().signal,
			}),
		).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
	});

	test("sends turn/interrupt and closes app-server on AbortSignal", async () => {
		const controller = new AbortController();
		const fake = createFakeCodexServer((msg, emit) => {
			if (msg.method === "initialize") emit({ id: msg.id, result: {} });
			else if (msg.method === "account/login/start")
				emit({ id: msg.id, result: {} });
			else if (msg.method === "thread/start")
				emit({ id: msg.id, result: { thread: { id: "thread-abort" } } });
			else if (msg.method === "turn/start") {
				emit({ id: msg.id, result: { turn: { id: "turn-abort" } } });
				setTimeout(() => controller.abort(), 10);
			}
		});

		const runtime = createByoAgentRuntime(
			createCodexByoAgentAdapter(codexModelConfig({ CODEX_API_KEY: KEY }), {
				spawnAppServer: fake.spawnAppServer,
			}),
		);

		let caught: unknown;
		try {
			await runtime.runTurn({
				prompt: "wait",
				context: SAMPLE_CONTEXT,
				signal: controller.signal,
			});
		} catch (error) {
			caught = error;
		}
		expect((caught as Error).name).toBe("AbortError");
		// Wait briefly for adapter finally/close cleanup.
		await new Promise((resolve) => setTimeout(resolve, 25));
		expect(fake.getClosed()).toBe(true);
		expect(
			fake.received.some(
				(m) =>
					m.method === "turn/interrupt" &&
					(m.params as { turnId?: string })?.turnId === "turn-abort",
			),
		).toBe(true);
	});

	test("fails closed when Codex CLI binary is absent and denies host approvals + unallowlisted tools", async () => {
		expect(() =>
			spawnCodexAppServerProcess({
				binaryPath: "definitely-missing-codex-binary-isolate-test",
			}),
		).toThrow(PlatformError);

		const serverResponses = new Map<number, unknown>();
		const fake = createFakeCodexServer((msg, emit) => {
			if (msg.method === "initialize") emit({ id: msg.id, result: {} });
			else if (msg.method === "account/login/start")
				emit({ id: msg.id, result: {} });
			else if (msg.method === "thread/start")
				emit({ id: msg.id, result: { thread: { id: "thr-sec" } } });
			else if (msg.method === "turn/start") {
				emit({ id: msg.id, result: { turn: { id: "trn-sec" } } });
				emit({
					id: 701,
					method: "item/fileChange/requestApproval",
					params: {},
				});
				emit({ id: 702, method: "execCommandApproval", params: {} });
				emit({
					id: 703,
					method: "item/permissions/requestApproval",
					params: {},
				});
				emit({ id: 704, method: "item/tool/requestUserInput", params: {} });
				emit({ id: 705, method: "mcpServer/elicitation/request", params: {} });
				emit({
					id: 706,
					method: "item/tool/call",
					params: {
						threadId: "thr-sec",
						turnId: "trn-sec",
						callId: "c-unknown",
						tool: "unregistered.host_tool",
						arguments: {},
					},
				});
			} else if (typeof msg.id === "number" && msg.id >= 701 && msg.id <= 706) {
				serverResponses.set(msg.id, msg.result);
				if (msg.id === 706) {
					emit({
						method: "turn/completed",
						params: {
							threadId: "thr-sec",
							turn: {
								id: "trn-sec",
								status: "completed",
								items: [
									{
										type: "agentMessage",
										id: "m-sec",
										text: "denied cleanly",
										delivery: null,
										questions: null,
									},
								],
								error: null,
							},
						},
					});
				}
			}
		});

		const runtime = createByoAgentRuntime(
			createCodexByoAgentAdapter(codexModelConfig({ CODEX_API_KEY: KEY }), {
				spawnAppServer: fake.spawnAppServer,
			}),
		);
		const text = await runtime.runTurn({
			prompt: "test host boundary",
			context: SAMPLE_CONTEXT,
			signal: new AbortController().signal,
		});
		expect(text).toBe("denied cleanly");
		expect(serverResponses.get(701)).toEqual({ decision: "decline" });
		expect(serverResponses.get(702)).toEqual({
			decision: {
				denied: { rejection: "host execution disabled; use sandbox tools" },
			},
		});
		expect(serverResponses.get(703)).toEqual({
			permissions: {},
			scope: "turn",
		});
		expect(serverResponses.get(704)).toEqual({ answers: {} });
		expect(serverResponses.get(705)).toEqual({
			action: "decline",
			content: null,
			_meta: null,
		});
		const unknownTool = serverResponses.get(706) as {
			success: boolean;
			contentItems: Array<{ text: string }>;
		};
		expect(unknownTool.success).toBe(false);
		expect(JSON.parse(unknownTool.contentItems[0]?.text ?? "{}")).toEqual({
			state: "denied",
			reason: "POLICY_DENIED",
		});
	});

	test("CodexTurnUsageAccumulator handles baseline resets without dropping deltas", () => {
		const acc = new CodexTurnUsageAccumulator();
		expect(acc.finalize()).toBeNull();
		// Prior turn leaves a baseline of 100 prompt / 20 completion.
		acc.accumulate("turn-prev", {
			total: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
			last: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
		});
		acc.startTurn("turn-2");
		acc.accumulate("turn-2", {
			total: { inputTokens: 130, outputTokens: 30, totalTokens: 160 },
			last: { inputTokens: 30, outputTokens: 10, totalTokens: 40 },
		});
		// Simulated thread counter reset falls back to `last`.
		acc.accumulate("turn-2", {
			total: { inputTokens: 15, outputTokens: 5, totalTokens: 20 },
			last: { inputTokens: 15, outputTokens: 5, totalTokens: 20 },
		});
		expect(acc.finalize()).toEqual({
			promptTokens: 45,
			completionTokens: 15,
			totalTokens: 60,
		});
	});
});
