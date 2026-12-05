import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import {
	type IncidentRepository,
	type IncidentSignalInput,
	type IncidentSignalSummary,
	InMemoryConnectorCallRepository,
	type InMemoryQueueRepository,
	type InMemoryTaskRepository,
} from "../packages/db/src/index";
import type {
	CodingAgentRuntimeFactory,
	SandboxToolBackend,
} from "../packages/mastra/src/index";
import type {
	CommandPolicy,
	CreateTaskWorkspaceGit,
	SandboxHandle,
	SandboxProvider,
	SandboxSpec,
	TaskWorkspace,
	TaskWorkspaceGit,
} from "../packages/sandbox/src/index";
import {
	asTaskId,
	type ContextBundle,
	type ExecutionLifecycle,
	type Logger,
	type OrganizationId,
	type RunEventType,
	type TaskId,
	type UsageRecordInput,
} from "../packages/shared/src/index";
import { loadWorkerConfig } from "../apps/worker/src/config";
import {
	type ConnectorContextSkip,
	createConnectorContextLoader,
	createRoutedContextLoader,
} from "../apps/worker/src/connector-context";
import { createWorkerLoop, type WorkerEvent } from "../apps/worker/src/loop";
import {
	createResumeTaskHandler,
	createTaskExecutionHandler,
	type TaskExecutionDeps,
} from "../apps/worker/src/task-execution-handler";
import { localDemo } from "../apps/web/src/server/caller-scope.server";
import { createInMemoryEventDeliveryLedger } from "../apps/web/src/server/incident-delivery.server";
import {
	acceptIncident,
	createInMemoryIncidentDedupeStore,
	type IncidentIntakeDependencies,
	type IncidentRepositoryRoute,
	incidentFailureResponse,
	UNTRUSTED_INCIDENT_NOTICE,
} from "../apps/web/src/server/incident-intake.server";
import {
	DEFAULT_SUBSCRIPTION_ENVIRONMENTS,
	DEFAULT_SUBSCRIPTION_MIN_SEVERITY,
	type SubscriptionRegistry,
} from "../apps/web/src/server/incident-subscription.server";
import { harness, workflowPin } from "../apps/web/src/server/test-fixtures";
import {
	WEBHOOK_SIGNATURE_HEADER,
	WEBHOOK_TIMESTAMP_HEADER,
} from "../apps/web/src/server/webhook-signature.server";

/**
 * Phase 2 connector-to-worker seam verification (Issue #3).
 *
 * Proves that signed webhook intake does not stop at enqueue: each accepted
 * delivery creates 1 task and 1 queued job, the worker claims it, routes
 * context through `createRoutedContextLoader` (GitHub server reader vs relay
 * `createConnectorContextLoader`), and drives `createTaskExecutionHandler` to
 * a terminal outcome with expected approval/artifact state using fakes only.
 */

const NOW_MS = 1_800_000_000_000;
const NOW_SECONDS = Math.floor(NOW_MS / 1000);
const NOW_ISO = new Date(NOW_MS).toISOString();
const ORG_ID = localDemo.organizationId;
const GITHUB_SECRET = "fabricated-github-webhook-secret-0123456789";
const SENTRY_SECRET = "fabricated-sentry-secret-0123456789";
const GENERIC_SECRET = "fabricated-generic-secret-0123456789abcdef";

const AGENT_CAPABILITIES = {
	streaming: false,
	toolCalls: false,
	approvals: false,
	session: false,
	context: false,
} as const;

const ROUTE: IncidentRepositoryRoute = {
	organizationId: ORG_ID,
	repositoryId: localDemo.repositoryId,
	branch: "isolate/incident",
	workflowDefinitionId: workflowPin.workflowDefinitionId,
	workflowVersion: workflowPin.workflowVersion,
	fileOwnership: ["src/**"],
};

function silentLogger(): Logger {
	const logger: Logger = {
		debug() {},
		info() {},
		warn() {},
		error() {},
		child() {
			return logger;
		},
	};
	return logger;
}

function makeIncidentRepository() {
	const signals = new Map<string, IncidentSignalSummary>();
	const recorded = new Set<string>();
	const repository: IncidentRepository = {
		async recordIfNew(input: IncidentSignalInput) {
			const key = `${input.organizationId}:${input.source}:${input.fingerprint}`;
			if (recorded.has(key)) {
				return { ok: true, signalId: "signal-existing", created: false };
			}
			recorded.add(key);
			signals.set(key, {
				kind: input.kind,
				severity: input.severity,
				service: input.service,
				receivedAt: input.receivedAt ?? new Date(NOW_MS),
			});
			return { ok: true, signalId: crypto.randomUUID(), created: true };
		},
		async getLatestSignal(input) {
			return (
				signals.get(
					`${input.organizationId}:${input.source}:${input.fingerprint}`,
				) ?? null
			);
		},
		async reserveIfNewUnderCap(input) {
			const row = await repository.recordIfNew(input);
			return {
				ok: true,
				signalId: row.signalId,
				created: row.created,
				capped: false,
			};
		},
		async countActiveIncidentTasks() {
			return 0;
		},
	};
	return repository;
}

function githubDelivery(
	payload: unknown,
	signatureOverride?: string,
): { rawBody: string; headers: Headers } {
	const rawBody = JSON.stringify(payload);
	const signature =
		signatureOverride ??
		`sha256=${createHmac("sha256", GITHUB_SECRET).update(rawBody).digest("hex")}`;
	const headers = new Headers();
	headers.set("x-github-event", "workflow_run");
	headers.set("x-github-delivery", "delivery-gh-1");
	headers.set("x-hub-signature-256", signature);
	return { rawBody, headers };
}

function sentryDelivery(
	payload: unknown,
	signatureOverride?: string,
): { rawBody: string; headers: Headers } {
	const rawBody = JSON.stringify(payload);
	const signature =
		signatureOverride ??
		createHmac("sha256", SENTRY_SECRET).update(rawBody).digest("hex");
	const headers = new Headers();
	headers.set("sentry-hook-resource", "issue");
	headers.set("sentry-hook-timestamp", String(NOW_SECONDS));
	headers.set("sentry-hook-signature", signature);
	return { rawBody, headers };
}

function genericDelivery(
	payload: unknown,
	signatureOverride?: string,
): { rawBody: string; headers: Headers } {
	const rawBody = JSON.stringify(payload);
	const timestamp = String(NOW_SECONDS);
	const signature =
		signatureOverride ??
		`sha256=${createHmac("sha256", GENERIC_SECRET)
			.update(`${timestamp}.`)
			.update(rawBody)
			.digest("hex")}`;
	const headers = new Headers();
	headers.set(WEBHOOK_TIMESTAMP_HEADER, timestamp);
	headers.set(WEBHOOK_SIGNATURE_HEADER, signature);
	return { rawBody, headers };
}

function makeWorkspaceGit(): CreateTaskWorkspaceGit {
	const diffPatch = [
		"diff --git a/src/fix.ts b/src/fix.ts",
		"index 1111111..2222222 100644",
		"--- a/src/fix.ts",
		"+++ b/src/fix.ts",
		"@@ -1 +1 @@",
		"-export const ok = false;",
		"+export const ok = true;",
	].join("\n");
	const workspace: TaskWorkspace = {
		path: "/workspace/task/repo",
		baseBranch: "main",
	};
	const git: TaskWorkspaceGit = {
		async assertToolchain() {},
		async cloneAndCheckout(input) {
			return { path: input.targetPath, baseBranch: input.baseBranch };
		},
		async createBranch() {},
		async commitAll() {
			return { commitSha: "a".repeat(40) };
		},
		async diffStat() {
			return {
				filesChanged: 1,
				insertions: 1,
				deletions: 1,
				files: ["src/fix.ts"],
			};
		},
		async diffPatch() {
			return { patch: diffPatch, truncated: false };
		},
		async pushBranch() {},
	};
	return () => {
		void workspace;
		return git;
	};
}

function makeSandboxBackend(): SandboxToolBackend {
	return {
		async readFile() {
			return {
				ok: true,
				content: "export const ok = false;\n",
				truncated: false,
			};
		},
		async writeFile() {
			return { ok: true };
		},
		async listFiles() {
			return { ok: true, entries: ["src/fix.ts"] };
		},
		async search() {
			return { ok: true, matches: [] };
		},
		async git() {
			return { ok: true, stdout: "ok", stderr: "" };
		},
		async runCommand() {
			return {
				exitCode: 0,
				stdout: "ok",
				stderr: "",
				durationMs: 1,
				timedOut: false,
				outputLimitExceeded: false,
			};
		},
	};
}

function makeFakeSandboxProvider() {
	let destroyed = 0;
	const provider: SandboxProvider = {
		name: "fake-sandbox",
		async create(spec: SandboxSpec): Promise<SandboxHandle> {
			return { id: "sbx-seam-1", workspaceRoot: spec.workspaceRoot };
		},
		async execute() {
			return {
				exitCode: 0,
				stdout: "ok",
				stderr: "",
				durationMs: 1,
				timedOut: false,
				outputLimitExceeded: false,
			};
		},
		async destroy() {
			destroyed += 1;
		},
	};
	return { provider, getDestroyed: () => destroyed };
}

function makeTaskContextLoader(tasks: InMemoryTaskRepository) {
	return async (input: { organizationId: OrganizationId; taskId: TaskId }) => {
		const row = await tasks.get(input.taskId);
		if (row === null || row.organization_id !== input.organizationId) {
			throw new Error("task not found");
		}
		return {
			taskId: row.id,
			organizationId: row.organization_id,
			goal: row.goal,
			repoUrl: "https://github.com/ivory-26/isolate-e2e-fixture.git",
			baseBranch: "main",
			isolatedBranch: row.branch,
			fileOwnership: [...row.file_ownership],
			acceptanceCriteria: [...row.acceptance_criteria],
			repositoryId: row.repository_id,
			...(row.incident_fingerprint === null
				? {}
				: { incidentFingerprint: row.incident_fingerprint }),
			...(row.incident_source === null
				? {}
				: { incidentSource: row.incident_source }),
			limits: {
				max_agent_turns: 2,
				max_repair_attempts: 1,
				max_duration_ms: 30_000,
			},
		};
	};
}

async function runOneWorkerJob(
	queue: InMemoryQueueRepository,
	deps: TaskExecutionDeps,
): Promise<WorkerEvent> {
	const config = loadWorkerConfig({
		WORKER_POLL_INTERVAL_MS: "50",
		WORKER_LEASE_SECONDS: "5",
	});
	let resolveTerminal: ((event: WorkerEvent) => void) | null = null;
	const terminalPromise = new Promise<WorkerEvent>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("worker timeout")), 5_000);
		resolveTerminal = (event) => {
			clearTimeout(timer);
			resolve(event);
		};
	});
	const loop = createWorkerLoop({
		config,
		logger: silentLogger(),
		handlers: [
			createTaskExecutionHandler(deps),
			createResumeTaskHandler(deps),
		],
		queue,
		jobTimeoutMs: 5_000,
		onEvent: (event) => {
			if (event.kind !== "claimed") resolveTerminal?.(event);
		},
	});
	loop.start();
	try {
		return await terminalPromise;
	} finally {
		await loop.stop();
	}
}

const SANDBOX_POLICY: CommandPolicy = {
	workspaceRoot: "/workspace/task",
	allowlist: [],
	maxTimeoutMs: 5_000,
	maxOutputBytes: 16_384,
	egress: { mode: "deny" },
};

describe("connector-to-worker seam verification", () => {
	test("GitHub signed intake → 1 queued job → worker claim → GitHub context → awaiting_approval + diff artifact", async () => {
		const h = harness();
		const incidentRepository = makeIncidentRepository();
		const events: Array<{
			type: RunEventType;
			data?: Record<string, unknown>;
		}> = [];
		const lifecycle: ExecutionLifecycle = {
			attemptStarted: (i) => h.lifecycle.attemptStarted(i),
			attemptFinished: (i) => h.lifecycle.attemptFinished(i),
			transition: (i) => h.lifecycle.transition(i),
			async event(input) {
				events.push({ type: input.type, data: input.data });
				return h.lifecycle.event(input);
			},
			artifact: (i) => h.lifecycle.artifact(i),
			approvalRequested: (i) => h.lifecycle.approvalRequested(i),
			approvalStatus: (i) => h.lifecycle.approvalStatus(i),
			isCancelled: (i) => h.lifecycle.isCancelled(i),
		};

		const intakeDeps: IncidentIntakeDependencies = {
			signingSecret: GENERIC_SECRET,
			githubSecret: GITHUB_SECRET,
			incidentRepository,
			binding: {
				organizationId: ORG_ID,
				userId: localDemo.userId,
				role: "member",
			},
			resolveRepository: async () => ROUTE,
			dedupe: createInMemoryIncidentDedupeStore(),
			submitTask: (input) => h.service.submit(input),
			now: () => new Date(NOW_MS),
		};

		const payload = {
			action: "completed",
			workflow_run: {
				id: 4242,
				name: "CI",
				conclusion: "failure",
				head_branch: "main",
				head_sha: "a".repeat(40),
				html_url:
					"https://github.com/ivory-26/isolate-e2e-fixture/actions/runs/4242",
			},
			repository: {
				name: "isolate-e2e-fixture",
				full_name: "ivory-26/isolate-e2e-fixture",
				default_branch: "main",
				html_url: "https://github.com/ivory-26/isolate-e2e-fixture",
			},
		};

		// Negative: bad signature creates 0 tasks and 0 jobs.
		const badSig = await acceptIncident(
			intakeDeps,
			githubDelivery(payload, `sha256=${"0".repeat(64)}`),
		);
		expect(badSig).toEqual({ ok: false, code: "UNAUTHORIZED" });
		expect(incidentFailureResponse("UNAUTHORIZED").status).toBe(401);
		expect(h.tasks.calls).toHaveLength(0);
		expect(h.queue.calls).toHaveLength(0);

		// Valid signed delivery creates 1 task and 1 queued job.
		const accepted = await acceptIncident(intakeDeps, githubDelivery(payload));
		expect(accepted.ok).toBe(true);
		if (!accepted.ok || !("taskId" in accepted)) {
			throw new Error("expected created GitHub task");
		}
		expect(accepted.deduped).toBe(false);
		expect(h.tasks.calls).toHaveLength(1);
		expect(h.queue.calls).toHaveLength(1);
		expect(h.tasks.calls[0]?.incidentSource).toBe("github");

		// Negative: replay dedupes to the same task/job without enqueueing a second job.
		const replay = await acceptIncident(intakeDeps, githubDelivery(payload));
		expect(replay).toEqual({
			ok: true,
			taskId: accepted.taskId,
			jobId: accepted.jobId,
			deduped: true,
		});
		expect(h.tasks.calls).toHaveLength(1);
		expect(h.queue.calls).toHaveLength(1);

		// Worker claim → bounded GitHub context → terminal awaiting_approval + diff artifact.
		const prompts: string[] = [];
		const githubCalls: string[] = [];
		const relayCalls: string[] = [];
		const sandbox = makeFakeSandboxProvider();
		const usage: UsageRecordInput[] = [];

		const loadContextBundle = createRoutedContextLoader({
			tasks: h.tasks,
			github: async (input) => {
				githubCalls.push(input.taskId);
				return {
					incidentFingerprint:
						(await h.tasks.get(input.taskId))?.incident_fingerprint ?? "",
					items: [
						{
							source: "github",
							kind: "workflow_run",
							title: "CI failed on main",
							url: "https://github.com/ivory-26/isolate-e2e-fixture/actions/runs/4242",
							excerpt: "failing test in src/fix.ts",
							fetchedAt: NOW_ISO,
							trustLevel: "untrusted",
							sha256: "b".repeat(64),
						},
					],
					truncated: false,
				};
			},
			connector: async (input) => {
				relayCalls.push(input.taskId);
				return null;
			},
		});

		const createRuntime: CodingAgentRuntimeFactory = (options) => ({
			id: "seam-agent",
			name: "Seam Agent",
			capabilities: AGENT_CAPABILITIES,
			async runTurn(input) {
				prompts.push(input.prompt);
				await options.onUsage?.({
					providerId: "baseten",
					modelId: "meta-models/muse-spark-open-1026",
					promptTokens: 12,
					completionTokens: 4,
					totalTokens: 16,
					costUsd: null,
				});
				return "";
			},
		});

		const event = await runOneWorkerJob(h.queue, {
			provider: sandbox.provider,
			createRuntime,
			createSandboxBackend: () => makeSandboxBackend(),
			usageSink: {
				async record(row) {
					usage.push(row);
				},
			},
			loadTaskContext: makeTaskContextLoader(h.tasks),
			loadContextBundle,
			createWorkspaceGit: makeWorkspaceGit(),
			lifecycle,
			pushEnabled: false,
			caps: { maxOutputTokensPerTurn: 64, maxTaskTokens: 10_000, maxSteps: 2 },
			sandboxPolicy: SANDBOX_POLICY,
			sandbox: { cpuCount: 1, memoryMb: 512, lifetimeMs: 60_000 },
			maxSandboxSeconds: 60,
			maxCostUsdPerTask: 1,
			priceTable: null,
		});

		expect(event).toEqual({ kind: "completed", jobId: accepted.jobId });
		expect(githubCalls).toEqual([accepted.taskId]);
		expect(relayCalls).toEqual([]);
		expect(sandbox.getDestroyed()).toBe(1);
		expect(prompts).toHaveLength(1);
		expect(prompts[0]).toContain(UNTRUSTED_INCIDENT_NOTICE);
		expect(prompts[0]).toContain("failing test in src/fix.ts");

		const task = await h.tasks.get(asTaskId(accepted.taskId));
		expect(task?.status).toBe("review_ready");
		expect(events.some((e) => e.type === "artifact.created")).toBe(true);
		expect(usage.length).toBeGreaterThanOrEqual(1);
	});

	test("Sentry signed intake → 1 queued job → worker claim → relay connector context → awaiting_approval + artifact", async () => {
		const h = harness();
		const incidentRepository = makeIncidentRepository();
		const connectorCalls = new InMemoryConnectorCallRepository();
		const events: Array<{
			type: RunEventType;
			data?: Record<string, unknown>;
		}> = [];
		const lifecycle: ExecutionLifecycle = {
			attemptStarted: (i) => h.lifecycle.attemptStarted(i),
			attemptFinished: (i) => h.lifecycle.attemptFinished(i),
			transition: (i) => h.lifecycle.transition(i),
			async event(input) {
				events.push({ type: input.type, data: input.data });
				return h.lifecycle.event(input);
			},
			artifact: (i) => h.lifecycle.artifact(i),
			approvalRequested: (i) => h.lifecycle.approvalRequested(i),
			approvalStatus: (i) => h.lifecycle.approvalStatus(i),
			isCancelled: (i) => h.lifecycle.isCancelled(i),
		};

		const intakeDeps: IncidentIntakeDependencies = {
			signingSecret: GENERIC_SECRET,
			sentrySecret: SENTRY_SECRET,
			incidentRepository,
			binding: {
				organizationId: ORG_ID,
				userId: localDemo.userId,
				role: "member",
			},
			resolveRepository: async () => ROUTE,
			dedupe: createInMemoryIncidentDedupeStore(),
			submitTask: (input) => h.service.submit(input),
			now: () => new Date(NOW_MS),
		};

		const payload = {
			action: "created",
			issue: {
				id: "42",
				shortId: "WEB-42",
				title: "Unhandled error in checkout",
				level: "fatal",
				status: "unresolved",
				permalink: "https://sentry.io/organizations/acme/issues/42/",
			},
			organization: { slug: "acme" },
			project: { id: "1", slug: "web" },
		};

		const accepted = await acceptIncident(intakeDeps, sentryDelivery(payload));
		expect(accepted.ok).toBe(true);
		if (!accepted.ok || !("taskId" in accepted)) {
			throw new Error("expected created Sentry task");
		}
		expect(h.tasks.calls).toHaveLength(1);
		expect(h.queue.calls).toHaveLength(1);
		expect(h.tasks.calls[0]?.incidentSource).toBe("sentry");

		const createdTask = await h.tasks.get(asTaskId(accepted.taskId));
		const fingerprint = createdTask?.incident_fingerprint ?? "";
		expect(fingerprint.startsWith("sentry:")).toBe(true);

		const enqueuedTools: string[] = [];
		const connectorLoader = createConnectorContextLoader({
			broker: {
				async resolve() {
					return {
						deviceId: "device-1",
						credentialId: "cred-1",
						credentialRef: "keychain:isolate/sentry/prod",
						scopes: ["event:read"],
						metadata: {},
						proxy: {
							async execute() {
								return {
									ok: false as const,
									error: { code: "INTERNAL" as const, message: "unused" },
								};
							},
						},
					};
				},
			},
			calls: {
				async enqueue(input) {
					enqueuedTools.push(input.toolName);
					const record = await connectorCalls.enqueue(input);
					const bundle: ContextBundle = {
						incidentFingerprint: fingerprint,
						items: [
							{
								source: "sentry",
								kind: "issue",
								title: "WEB-42 Unhandled error in checkout",
								url: "https://sentry.io/organizations/acme/issues/42/",
								excerpt: "TypeError in checkout handler",
								fetchedAt: NOW_ISO,
								trustLevel: "untrusted",
								sha256: "c".repeat(64),
							},
						],
						truncated: false,
					};
					await connectorCalls.claimNext("device-1", 1);
					await connectorCalls.complete({
						callId: record.id,
						deviceId: "device-1",
						result: bundle as unknown as Record<string, unknown>,
					});
					return record;
				},
				awaitResult: (callId, timeoutMs, pollMs, scope) =>
					connectorCalls.awaitResult(callId, timeoutMs, pollMs, scope),
			},
			signals: incidentRepository,
		});

		const prompts: string[] = [];
		const sandbox = makeFakeSandboxProvider();
		let approvedId: string | null = null;
		const sentryLifecycle: ExecutionLifecycle = {
			attemptStarted: (i) => h.lifecycle.attemptStarted(i),
			attemptFinished: (i) => h.lifecycle.attemptFinished(i),
			transition: (i) => h.lifecycle.transition(i),
			async event(input) {
				events.push({ type: input.type, data: input.data });
				return h.lifecycle.event(input);
			},
			artifact: (i) => h.lifecycle.artifact(i),
			async approvalRequested(input) {
				const res = await h.lifecycle.approvalRequested(input);
				approvedId = res.approvalId;
				return res;
			},
			async approvalStatus(input) {
				if (approvedId !== null && input.approvalId === approvedId) {
					const found = await h.lifecycle.approvalStatus(input);
					if (found !== null) {
						return { ...found, status: "approved" };
					}
				}
				return h.lifecycle.approvalStatus(input);
			},
			isCancelled: (i) => h.lifecycle.isCancelled(i),
		};

		const workerDeps: TaskExecutionDeps = {
			provider: sandbox.provider,
			createRuntime: () => ({
				id: "seam-agent",
				name: "Seam Agent",
				capabilities: AGENT_CAPABILITIES,
				async runTurn(input) {
					prompts.push(input.prompt);
					return "";
				},
			}),
			createSandboxBackend: () => makeSandboxBackend(),
			usageSink: { async record() {} },
			loadTaskContext: makeTaskContextLoader(h.tasks),
			loadContextBundle: createRoutedContextLoader({
				tasks: h.tasks,
				connector: connectorLoader,
			}),
			createWorkspaceGit: makeWorkspaceGit(),
			lifecycle: sentryLifecycle,
			pushEnabled: true,
			caps: { maxOutputTokensPerTurn: 64, maxTaskTokens: 10_000, maxSteps: 2 },
			sandboxPolicy: SANDBOX_POLICY,
			sandbox: { cpuCount: 1, memoryMb: 512, lifetimeMs: 60_000 },
			maxSandboxSeconds: 60,
			maxCostUsdPerTask: 1,
			priceTable: null,
		};

		// First job (run_task) pauses at awaiting_approval before provisioning a sandbox.
		const firstEvent = await runOneWorkerJob(h.queue, workerDeps);
		expect(firstEvent).toEqual({ kind: "completed", jobId: accepted.jobId });
		expect(events.some((e) => e.type === "approval.requested")).toBe(true);
		expect(approvedId).not.toBeNull();
		expect(sandbox.getDestroyed()).toBe(0);

		// Approve & enqueue resume_task: worker claims it, loads relay context, and produces diff artifact.
		const resumeJob = await h.queue.enqueue({
			organizationId: ORG_ID,
			taskId: asTaskId(accepted.taskId),
			type: "resume_task",
			payload: { taskId: accepted.taskId, approvalId: approvedId },
			maxAttempts: 3,
			enqueueUuidKey: crypto.randomUUID(),
		});
		const resumeEvent = await runOneWorkerJob(h.queue, workerDeps);
		expect(resumeEvent).toEqual({ kind: "completed", jobId: resumeJob.id });
		expect(enqueuedTools).toEqual([
			"sentry.context.fetch",
			"sentry.context.fetch",
		]);
		expect(prompts).toHaveLength(1);
		expect(prompts[0]).toContain("TypeError in checkout handler");
		expect(sandbox.getDestroyed()).toBe(1);
		expect((await h.tasks.get(asTaskId(accepted.taskId)))?.status).toBe(
			"review_ready",
		);
		expect(events.some((e) => e.type === "artifact.created")).toBe(true);
	});

	test("unavailable relay evidence degrades to no-evidence with bounded skip and still completes", async () => {
		const h = harness();
		const incidentRepository = makeIncidentRepository();
		const skips: ConnectorContextSkip[] = [];
		const events: Array<{
			type: RunEventType;
			data?: Record<string, unknown>;
		}> = [];

		const recordingLifecycle: ExecutionLifecycle = {
			attemptStarted: (i) => h.lifecycle.attemptStarted(i),
			attemptFinished: (i) => h.lifecycle.attemptFinished(i),
			transition: (i) => h.lifecycle.transition(i),
			async event(input) {
				events.push({ type: input.type, data: input.data });
				return h.lifecycle.event(input);
			},
			artifact: (i) => h.lifecycle.artifact(i),
			approvalRequested: (i) => h.lifecycle.approvalRequested(i),
			approvalStatus: (i) => h.lifecycle.approvalStatus(i),
			isCancelled: (i) => h.lifecycle.isCancelled(i),
		};

		const subscriptions: SubscriptionRegistry = {
			async listEnabled(input) {
				if (
					input.organizationId !== ORG_ID ||
					input.connectorId !== "datadog"
				) {
					return [];
				}
				return [
					{
						id: "sub-dd-1",
						organizationId: ORG_ID,
						connectorId: "datadog",
						displayName: "Datadog prod",
						repositoryId: localDemo.repositoryId,
						baseBranch: "main",
						environmentAllowlist: [...DEFAULT_SUBSCRIPTION_ENVIRONMENTS],
						minSeverity: DEFAULT_SUBSCRIPTION_MIN_SEVERITY,
						eventKinds: [],
						autonomyLevel: "A2",
						enabled: true,
					},
				];
			},
		};

		const intakeDeps: IncidentIntakeDependencies = {
			signingSecret: GENERIC_SECRET,
			incidentRepository,
			subscriptions,
			deliveries: createInMemoryEventDeliveryLedger(),
			binding: {
				organizationId: ORG_ID,
				userId: localDemo.userId,
				role: "member",
			},
			resolveRepository: async () => ROUTE,
			dedupe: createInMemoryIncidentDedupeStore(),
			submitTask: (input) => h.service.submit(input),
			now: () => new Date(NOW_MS),
		};

		const accepted = await acceptIncident(
			intakeDeps,
			genericDelivery({
				source: "datadog",
				kind: "monitor_alert",
				severity: "high",
				service: "checkout",
				fingerprint: "datadog:344995520",
				title: "CPU load high",
				summary: "Monitor triggered on prod host.",
				links: [],
				receivedAt: NOW_ISO,
			}),
		);
		expect(accepted.ok).toBe(true);
		if (!accepted.ok || !("taskId" in accepted)) {
			throw new Error("expected created generic Datadog task");
		}

		const connectorLoader = createConnectorContextLoader({
			broker: {
				async resolve() {
					return {
						deviceId: null,
						credentialId: null,
						credentialRef: "env:none",
						scopes: [],
						metadata: {},
						proxy: {
							async execute() {
								return {
									ok: false as const,
									error: { code: "INTERNAL" as const, message: "unused" },
								};
							},
						},
					};
				},
			},
			calls: new InMemoryConnectorCallRepository(),
			signals: incidentRepository,
			onSkip: (skip) => {
				skips.push(skip);
			},
		});

		const sandbox = makeFakeSandboxProvider();
		const event = await runOneWorkerJob(h.queue, {
			provider: sandbox.provider,
			createRuntime: () => ({
				id: "seam-agent",
				name: "Seam Agent",
				capabilities: AGENT_CAPABILITIES,
				async runTurn(input) {
					expect(input.prompt).toContain(UNTRUSTED_INCIDENT_NOTICE);
					return "";
				},
			}),
			createSandboxBackend: () => makeSandboxBackend(),
			usageSink: { async record() {} },
			loadTaskContext: makeTaskContextLoader(h.tasks),
			loadContextBundle: createRoutedContextLoader({
				tasks: h.tasks,
				connector: connectorLoader,
			}),
			createWorkspaceGit: makeWorkspaceGit(),
			lifecycle: recordingLifecycle,
			pushEnabled: false,
			caps: { maxOutputTokensPerTurn: 64, maxTaskTokens: 10_000, maxSteps: 2 },
			sandboxPolicy: SANDBOX_POLICY,
			sandbox: { cpuCount: 1, memoryMb: 512, lifetimeMs: 60_000 },
			maxSandboxSeconds: 60,
			maxCostUsdPerTask: 1,
			priceTable: null,
		});

		expect(event).toEqual({ kind: "completed", jobId: accepted.jobId });
		expect(skips).toEqual([
			{
				organizationId: ORG_ID,
				taskId: asTaskId(accepted.taskId),
				source: "datadog",
				reason: "no_device_credential",
			},
		]);
		expect((await h.tasks.get(asTaskId(accepted.taskId)))?.status).toBe(
			"review_ready",
		);
		expect(events.some((e) => e.type === "artifact.created")).toBe(true);
	});
});
