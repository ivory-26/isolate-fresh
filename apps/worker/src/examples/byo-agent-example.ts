import type { JobRow } from "@isolate/db";
import {
	type ByoAgentAdapter,
	createByoAgentRegistry,
	type SandboxToolBackend,
	type TaskContext,
	type WiredToolOutput,
} from "@isolate/mastra";
import type {
	SandboxHandle,
	SandboxProvider,
	TaskWorkspace,
	TaskWorkspaceGit,
} from "@isolate/sandbox";
import {
	asJobId,
	asOrganizationId,
	asTaskId,
	createConsoleLogger,
	type ExecutionLifecycle,
	type JobId,
	type Logger,
	type OrganizationId,
	type RunEventType,
	type TaskId,
	type TaskStatus,
	type UsageRecordInput,
	type UsageSink,
} from "@isolate/shared";
import { workerConfigSchema } from "../config";
import type { QueueLike } from "../contracts";
import { bootstrapWorkers } from "../main";
import { selectRuntimeFactory } from "../runtime-composition";
import type { ToolInvocationAudit } from "../task-execution-handler";

/**
 * Runnable BYO custom agent example (Issue #2).
 *
 * Registers a trusted custom agent adapter in `ByoAgentRegistry`, selects it
 * via `selectRuntimeFactory({ INFERENCE_PROVIDER: "custom", CUSTOM_AGENT_ID })`,
 * and runs a benign sample task through `bootstrapWorkers`. Tool policy,
 * approvals, budgets, deadlines and usage reporting remain platform-owned.
 *
 * Run directly with:
 *   INFERENCE_PROVIDER=none SANDBOX_PROVIDER=null bun run apps/worker/src/examples/byo-agent-example.ts
 */

export type SampleByoTransport = (input: {
	readonly prompt: string;
	readonly goal: string;
}) => Promise<{
	readonly summary: string;
	readonly promptTokens: number;
	readonly completionTokens: number;
}>;

export type ByoAgentExampleResult = {
	readonly taskId: TaskId;
	readonly finalStatus: TaskStatus;
	readonly events: ReadonlyArray<{ type: RunEventType }>;
	readonly toolInvocations: readonly ToolInvocationAudit[];
	readonly usageRecords: readonly UsageRecordInput[];
	readonly readOutput: WiredToolOutput | null;
	readonly pushOutput: WiredToolOutput | null;
};

const DEFAULT_SAMPLE_TRANSPORT: SampleByoTransport = async ({ goal }) => ({
	summary: `Inspected repository readme safely for benign task: ${goal}`,
	promptTokens: 48,
	completionTokens: 16,
});

function createSilentLogger(): Logger {
	const make = (): Logger => ({
		debug: () => {},
		info: () => {},
		warn: () => {},
		error: () => {},
		child: () => make(),
	});
	return make();
}

export function createSampleByoAgentAdapter(
	transport: SampleByoTransport = DEFAULT_SAMPLE_TRANSPORT,
): {
	adapter: ByoAgentAdapter;
	getToolObservations: () => {
		readOutput: WiredToolOutput | null;
		pushOutput: WiredToolOutput | null;
	};
} {
	let readOutput: WiredToolOutput | null = null;
	let pushOutput: WiredToolOutput | null = null;

	const adapter: ByoAgentAdapter = {
		id: "sample-byo-reviewer",
		name: "Sample BYO Reviewer Agent",
		providerId: "custom",
		modelId: "sample-byo-v1",
		async runTurn({ prompt, context, signal, tools }) {
			if (signal.aborted) {
				throw new Error("aborted");
			}
			const readTool = tools["repo.read_file"]?.execute;
			if (readTool) {
				readOutput = (await readTool(
					{ path: "README.md" },
					{} as never,
				)) as WiredToolOutput;
			}
			// Attempt a sensitive action to prove platform approval gating stays in control.
			const pushTool = tools["git.push_branch"]?.execute;
			if (pushTool) {
				pushOutput = (await pushTool({}, {} as never)) as WiredToolOutput;
			}
			const response = await transport({ prompt, goal: context.goal });
			return {
				text: response.summary,
				usage: {
					promptTokens: response.promptTokens,
					completionTokens: response.completionTokens,
				},
				toolCalls: ["repo.read_file", "git.push_branch"],
			};
		},
	};

	return {
		adapter,
		getToolObservations: () => ({ readOutput, pushOutput }),
	};
}

function createInMemoryExampleHarness(onDone: () => void): {
	queue: QueueLike;
	provider: SandboxProvider;
	createSandboxBackend: () => SandboxToolBackend;
	createWorkspaceGit: () => TaskWorkspaceGit;
	lifecycle: ExecutionLifecycle;
	usageSink: UsageSink;
	loadTaskContext: () => Promise<TaskContext>;
	getState: () => {
		finalStatus: TaskStatus;
		events: Array<{ type: RunEventType }>;
		usageRecords: UsageRecordInput[];
	};
} {
	const organizationId: OrganizationId = asOrganizationId(
		"11111111-1111-4111-8111-111111111111",
	);
	const taskId: TaskId = asTaskId("22222222-2222-4222-8222-222222222222");
	const jobId: JobId = asJobId("33333333-3333-4333-8333-333333333333");

	let claimed = false;
	let completed = false;
	let finalStatus: TaskStatus = "queued";
	const events: Array<{ type: RunEventType }> = [];
	const usageRecords: UsageRecordInput[] = [];

	const job: JobRow = {
		id: jobId,
		organizationId,
		taskId,
		type: "run_task",
		payload: { taskId },
		status: "pending",
		attempts: 0,
		maxAttempts: 1,
		lease: null,
		notBefore: new Date(0).toISOString(),
		enqueueUuidKey: "byo-example-1",
		lastError: null,
		createdAt: new Date(0).toISOString(),
	};

	const queue: QueueLike = {
		async claimNext({ ownerId }) {
			if (claimed || completed) return null;
			claimed = true;
			return {
				...job,
				status: "claimed",
				attempts: 1,
				lease: {
					ownerId,
					leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
				},
			};
		},
		async heartbeat() {
			return !completed;
		},
		async ackComplete() {
			completed = true;
			onDone();
			return { ok: true };
		},
		async ackFail() {
			completed = true;
			onDone();
			return { ok: true, requeued: false };
		},
		async requeueExpiredLeases() {
			return 0;
		},
	};

	const sandboxHandle: SandboxHandle = {
		id: "sb-byo-example",
		workspaceRoot: "/workspace/task",
	};

	const provider: SandboxProvider = {
		name: "example-fake",
		async create() {
			return sandboxHandle;
		},
		async execute() {
			return {
				exitCode: 0,
				stdout: "",
				stderr: "",
				durationMs: 1,
				truncated: false,
				timedOut: false,
				outputLimitExceeded: false,
			};
		},
		async destroy() {},
	};

	const createSandboxBackend = (): SandboxToolBackend => ({
		async readFile(path) {
			return {
				content:
					path === "README.md"
						? "# Isolate\nBenign sample file for BYO agent verification."
						: "",
				truncated: false,
			};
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
	});

	const createWorkspaceGit = (): TaskWorkspaceGit => ({
		async assertToolchain() {},
		async cloneAndCheckout(input): Promise<TaskWorkspace> {
			return { path: input.targetPath, baseBranch: input.baseBranch };
		},
		async createBranch() {},
		async commitAll() {
			return { commitSha: "0123456789abcdef0123456789abcdef01234567" };
		},
		async diffStat() {
			return {
				filesChanged: 1,
				insertions: 1,
				deletions: 0,
				files: ["README.md"],
			};
		},
		async diffPatch() {
			return {
				patch: "--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-# a\n+# b\n",
				truncated: false,
			};
		},
		async pushBranch() {},
	});

	const lifecycle: ExecutionLifecycle = {
		async transition(input) {
			finalStatus = input.to;
		},
		async event(input) {
			events.push({ type: input.type });
		},
		async artifact() {
			return { artifactId: "artifact-byo-1" };
		},
		async attemptStarted() {
			return { attemptId: "attempt-byo-1", attemptIndex: 1 };
		},
		async attemptFinished() {},
		async approvalRequested() {
			return { approvalId: "approval-byo-1" };
		},
		async approvalStatus() {
			return null;
		},
		async isCancelled() {
			return false;
		},
	};

	const usageSink: UsageSink = {
		async record(input) {
			usageRecords.push(input);
		},
	};

	const loadTaskContext = async (): Promise<TaskContext> => ({
		taskId,
		organizationId,
		goal: "Summarize README.md using read-only tools",
		repoUrl: "https://example.invalid/ivory-26/isolate-fresh.git",
		baseBranch: "main",
		isolatedBranch: "task/byo-example",
		fileOwnership: ["README.md"],
		acceptanceCriteria: ["Inspect README.md without pushing"],
		limits: {
			max_agent_turns: 1,
			max_repair_attempts: 0,
			max_duration_ms: 30_000,
		},
	});

	return {
		queue,
		provider,
		createSandboxBackend,
		createWorkspaceGit,
		lifecycle,
		usageSink,
		loadTaskContext,
		getState: () => ({ finalStatus, events, usageRecords }),
	};
}

export async function runByoAgentExample(
	options: { transport?: SampleByoTransport; logger?: Logger } = {},
): Promise<ByoAgentExampleResult> {
	const { adapter, getToolObservations } = createSampleByoAgentAdapter(
		options.transport,
	);
	const customAgents = createByoAgentRegistry([adapter]);
	const createRuntime = selectRuntimeFactory(
		{
			INFERENCE_PROVIDER: "custom",
			CUSTOM_AGENT_ID: adapter.id,
		},
		undefined,
		{ customAgents },
	);

	const toolInvocations: ToolInvocationAudit[] = [];
	const config = workerConfigSchema.parse({
		workerId: "byo-example-worker",
		pollIntervalMs: 50,
		reaperIntervalMs: 250,
		maxOutputTokensPerTurn: 256,
		maxTokensPerTask: 2048,
		maxAgentSteps: 2,
	});
	const logger = options.logger ?? createSilentLogger();

	let loopRef: ReturnType<typeof bootstrapWorkers> | undefined;
	const harness = createInMemoryExampleHarness(() => {
		void loopRef?.stop("sample task completed");
	});

	const loop = bootstrapWorkers({
		config,
		logger,
		queue: harness.queue,
		taskExecution: {
			provider: harness.provider,
			createRuntime,
			createSandboxBackend: harness.createSandboxBackend,
			lifecycle: harness.lifecycle,
			usageSink: harness.usageSink,
			loadTaskContext: harness.loadTaskContext,
			recordToolInvocation: (invocation) => {
				toolInvocations.push(invocation);
			},
			createWorkspaceGit: harness.createWorkspaceGit,
			pushEnabled: false,
			sandboxPolicy: {
				workspaceRoot: "/workspace/task",
				allowlist: [],
				maxTimeoutMs: 60_000,
				maxOutputBytes: 1_048_576,
				egress: { mode: "deny" },
			},
		},
	});
	loopRef = loop;
	await loop.start();

	const state = harness.getState();
	const observations = getToolObservations();
	return {
		taskId: asTaskId("22222222-2222-4222-8222-222222222222"),
		finalStatus: state.finalStatus,
		events: state.events,
		toolInvocations,
		usageRecords: state.usageRecords,
		readOutput: observations.readOutput,
		pushOutput: observations.pushOutput,
	};
}

if (import.meta.main) {
	const logger = createConsoleLogger("isolate-byo-example");
	const result = await runByoAgentExample({ logger });
	console.log(
		JSON.stringify(
			{
				taskId: result.taskId,
				finalStatus: result.finalStatus,
				toolInvocations: result.toolInvocations.map((d) => ({
					toolName: d.toolName,
					outcome: d.outcome,
					denialReason: d.denialReason,
				})),
				usageRecords: result.usageRecords.map((u) => ({
					provider: u.provider,
					modelId: u.modelId,
					promptTokens: u.promptTokens,
					completionTokens: u.completionTokens,
					costUsd: u.costUsd,
				})),
			},
			null,
			2,
		),
	);
}
