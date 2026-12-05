import { describe, expect, test } from "bun:test";
import { PlatformError } from "@isolate/shared";
import type { SandboxToolBackend } from "../tools/sandbox-backend";
import { wireSandboxTools } from "../tools/sandbox-tools";
import {
	BYO_AGENT_MAX_OUTPUT_CHARS,
	BYO_AGENT_MAX_PROMPT_CHARS,
	type ByoAgentAdapter,
	createByoAgentRegistry,
	createByoAgentRuntime,
} from "./byo-agent";
import type { AgentUsage, TaskContext } from "./types";

const CONTEXT: TaskContext = {
	taskId: "11111111-1111-4111-8111-111111111111",
	organizationId: "22222222-2222-4222-8222-222222222222",
	goal: "Verify BYO adapter",
	repoUrl: "https://example.invalid/repo.git",
	baseBranch: "main",
	isolatedBranch: "task/byo-test",
	fileOwnership: ["src/a.ts"],
	acceptanceCriteria: ["done"],
	limits: {
		max_agent_turns: 2,
		max_repair_attempts: 0,
		max_duration_ms: 30_000,
	},
};

const BACKEND: SandboxToolBackend = {
	async readFile(path: string) {
		return { content: `read:${path}`, truncated: false };
	},
	async listFiles() {
		return ["src/a.ts"];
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

describe("createByoAgentRegistry", () => {
	test("validates ids/names and rejects duplicate registrations", () => {
		const adapter: ByoAgentAdapter = {
			id: "trusted-agent",
			name: "Trusted Agent",
			async runTurn() {
				return { text: "ok" };
			},
		};
		const registry = createByoAgentRegistry([adapter]);
		expect(registry.has("trusted-agent")).toBe(true);
		expect(registry.get("trusted-agent")).toBe(adapter);
		expect(registry.list()).toEqual(["trusted-agent"]);

		expect(() => registry.register(adapter)).toThrow(PlatformError);
		expect(() => registry.register({ ...adapter, id: "INVALID ID!" })).toThrow(
			PlatformError,
		);
		expect(() => registry.register({ ...adapter, name: "   " })).toThrow(
			PlatformError,
		);
	});
});

describe("createByoAgentRuntime", () => {
	test("wires policy-gated tools, awaits onUsage before onRecord, and leaves unknown cost null", async () => {
		const order: string[] = [];
		const decisions: Array<{
			tool: string;
			outcome: string;
			reason: string | null;
		}> = [];
		const tools = wireSandboxTools(BACKEND, {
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

		const adapter: ByoAgentAdapter = {
			id: "trusted-byo",
			name: "Trusted BYO",
			providerId: "custom",
			modelId: "my-custom-model",
			async runTurn({ tools: scopedTools }) {
				await scopedTools["repo.read_file"]?.execute?.(
					{ path: "src/a.ts" },
					{} as never,
				);
				await scopedTools["git.push_branch"]?.execute?.({}, {} as never);
				return {
					text: "completed",
					usage: { promptTokens: 25, completionTokens: 15 },
					toolCalls: ["repo.read_file", "git.push_branch"],
				};
			},
		};

		const usages: AgentUsage[] = [];
		const runtime = createByoAgentRuntime(adapter, {
			tools,
			caps: {
				maxOutputTokensPerTurn: 100,
				maxTaskTokens: 200,
				maxSteps: 2,
			},
			onUsage: async (usage) => {
				order.push("usage");
				usages.push(usage);
			},
			onRecord: async () => {
				order.push("record");
			},
		});

		expect(runtime.capabilities).toEqual({
			streaming: false,
			toolCalls: true,
			approvals: true,
			session: false,
			context: false,
		});

		const text = await runtime.runTurn({
			prompt: "Inspect src/a.ts",
			context: CONTEXT,
			signal: new AbortController().signal,
		});

		expect(text).toBe("completed");
		expect(order).toEqual(["usage", "record"]);
		expect(usages).toEqual([
			{
				providerId: "custom",
				modelId: "my-custom-model",
				promptTokens: 25,
				completionTokens: 15,
				totalTokens: 40,
				costUsd: null,
			},
		]);
		expect(decisions).toEqual([
			{ tool: "repo.read_file", outcome: "executed", reason: null },
			{
				tool: "git.push_branch",
				outcome: "denied",
				reason: "APPROVAL_REQUIRED",
			},
		]);
	});

	test("enforces prompt, output, context-window, and task-wide token budgets", async () => {
		const adapter: ByoAgentAdapter = {
			id: "bounded-byo",
			name: "Bounded BYO",
			async runTurn({ prompt }) {
				if (prompt === "oversized-output") {
					return { text: "x".repeat(BYO_AGENT_MAX_OUTPUT_CHARS + 1) };
				}
				return {
					text: "ok",
					usage: { promptTokens: 30, completionTokens: 20 },
				};
			},
		};

		const runtime = createByoAgentRuntime(adapter, {
			caps: {
				maxOutputTokensPerTurn: 64,
				maxTaskTokens: 100,
				priorTaskTokens: 60,
				maxSteps: 1,
				contextWindowTokens: 128,
			},
		});

		await expect(
			runtime.runTurn({
				prompt: "a".repeat(BYO_AGENT_MAX_PROMPT_CHARS + 1),
				context: CONTEXT,
				signal: new AbortController().signal,
			}),
		).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });

		await expect(
			runtime.runTurn({
				prompt: "b".repeat(400),
				context: CONTEXT,
				signal: new AbortController().signal,
			}),
		).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });

		await expect(
			runtime.runTurn({
				prompt: "oversized-output",
				context: CONTEXT,
				signal: new AbortController().signal,
			}),
		).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });

		// First valid turn uses 50 tokens -> cumulative 110 >= maxTaskTokens (100), so next turn blocks.
		await runtime.runTurn({
			prompt: "normal",
			context: CONTEXT,
			signal: new AbortController().signal,
		});
		expect(runtime.totalTokensUsed).toBe(110);
		await expect(
			runtime.runTurn({
				prompt: "normal",
				context: CONTEXT,
				signal: new AbortController().signal,
			}),
		).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
	});

	test("honors mid-flight AbortSignal cancellation and classifies provider errors", async () => {
		const controller = new AbortController();
		const abortingAdapter: ByoAgentAdapter = {
			id: "slow-byo",
			name: "Slow BYO",
			async runTurn() {
				controller.abort(new PlatformError("LEASE_LOST", "aborted"));
				return await new Promise(() => {});
			},
		};
		const abortRuntime = createByoAgentRuntime(abortingAdapter, {
			caps: {
				maxOutputTokensPerTurn: 64,
				maxTaskTokens: 128,
				maxSteps: 1,
				providerRetryAttempts: 2,
			},
		});
		await expect(
			abortRuntime.runTurn({
				prompt: "go",
				context: CONTEXT,
				signal: controller.signal,
			}),
		).rejects.toMatchObject({ code: "LEASE_LOST" });

		let attempts = 0;
		const flakyAdapter: ByoAgentAdapter = {
			id: "flaky-byo",
			name: "Flaky BYO",
			async runTurn() {
				attempts += 1;
				throw Object.assign(new Error("upstream 429"), { status: 429 });
			},
		};
		const retryRuntime = createByoAgentRuntime(flakyAdapter, {
			caps: {
				maxOutputTokensPerTurn: 64,
				maxTaskTokens: 128,
				maxSteps: 1,
				providerRetryAttempts: 1,
			},
		});
		await expect(
			retryRuntime.runTurn({
				prompt: "go",
				context: CONTEXT,
				signal: new AbortController().signal,
			}),
		).rejects.toMatchObject({ code: "RATE_LIMITED", retryable: true });
		expect(attempts).toBe(2);
	});
});
