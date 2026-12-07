import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type ArtifactRow,
	InMemoryGitHubInstallationRepository,
	type PgSql,
	type RepositoryRepository,
	type RepositoryRow,
	type RunEventRow,
	type TaskAttemptRow,
	type TaskRepository,
	type TaskRow,
} from "@isolate/db";
import {
	type CodexAppServerSpawnFn,
	type CodexStdioTransport,
	createByoAgentRegistry,
	type TaskContext,
} from "@isolate/mastra";
import { NullProvider } from "@isolate/sandbox";
import {
	asOrganizationId,
	type LifecycleEventInput,
	type Logger,
	type OrganizationId,
	type TaskId,
} from "@isolate/shared";
import { workerConfigSchema } from "./config";
import {
	createConfiguredConnectorTools,
	createConfiguredWorkerComposition,
	createConnectorContextSkipSink,
	createIncidentContextBundleLoader,
	createRunSummaryReader,
	createSandboxEnvResolver,
	createTaskUsageLoader,
	createToolInvocationRecorder,
	loadPullRequestTargetFromEvents,
	loadPullRequestTaskState,
	loadValidationPolicyForTask,
	parseGitHubFullName,
	readInferenceProvider,
	resolveGitHubInstallationIdForOrganization,
	selectGitHubAppCredentials,
	selectGitHubTokenProvider,
	selectRuntimeFactory,
	selectSandboxProvider,
} from "./runtime-composition";

function logger(): Logger {
	const make = (): Logger => ({
		debug: () => {},
		info: () => {},
		warn: () => {},
		error: () => {},
		child: () => make(),
	});
	return make();
}

const CONFIG = workerConfigSchema.parse({ workerId: "test-worker" });

describe("sandbox provider selection", () => {
	test("defaults to the null provider without credentials", async () => {
		const selected = await selectSandboxProvider({});
		expect(selected.real).toBe(false);
		expect(selected.provider).toBeInstanceOf(NullProvider);
	});

	test("rejects an unknown provider name", async () => {
		await expect(
			selectSandboxProvider({ SANDBOX_PROVIDER: "docker" }),
		).rejects.toMatchObject({ code: "MISSING_CONFIG" });
	});

	test("requires both Modal credentials", async () => {
		await expect(
			selectSandboxProvider({
				SANDBOX_PROVIDER: "modal",
				MODAL_TOKEN_ID: "id",
			}),
		).rejects.toMatchObject({ code: "MISSING_CONFIG" });
	});

	test("builds the Modal provider from an injected client", async () => {
		const seen: Array<{
			appName: string;
			imageSetupCommands?: readonly string[];
		}> = [];
		const selected = await selectSandboxProvider(
			{
				SANDBOX_PROVIDER: "modal",
				MODAL_TOKEN_ID: "id",
				MODAL_TOKEN_SECRET: "secret",
				MODAL_APP_NAME: "isolate-test",
			},
			{
				createModalClient: async (env) => {
					seen.push({
						appName: env.appName,
						imageSetupCommands: env.imageSetupCommands,
					});
					return {
						async create() {
							return { id: "sb-1" };
						},
						async exec() {
							return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
						},
						async terminate() {},
					};
				},
			},
		);
		expect(selected.real).toBe(true);
		expect(selected.provider.name).toBe("modal");
		expect(seen).toHaveLength(1);
		expect(seen[0]?.appName).toBe("isolate-test");
		expect(seen[0]?.imageSetupCommands?.join(" ")).toContain("git");
	});

	test("MODAL_IMAGE_SETUP=off disables the setup layer", async () => {
		const seen: Array<readonly string[] | undefined> = [];
		await selectSandboxProvider(
			{
				SANDBOX_PROVIDER: "modal",
				MODAL_TOKEN_ID: "id",
				MODAL_TOKEN_SECRET: "secret",
				MODAL_IMAGE_SETUP: "off",
			},
			{
				createModalClient: async (env) => {
					seen.push(env.imageSetupCommands);
					return {
						async create() {
							return { id: "sb-1" };
						},
						async exec() {
							return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
						},
						async terminate() {},
					};
				},
			},
		);
		expect(seen).toEqual([undefined]);
	});
});

describe("inference provider selection", () => {
	test("none yields no factory", () => {
		expect(readInferenceProvider({})).toBe("none");
		expect(selectRuntimeFactory({})).toBeUndefined();
	});

	test("unknown and key-free Baseten selections fail closed", () => {
		expect(() =>
			selectRuntimeFactory({ INFERENCE_PROVIDER: "unknown-provider" }),
		).toThrow(/INFERENCE_PROVIDER/);
		expect(() =>
			selectRuntimeFactory({ INFERENCE_PROVIDER: "baseten" }),
		).toThrow(/BASETEN_API_KEY/);
	});

	test("a configured Baseten key yields a factory", () => {
		const factory = selectRuntimeFactory({
			INFERENCE_PROVIDER: "baseten",
			BASETEN_API_KEY: "test-key",
		});
		expect(typeof factory).toBe("function");
	});

	test("meta requires its key and yields a factory when present", () => {
		expect(() => selectRuntimeFactory({ INFERENCE_PROVIDER: "meta" })).toThrow(
			/META_API_KEY/,
		);
		const factory = selectRuntimeFactory({
			INFERENCE_PROVIDER: "meta",
			META_API_KEY: "test-meta-key",
		});
		expect(typeof factory).toBe("function");
	});

	test("openai requires its key, validates model id, and runs with injected transport", async () => {
		expect(() =>
			selectRuntimeFactory({ INFERENCE_PROVIDER: "openai" }),
		).toThrow(/OPENAI_API_KEY/);
		expect(() =>
			selectRuntimeFactory({
				INFERENCE_PROVIDER: "openai",
				OPENAI_API_KEY: "test-openai-key",
				OPENAI_MODEL_ID: "invalid/model",
			}),
		).toThrow(/OPENAI_MODEL_ID/);

		const fetchImpl = (async () =>
			Response.json({
				id: "chatcmpl-select",
				model: "gpt-4.1",
				choices: [
					{
						finish_reason: "stop",
						message: { role: "assistant", content: "selected ok" },
					},
				],
				usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
			})) as unknown as typeof fetch;

		const factory = selectRuntimeFactory(
			{
				INFERENCE_PROVIDER: "openai",
				OPENAI_API_KEY: "test-openai-key",
				OPENAI_MODEL_ID: "gpt-4.1",
			},
			undefined,
			{ fetchImpl },
		);
		expect(typeof factory).toBe("function");
		const runtime = factory?.({
			caps: { maxOutputTokensPerTurn: 64, maxTaskTokens: 256, maxSteps: 1 },
		});
		const context: TaskContext = {
			taskId: "11111111-1111-4111-8111-111111111111",
			organizationId: "22222222-2222-4222-8222-222222222222",
			goal: "hello",
			repoUrl: "https://example.invalid/repo.git",
			baseBranch: "main",
			isolatedBranch: "task/openai",
			fileOwnership: [],
			acceptanceCriteria: [],
			limits: {
				max_agent_turns: 1,
				max_repair_attempts: 0,
				max_duration_ms: 10_000,
			},
		};
		const text = await runtime?.runTurn({
			prompt: "hello",
			context,
			signal: new AbortController().signal,
		});
		expect(text).toBe("selected ok");

		const lunaFactory = selectRuntimeFactory(
			{
				INFERENCE_PROVIDER: "openai",
				OPENAI_API_KEY: "test-openai-key",
				OPENAI_MODEL_ID: "gpt-6-luna",
			},
			undefined,
			{ fetchImpl },
		);
		expect(typeof lunaFactory).toBe("function");
	});

	test("codex requires key, validates model id, and runs with injected T3 Code app-server transport", async () => {
		expect(() => selectRuntimeFactory({ INFERENCE_PROVIDER: "codex" })).toThrow(
			/CODEX_API_KEY or OPENAI_API_KEY/,
		);
		expect(() =>
			selectRuntimeFactory({
				INFERENCE_PROVIDER: "codex",
				CODEX_API_KEY: "test-codex-key",
				CODEX_MODEL_ID: "invalid/codex",
			}),
		).toThrow(/CODEX_MODEL_ID/);

		expect(
			typeof selectRuntimeFactory(
				{
					INFERENCE_PROVIDER: "codex",
					CODEX_API_KEY: "test-codex-key",
					CODEX_MODEL_ID: "gpt-6-luna",
				},
				undefined,
				{ spawnCodexAppServer: () => ({}) as never },
			),
		).toBe("function");

		const spawnCodexAppServer: CodexAppServerSpawnFn = () => {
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
								const msg = JSON.parse(line) as Record<string, unknown>;
								if (msg.method === "initialize")
									emit({ id: msg.id, result: {} });
								else if (msg.method === "account/login/start")
									emit({ id: msg.id, result: {} });
								else if (msg.method === "thread/start")
									emit({ id: msg.id, result: { thread: { id: "t-sel" } } });
								else if (msg.method === "turn/start") {
									emit({ id: msg.id, result: { turn: { id: "u-sel" } } });
									emit({
										method: "turn/completed",
										params: {
											threadId: "t-sel",
											turn: {
												id: "u-sel",
												status: "completed",
												items: [
													{
														type: "agentMessage",
														id: "a1",
														text: "codex selected ok",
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
			return { transport, isolatedWorkingDir: "/tmp/codex-select-empty" };
		};

		const factory = selectRuntimeFactory(
			{
				INFERENCE_PROVIDER: "codex",
				CODEX_API_KEY: "test-codex-key",
				CODEX_MODEL_ID: "5.3-spark",
			},
			undefined,
			{ spawnCodexAppServer },
		);
		expect(typeof factory).toBe("function");
		const runtime = factory?.({
			caps: { maxOutputTokensPerTurn: 64, maxTaskTokens: 256, maxSteps: 1 },
		});
		const context: TaskContext = {
			taskId: "11111111-1111-4111-8111-111111111111",
			organizationId: "22222222-2222-4222-8222-222222222222",
			goal: "hello",
			repoUrl: "https://example.invalid/repo.git",
			baseBranch: "main",
			isolatedBranch: "task/codex",
			fileOwnership: [],
			acceptanceCriteria: [],
			limits: {
				max_agent_turns: 1,
				max_repair_attempts: 0,
				max_duration_ms: 10_000,
			},
		};
		const text = await runtime?.runTurn({
			prompt: "hello",
			context,
			signal: new AbortController().signal,
		});
		expect(text).toBe("codex selected ok");
	});

	test("custom provider fails closed without id/registration and runs when registered", async () => {
		const registry = createByoAgentRegistry([
			{
				id: "reviewed-agent",
				name: "Reviewed Agent",
				async runTurn() {
					return {
						text: "custom selected",
						usage: { promptTokens: 5, completionTokens: 3 },
					};
				},
			},
		]);

		expect(() =>
			selectRuntimeFactory({ INFERENCE_PROVIDER: "custom" }, undefined, {
				customAgents: registry,
			}),
		).toThrow(/CUSTOM_AGENT_ID/);
		expect(() =>
			selectRuntimeFactory(
				{ INFERENCE_PROVIDER: "custom", CUSTOM_AGENT_ID: "unregistered" },
				undefined,
				{ customAgents: registry },
			),
		).toThrow(/CUSTOM_AGENT_ID/);

		const factory = selectRuntimeFactory(
			{ INFERENCE_PROVIDER: "custom", CUSTOM_AGENT_ID: "reviewed-agent" },
			undefined,
			{ customAgents: registry },
		);
		expect(typeof factory).toBe("function");
		const runtime = factory?.({});
		expect(runtime?.id).toBe("reviewed-agent");
	});

	test("createConfiguredWorkerComposition forwards customAgents when database is present", async () => {
		const registry = createByoAgentRegistry([
			{
				id: "worker-custom",
				name: "Worker Custom",
				async runTurn() {
					return { text: "ok" };
				},
			},
		]);
		const composed = await createConfiguredWorkerComposition(
			{ ...CONFIG, databaseUrl: "postgres://unused.invalid/db" },
			logger(),
			{
				INFERENCE_PROVIDER: "custom",
				CUSTOM_AGENT_ID: "worker-custom",
			},
			{
				createDb: () => ({}) as PgSql,
				customAgents: registry,
			},
		);
		expect(composed.inferenceProvider).toBe("custom");
		expect(typeof composed.overrides.createRuntime).toBe("function");
	});
});

describe("configured composition", () => {
	test("without a database it leaves every adapter unbound", async () => {
		const composition = await createConfiguredWorkerComposition(
			CONFIG,
			logger(),
			{},
		);
		expect(composition.overrides).toEqual({});
		expect(composition.queue).toBeUndefined();
	});

	test("with a database it binds the queue, usage sink and loader", async () => {
		const composition = await createConfiguredWorkerComposition(
			{ ...CONFIG, databaseUrl: "postgres://unused.invalid/db" },
			logger(),
			{},
			{ createDb: () => ({}) as PgSql },
		);
		expect(composition.queue).toBeDefined();
		expect(typeof composition.overrides.usageSink?.record).toBe("function");
		expect(typeof composition.overrides.loadTaskContext).toBe("function");
		// Wave 26: cumulative caps read task-wide spend from `usage_records`.
		expect(typeof composition.overrides.loadTaskUsage).toBe("function");
		expect(composition.overrides.lifecycle).toBeDefined();
		// Wave 11: large diffs are stored through the tenant-scoped blob table.
		expect(composition.overrides.blobStore).toBeDefined();
		expect(composition.overrides.provider).toBeUndefined();
		expect(composition.overrides.createRuntime).toBeUndefined();
		expect(composition.overrides.createWorkspaceGit).toBeUndefined();
		expect(composition.overrides.pushEnabled).toBe(false);
		expect(typeof composition.overrides.loadValidationPolicy).toBe("function");
		// Wave 9: the tool audit sink is bound with the database composition.
		expect(typeof composition.overrides.recordToolInvocation).toBe("function");
		// Wave 9: acceptance checks and the per-branch lock are bound with the DB.
		expect(typeof composition.overrides.loadAcceptanceChecks).toBe("function");
		expect(typeof composition.overrides.acquireBranchLock).toBe("function");
		expect(composition.overrides.pullRequest).toBeUndefined();
		expect(composition.githubAuth).toBe(false);
	});

	test("connector tools bind only with the device queue enabled", () => {
		const sql = {} as PgSql;
		expect(createConfiguredConnectorTools(sql, {})).toBeNull();
		expect(
			createConfiguredConnectorTools(sql, { DEVICE_GATEWAY_ENABLED: "false" }),
		).toBeNull();
		expect(
			createConfiguredConnectorTools(sql, { DEVICE_GATEWAY_ENABLED: "1" }),
		).toBeNull();

		const binding = createConfiguredConnectorTools(sql, {
			DEVICE_GATEWAY_ENABLED: " true ",
		});
		expect(binding).not.toBeNull();
		expect(Object.keys(binding?.implementations ?? {})).toHaveLength(31);
		expect(binding?.riskFor["sentry.list_issues"]).toBe("read_only");
		expect(binding?.riskFor["pagerduty.acknowledge"]).toBe("scoped_write");
	});

	test("the tool audit writer stores only the argument digest", async () => {
		const inserts: unknown[][] = [];
		const sql = {
			async unsafe(_query: string, params: unknown[]) {
				inserts.push(params);
				return [
					{
						id: "ti_1",
						organization_id: params[0],
						task_id: params[1],
						workflow_run_id: params[2],
						tool_name: params[3],
						arguments_redacted: params[4],
						decision: params[5],
						denial_reason: params[6],
						duration_ms: params[7],
						created_at: new Date(),
					},
				];
			},
		} as unknown as PgSql;
		const record = createToolInvocationRecorder(sql);
		await record({
			organizationId: "11111111-1111-4111-8111-111111111111" as OrganizationId,
			taskId: "3f0a2c7e-8b1d-4c2a-9e5f-6a7b8c9d0e1f" as TaskId,
			workflowRunId: null,
			toolName: "repo.write_file",
			outcome: "denied",
			denialReason: "POLICY_DENIED",
			argumentsSha256: "c".repeat(64),
			durationMs: 7,
		});

		expect(inserts).toHaveLength(1);
		const params = inserts[0] ?? [];
		expect(params[3]).toBe("repo.write_file");
		expect(params[4]).toBe(JSON.stringify({ sha256: "c".repeat(64) }));
		expect(params[5]).toBe("denied");
		expect(params[6]).toBe("POLICY_DENIED");
		expect(params[7]).toBe(7);
		// No tool argument content can reach the row.
		expect(JSON.stringify(params)).not.toContain("fileContent");
	});
});

async function privateKeyPem(): Promise<string> {
	const pair = await crypto.subtle.generateKey(
		{
			name: "RSASSA-PKCS1-v1_5",
			modulusLength: 2048,
			publicExponent: new Uint8Array([1, 0, 1]),
			hash: "SHA-256",
		},
		true,
		["sign", "verify"],
	);
	const der = await crypto.subtle.exportKey("pkcs8", pair.privateKey);
	const body = Buffer.from(der).toString("base64");
	return `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----`;
}

describe("GitHub App credential wiring", () => {
	test("absent GitHub config yields no broker", () => {
		expect(selectGitHubTokenProvider({})).toBeNull();
	});

	test("partial GitHub config fails closed", () => {
		expect(() =>
			selectGitHubTokenProvider({
				GITHUB_APP_ID: "1",
			}),
		).toThrow(/GITHUB_APP_ID/);
	});

	test("full GitHub config builds a broker without a network call", async () => {
		const provider = selectGitHubTokenProvider({
			GITHUB_APP_ID: "1",
			GITHUB_APP_INSTALLATION_ID: "2",
			GITHUB_APP_PRIVATE_KEY: await privateKeyPem(),
		});
		expect(provider).not.toBeNull();
		expect(typeof provider?.getInstallationToken).toBe("function");
	});

	test("a key file path replaces an unquoted multiline .env value", async () => {
		const directory = mkdtempSync(join(tmpdir(), "isolate-key-"));
		const keyPath = join(directory, "app.pkcs8.pem");
		try {
			writeFileSync(keyPath, await privateKeyPem(), "utf8");
			const provider = selectGitHubTokenProvider({
				GITHUB_APP_ID: "1",
				GITHUB_APP_INSTALLATION_ID: "2",
				// Simulates dotenv truncating an unquoted multiline value at line 1.
				GITHUB_APP_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----",
				GITHUB_APP_PRIVATE_KEY_PATH: keyPath,
			});
			expect(provider).not.toBeNull();
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	test("an incomplete inline key without a path fails closed", () => {
		expect(() =>
			selectGitHubTokenProvider({
				GITHUB_APP_ID: "1",
				GITHUB_APP_INSTALLATION_ID: "2",
				GITHUB_APP_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----",
			}),
		).toThrow(/incomplete/);
	});

	test("an unreadable key file path fails closed", () => {
		expect(() =>
			selectGitHubTokenProvider({
				GITHUB_APP_ID: "1",
				GITHUB_APP_INSTALLATION_ID: "2",
				GITHUB_APP_PRIVATE_KEY_PATH: join(tmpdir(), "missing-isolate-key.pem"),
			}),
		).toThrow(/could not be read/);
	});

	test("sandbox env carries the credential through GIT_CONFIG, never the URL", async () => {
		const seen: string[] = [];
		const resolver = createSandboxEnvResolver({
			async getInstallationToken(request) {
				seen.push(request.repositoryFullName);
				return {
					token: "installation-token",
					expiresAt: "2099-01-01T00:00:00Z",
				};
			},
		});
		const env = await resolver({
			organizationId: "00000000-0000-4000-8000-000000000001",
			taskId: "00000000-0000-4000-8000-000000000002",
			repoUrl: "https://github.com/acme/widgets.git",
		});
		expect(seen).toEqual(["acme/widgets"]);
		expect(env.GIT_CONFIG_COUNT).toBe("1");
		expect(env.GIT_CONFIG_KEY_0).toBe("http.https://github.com/.extraheader");
		expect(env.GIT_CONFIG_VALUE_0).toBe(
			`Authorization: Basic ${Buffer.from("x-access-token:installation-token").toString("base64")}`,
		);
		expect(env.GIT_TERMINAL_PROMPT).toBe("0");
		expect(JSON.stringify(env)).not.toContain("acme/widgets");
	});

	test("repository URL parsing rejects userinfo, other hosts and query strings", () => {
		expect(parseGitHubFullName("https://github.com/acme/widgets.git")).toBe(
			"acme/widgets",
		);
		for (const bad of [
			"https://user:pass@github.com/acme/widgets.git",
			"https://gitlab.com/acme/widgets.git",
			"https://github.com/acme/widgets.git?token=x",
			"http://github.com/acme/widgets.git",
			"https://github.com/acme",
		]) {
			expect(() => parseGitHubFullName(bad)).toThrow(/repository URL/);
		}
	});

	test("GitHub credentials are only bound to a real sandbox", async () => {
		const githubEnv = {
			GITHUB_APP_ID: "1",
			GITHUB_APP_INSTALLATION_ID: "2",
			GITHUB_APP_PRIVATE_KEY: await privateKeyPem(),
		};
		const withoutSandbox = await createConfiguredWorkerComposition(
			{ ...CONFIG, databaseUrl: "postgres://unused.invalid/db" },
			logger(),
			githubEnv,
			{ createDb: () => ({}) as PgSql },
		);
		expect(withoutSandbox.githubAuth).toBe(true);
		expect(withoutSandbox.overrides.resolveSandboxEnv).toBeUndefined();
		expect(withoutSandbox.overrides.pushEnabled).toBe(false);
		expect(withoutSandbox.overrides.pullRequest).toBeUndefined();

		const withSandbox = await createConfiguredWorkerComposition(
			{ ...CONFIG, databaseUrl: "postgres://unused.invalid/db" },
			logger(),
			{
				...githubEnv,
				SANDBOX_PROVIDER: "modal",
				MODAL_TOKEN_ID: "id",
				MODAL_TOKEN_SECRET: "secret",
			},
			{
				createDb: () => ({}) as PgSql,
				createModalClient: async () => ({
					async create() {
						return { id: "sb-1" };
					},
					async exec() {
						return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
					},
					async terminate() {},
				}),
			},
		);
		expect(typeof withSandbox.overrides.resolveSandboxEnv).toBe("function");
		expect(typeof withSandbox.overrides.createWorkspaceGit).toBe("function");
		expect(withSandbox.overrides.pushEnabled).toBe(true);
		expect(typeof withSandbox.overrides.pullRequest?.loadTaskState).toBe(
			"function",
		);
		expect(
			typeof withSandbox.overrides.pullRequest?.loadPullRequestTarget,
		).toBe("function");
		expect(typeof withSandbox.overrides.pullRequest?.recordPullRequest).toBe(
			"function",
		);
		expect(typeof withSandbox.overrides.pullRequest?.createPullRequest).toBe(
			"function",
		);
	});
});

describe("wave-13 incident context seam", () => {
	const ORG = "11111111-1111-4111-8111-111111111111" as OrganizationId;
	const OTHER_ORG = "22222222-2222-4222-8222-222222222222" as OrganizationId;
	const TASK = "3f0a2c7e-8b1d-4c2a-9e5f-6a7b8c9d0e1f" as TaskId;

	function incidentTask(
		overrides: Record<string, unknown> = {},
	): Pick<TaskRepository, "get"> {
		return {
			get: async () =>
				({
					id: TASK,
					organization_id: ORG,
					incident_fingerprint: "github:acme/widget:ci:main",
					...overrides,
				}) as unknown as TaskRow,
		};
	}

	function countingTokenProvider(counter: { calls: number }) {
		return {
			getInstallationToken: async () => {
				counter.calls += 1;
				return { token: "test-token" };
			},
		} as unknown as Parameters<typeof createIncidentContextBundleLoader>[0];
	}

	test("ordinary, foreign and missing tasks never mint a token or read GitHub", async () => {
		const counter = { calls: 0 };
		const input = {
			organizationId: ORG,
			taskId: TASK,
			repositoryFullName: "acme/widget",
			ref: "task/x",
		};

		const ordinary = createIncidentContextBundleLoader(
			countingTokenProvider(counter),
			incidentTask({ incident_fingerprint: null }),
		);
		expect(await ordinary(input)).toBeNull();

		const foreign = createIncidentContextBundleLoader(
			countingTokenProvider(counter),
			incidentTask(),
		);
		expect(await foreign({ ...input, organizationId: OTHER_ORG })).toBeNull();

		const missing = createIncidentContextBundleLoader(
			countingTokenProvider(counter),
			{ get: async () => null },
		);
		expect(await missing(input)).toBeNull();
		expect(counter.calls).toBe(0);
	});

	test("a fingerprint with a malformed repository fails before any token call", async () => {
		const counter = { calls: 0 };
		const loader = createIncidentContextBundleLoader(
			countingTokenProvider(counter),
			incidentTask(),
		);
		await expect(
			loader({
				organizationId: ORG,
				taskId: TASK,
				repositoryFullName: "not-a-repository",
				ref: "task/x",
			}),
		).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
		expect(counter.calls).toBe(0);
	});

	test("the configured composition binds the seam only with a GitHub broker", async () => {
		const withoutGitHub = await createConfiguredWorkerComposition(
			{ ...CONFIG, databaseUrl: "postgres://unused.invalid/db" },
			logger(),
			{},
			{ createDb: () => ({}) as PgSql },
		);
		expect(withoutGitHub.overrides.loadContextBundle).toBeUndefined();

		const withGitHub = await createConfiguredWorkerComposition(
			{ ...CONFIG, databaseUrl: "postgres://unused.invalid/db" },
			logger(),
			{
				GITHUB_APP_ID: "1",
				GITHUB_APP_INSTALLATION_ID: "2",
				GITHUB_APP_PRIVATE_KEY: await privateKeyPem(),
			},
			{ createDb: () => ({}) as PgSql },
		);
		expect(withoutGitHub.githubAuth).toBe(false);
		expect(withGitHub.githubAuth).toBe(true);
		expect(typeof withGitHub.overrides.loadContextBundle).toBe("function");
	});

	test("wave 19 binds the routed loader when only the device gateway is enabled", async () => {
		const composed = await createConfiguredWorkerComposition(
			{ ...CONFIG, databaseUrl: "postgres://unused.invalid/db" },
			logger(),
			{ DEVICE_GATEWAY_ENABLED: "true" },
			{ createDb: () => ({}) as PgSql },
		);
		expect(composed.githubAuth).toBe(false);
		expect(typeof composed.overrides.loadContextBundle).toBe("function");
		expect(composed.connectorCallReaper).toBeDefined();
	});

	test("wave 19 keeps one routed loader when both readers are configured", async () => {
		const composed = await createConfiguredWorkerComposition(
			{ ...CONFIG, databaseUrl: "postgres://unused.invalid/db" },
			logger(),
			{
				DEVICE_GATEWAY_ENABLED: "true",
				GITHUB_APP_ID: "1",
				GITHUB_APP_INSTALLATION_ID: "2",
				GITHUB_APP_PRIVATE_KEY: await privateKeyPem(),
			},
			{ createDb: () => ({}) as PgSql },
		);
		expect(composed.githubAuth).toBe(true);
		expect(typeof composed.overrides.loadContextBundle).toBe("function");
	});
});

describe("wave-28 connector context skip timeline", () => {
	const ORG = "11111111-1111-4111-8111-111111111111" as OrganizationId;
	const OTHER_ORG = "22222222-2222-4222-8222-222222222222" as OrganizationId;
	const TASK = "3f0a2c7e-8b1d-4c2a-9e5f-6a7b8c9d0e1f" as TaskId;

	/**
	 * Minimal SQL seam: task read by id, device list by organization, and the
	 * run-event insert. Any other statement fails loudly, so the test cannot
	 * silently pass on a path it did not intend to exercise.
	 */
	function fakeSql(inserts: unknown[][]) {
		const taskRow = {
			id: TASK,
			organization_id: ORG,
			incident_fingerprint: "sentry:acme:web:42",
			budget_limits: null,
			acceptance_checks: null,
			file_ownership: null,
			created_at: new Date(0),
			updated_at: new Date(0),
		};
		return {
			async unsafe(text: string, params: readonly unknown[]) {
				if (params.length === 6 && params[3] === "connector.context_skipped") {
					inserts.push([...params]);
					return [{ id: "evt-1" }];
				}
				if (params.length === 1 && params[0] === TASK) return [taskRow];
				if (params.length === 1 && params[0] === ORG) return [];
				throw new Error(`unexpected query: ${text}`);
			},
		} as unknown as PgSql;
	}

	test("builds a bounded skip event with no evidence text", async () => {
		const events: LifecycleEventInput[] = [];
		const sink = createConnectorContextSkipSink({
			async event(input) {
				events.push(input);
			},
		});

		await sink({
			organizationId: ORG,
			taskId: TASK,
			source: "kubernetes",
			reason: "call_timeout",
		});

		expect(events).toEqual([
			{
				organizationId: ORG,
				taskId: TASK,
				workflowRunId: null,
				type: "connector.context_skipped",
				actor: "worker",
				data: { source: "kubernetes", reason: "call_timeout" },
			},
		]);
	});

	test("a skipped connector read is written to the run timeline", async () => {
		const inserts: unknown[][] = [];
		const composed = await createConfiguredWorkerComposition(
			{ ...CONFIG, databaseUrl: "postgres://unused.invalid/db" },
			logger(),
			{ DEVICE_GATEWAY_ENABLED: "true" },
			{ createDb: () => fakeSql(inserts) },
		);
		const load = composed.overrides.loadContextBundle;
		if (load === undefined) throw new Error("routed loader not bound");

		const bundle = await load({
			organizationId: ORG,
			taskId: TASK,
			repositoryFullName: "acme/widget",
			ref: "main",
		});

		expect(bundle).toBeNull();
		// No device row for the organization: the broker fails closed and the
		// loader reports that reason instead of staying silent.
		expect(inserts).toEqual([
			[
				ORG,
				TASK,
				null,
				"connector.context_skipped",
				"worker",
				JSON.stringify({ source: "sentry", reason: "broker_failed" }),
			],
		]);
	});

	test("a foreign organization never reads a device or writes a skip", async () => {
		const inserts: unknown[][] = [];
		const composed = await createConfiguredWorkerComposition(
			{ ...CONFIG, databaseUrl: "postgres://unused.invalid/db" },
			logger(),
			{ DEVICE_GATEWAY_ENABLED: "true" },
			{ createDb: () => fakeSql(inserts) },
		);
		const load = composed.overrides.loadContextBundle;
		if (load === undefined) throw new Error("routed loader not bound");

		const bundle = await load({
			organizationId: OTHER_ORG,
			taskId: TASK,
			repositoryFullName: "acme/widget",
			ref: "main",
		});

		expect(bundle).toBeNull();
		expect(inserts).toEqual([]);
	});
});

describe("wave 23 per-organization GitHub installation", () => {
	const ORG_A = asOrganizationId("11111111-1111-4111-8111-111111111111");
	const ORG_B = asOrganizationId("22222222-2222-4222-8222-222222222222");

	test("an active tenant installation wins over the legacy fallback", async () => {
		const installations = new InMemoryGitHubInstallationRepository();
		await installations.upsert({
			organizationId: ORG_A,
			installationId: "123",
			accountLogin: "acme",
			accountType: "Organization",
			repositorySelection: "selected",
		});
		expect(
			await resolveGitHubInstallationIdForOrganization({
				organizationId: ORG_A,
				installations,
				fallbackInstallationId: "999",
			}),
		).toBe("123");
	});

	test("falls back only when no active tenant installation exists", async () => {
		const installations = new InMemoryGitHubInstallationRepository();
		expect(
			await resolveGitHubInstallationIdForOrganization({
				organizationId: ORG_B,
				installations,
				fallbackInstallationId: "999",
			}),
		).toBe("999");
		expect(
			await resolveGitHubInstallationIdForOrganization({
				organizationId: ORG_B,
				installations: null,
				fallbackInstallationId: "999",
			}),
		).toBe("999");
		await installations.upsert({
			organizationId: ORG_B,
			installationId: "456",
			accountLogin: "acme",
			accountType: "Organization",
			repositorySelection: "all",
		});
		await installations.revoke(ORG_B, "456");
		expect(
			await resolveGitHubInstallationIdForOrganization({
				organizationId: ORG_B,
				installations,
				fallbackInstallationId: "999",
			}),
		).toBe("999");
	});

	test("fails closed without borrowing a fallback on a database error", async () => {
		const broken = {
			async findActiveByOrganization() {
				throw new Error("database unavailable");
			},
		};
		expect(
			await resolveGitHubInstallationIdForOrganization({
				organizationId: ORG_A,
				installations: broken,
				fallbackInstallationId: "999",
			}),
		).toBeNull();
	});

	test("rejects invalid organizations and malformed fallbacks", async () => {
		for (const organizationId of ["", "   "]) {
			expect(
				await resolveGitHubInstallationIdForOrganization({
					organizationId: organizationId as OrganizationId,
					installations: null,
					fallbackInstallationId: "999",
				}),
			).toBeNull();
		}
		for (const fallbackInstallationId of [
			"0",
			"-1",
			"12ab",
			"1".repeat(21),
			null,
		]) {
			expect(
				await resolveGitHubInstallationIdForOrganization({
					organizationId: ORG_A,
					installations: null,
					fallbackInstallationId,
				}),
			).toBeNull();
		}
	});

	test("App credentials no longer require a deployment-bound installation id", async () => {
		const credentials = selectGitHubAppCredentials({
			GITHUB_APP_ID: "1",
			GITHUB_APP_PRIVATE_KEY: await privateKeyPem(),
		});
		expect(credentials).toMatchObject({ appId: "1", installationId: null });

		// Boot with credentials but no installation id: no network call is made,
		// and the GitHub seams are bound so a tenant row can be resolved later.
		const composed = await createConfiguredWorkerComposition(
			{ ...CONFIG, databaseUrl: "postgres://unused.invalid/db" },
			logger(),
			{
				GITHUB_APP_ID: "1",
				GITHUB_APP_PRIVATE_KEY: await privateKeyPem(),
			},
			{ createDb: () => ({}) as PgSql },
		);
		expect(composed.githubAuth).toBe(true);
		expect(typeof composed.overrides.loadContextBundle).toBe("function");
		expect(composed.overrides.resolveSandboxEnv).toBeUndefined();
	});

	test("partial App credentials still fail closed", () => {
		expect(() =>
			selectGitHubAppCredentials({ GITHUB_APP_INSTALLATION_ID: "2" }),
		).toThrow(/GITHUB_APP_ID/);
		expect(() =>
			selectGitHubAppCredentials({
				GITHUB_APP_ID: "1",
				GITHUB_APP_PRIVATE_KEY: "-----BEGIN PRIVATE KEY-----",
			}),
		).toThrow(/incomplete/);
	});
});

describe("wave-8 review reads", () => {
	const ORG = "11111111-1111-4111-8111-111111111111" as OrganizationId;
	const OTHER_ORG = "22222222-2222-4222-8222-222222222222" as OrganizationId;
	const TASK = "3f0a2c7e-8b1d-4c2a-9e5f-6a7b8c9d0e1f" as TaskId;
	const TARGET = {
		repositoryFullName: "acme/widget",
		headBranch: "task/abc",
		baseBranch: "main",
		headSha: "a".repeat(40),
	};

	function taskRow(overrides: Record<string, unknown> = {}): TaskRow {
		return {
			id: TASK,
			organization_id: ORG,
			repository_id: "repo_1",
			status: "executing",
			pull_request_number: 12,
			pull_request_url: "https://github.com/acme/widget/pull/12",
			...overrides,
		} as unknown as TaskRow;
	}

	function repositoryRow(
		overrides: Record<string, unknown> = {},
	): RepositoryRow {
		return {
			id: "repo_1",
			organization_id: ORG,
			provider: "github",
			external_full_name: "acme/widget",
			default_branch: "main",
			validation_command: "bun test",
			validation_timeout_ms: 30_000,
			created_at: new Date(),
			...overrides,
		} as unknown as RepositoryRow;
	}

	function runEvent(overrides: Record<string, unknown> = {}): RunEventRow {
		return {
			id: "evt_1",
			task_id: TASK,
			workflow_run_id: null,
			type: "approval.requested",
			actor: "worker",
			data: {},
			occurred_at: new Date(),
			...overrides,
		} as unknown as RunEventRow;
	}

	test("validation policy reads task → repository under one tenant", async () => {
		const tasks: Pick<TaskRepository, "get"> = { get: async () => taskRow() };
		const repositories: Pick<RepositoryRepository, "get"> = {
			get: async () => repositoryRow(),
		};

		expect(
			await loadValidationPolicyForTask(tasks, repositories, {
				organizationId: ORG,
				taskId: TASK,
			}),
		).toEqual({ command: "bun test", timeoutMs: 30_000 });

		// Foreign organization is indistinguishable from an absent task.
		expect(
			await loadValidationPolicyForTask(tasks, repositories, {
				organizationId: OTHER_ORG,
				taskId: TASK,
			}),
		).toBeNull();

		const noCommand: Pick<RepositoryRepository, "get"> = {
			get: async () => repositoryRow({ validation_command: null }),
		};
		expect(
			await loadValidationPolicyForTask(tasks, noCommand, {
				organizationId: ORG,
				taskId: TASK,
			}),
		).toBeNull();
	});

	test("the PR target is the latest valid github.create_pull_request event", async () => {
		const olderPush = runEvent({
			id: "evt_1",
			data: { action: "git.push_branch", payloadSha256: "b".repeat(64) },
		});
		const prEvent = runEvent({
			id: "evt_2",
			data: {
				action: "github.create_pull_request",
				payload: TARGET,
				payloadSha256: "c".repeat(64),
			},
		});
		const runEvents = { listByTask: async () => [olderPush, prEvent] };

		expect(
			await loadPullRequestTargetFromEvents(runEvents, {
				organizationId: ORG,
				taskId: TASK,
			}),
		).toEqual(TARGET);

		// A malformed latest PR event fails closed; it never falls back to an
		// older approval.
		const malformed = runEvent({
			id: "evt_3",
			data: {
				action: "github.create_pull_request",
				payload: { ...TARGET, token: "ghs_secret" },
			},
		});
		expect(
			await loadPullRequestTargetFromEvents(
				{ listByTask: async () => [prEvent, malformed] },
				{ organizationId: ORG, taskId: TASK },
			),
		).toBeNull();

		// No PR approval at all.
		expect(
			await loadPullRequestTargetFromEvents(
				{ listByTask: async () => [olderPush] },
				{ organizationId: ORG, taskId: TASK },
			),
		).toBeNull();
	});

	test("the PR task snapshot is tenant-scoped", async () => {
		const tasks: Pick<TaskRepository, "get"> = { get: async () => taskRow() };
		expect(
			await loadPullRequestTaskState(tasks, {
				organizationId: ORG,
				taskId: TASK,
			}),
		).toEqual({
			status: "executing",
			pullRequestNumber: 12,
			pullRequestUrl: "https://github.com/acme/widget/pull/12",
		});
		expect(
			await loadPullRequestTaskState(tasks, {
				organizationId: OTHER_ORG,
				taskId: TASK,
			}),
		).toBeNull();
	});
});

describe("wave-11 price table and run summary", () => {
	const TABLE = {
		models: [
			{
				modelId: "meta-llama/test-model",
				promptTokenUsdPerMillion: 0.27,
				completionTokenUsdPerMillion: 0.85,
			},
		],
		sandbox: { cpuSecondUsd: 0.00005, gibSecondUsd: 0.00001 },
	};

	const ORG = "11111111-1111-4111-8111-111111111111" as OrganizationId;
	const OTHER_ORG = "22222222-2222-4222-8222-222222222222" as OrganizationId;
	const TASK = "3f0a2c7e-8b1d-4c2a-9e5f-6a7b8c9d0e1f" as TaskId;

	test("a valid COST_PRICE_TABLE is parsed at boot and injected", async () => {
		const composition = await createConfiguredWorkerComposition(
			{ ...CONFIG, databaseUrl: "postgres://unused.invalid/db" },
			logger(),
			{ COST_PRICE_TABLE: JSON.stringify(TABLE) },
			{ createDb: () => ({}) as PgSql },
		);
		expect(composition.overrides.priceTable).toEqual(TABLE);
		expect(typeof composition.summarizeTask).toBe("function");
	});

	test("an absent table leaves cost unknown and never fails boot", async () => {
		const composition = await createConfiguredWorkerComposition(
			{ ...CONFIG, databaseUrl: "postgres://unused.invalid/db" },
			logger(),
			{},
			{ createDb: () => ({}) as PgSql },
		);
		expect(composition.overrides.priceTable).toBeNull();
	});

	test("a malformed table fails boot with a bounded code", async () => {
		await expect(
			createConfiguredWorkerComposition(
				{ ...CONFIG, databaseUrl: "postgres://unused.invalid/db" },
				logger(),
				{ COST_PRICE_TABLE: '{"models": [' },
				{ createDb: () => ({}) as PgSql },
			),
		).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
	});

	test("summarizeTask reads usage, attempts and artifacts under one tenant", async () => {
		const reader = createRunSummaryReader({
			tasks: {
				get: async () =>
					({
						id: TASK,
						organization_id: ORG,
						status: "review_ready",
						pull_request_number: 4,
						pull_request_url: "https://github.com/acme/widget/pull/4",
					}) as unknown as TaskRow,
			},
			usage: {
				sumByTask: async () => ({
					promptTokens: 120,
					completionTokens: 30,
					totalTokens: 150,
					costUsd: "0.000042",
				}),
			},
			attempts: {
				listByTask: async () =>
					[
						{
							id: "attempt_1",
							task_id: TASK,
							workflow_run_id: null,
							attempt_index: 1,
							started_at: new Date(0),
							finished_at: new Date(1000),
							outcome: {
								status: "review_ready",
								sandboxSeconds: 42,
								validation: { status: "passed" },
							},
						},
					] as unknown as TaskAttemptRow[],
			},
			artifacts: {
				listByTask: async () =>
					[{ id: "a1" }, { id: "a2" }] as unknown as ArtifactRow[],
			},
		});

		expect(await reader({ organizationId: ORG, taskId: TASK })).toEqual({
			taskId: TASK,
			status: "review_ready",
			promptTokens: 120,
			completionTokens: 30,
			sandboxSeconds: 42,
			costUsd: 0.000042,
			attempts: 1,
			artifacts: 2,
			validation: "passed",
			pullRequest: {
				number: 4,
				url: "https://github.com/acme/widget/pull/4",
			},
		});

		// A foreign organization is indistinguishable from an absent task.
		expect(
			await reader({ organizationId: OTHER_ORG, taskId: TASK }),
		).toBeNull();
	});

	test("task usage loader returns task-wide tokens and parses exact cost", async () => {
		const seen: TaskId[] = [];
		const load = createTaskUsageLoader({
			tasks: {
				get: async (taskId) =>
					({
						id: taskId,
						organization_id: ORG,
					}) as unknown as TaskRow,
			},
			usage: {
				sumByTask: async (taskId) => {
					seen.push(taskId);
					return {
						promptTokens: 120,
						completionTokens: 30,
						totalTokens: 150,
						costUsd: "1.250042",
					};
				},
			},
		});
		expect(await load({ organizationId: ORG, taskId: TASK })).toEqual({
			tokens: 150,
			costUsd: 1.250042,
		});
		expect(seen).toEqual([TASK]);

		// A foreign task is never read: `sumByTask` is keyed by task id only.
		expect(await load({ organizationId: OTHER_ORG, taskId: TASK })).toBeNull();
		expect(seen).toEqual([TASK]);
	});

	test("task usage loader treats a null or malformed cost as zero", async () => {
		const loadWith = (costUsd: string | null) =>
			createTaskUsageLoader({
				tasks: {
					get: async (taskId) =>
						({ id: taskId, organization_id: ORG }) as unknown as TaskRow,
				},
				usage: {
					sumByTask: async () => ({
						promptTokens: 0,
						completionTokens: 0,
						totalTokens: 0,
						costUsd,
					}),
				},
			});
		expect(await loadWith(null)({ organizationId: ORG, taskId: TASK })).toEqual(
			{
				tokens: 0,
				costUsd: 0,
			},
		);
		expect(
			await loadWith("not-a-decimal")({
				organizationId: ORG,
				taskId: TASK,
			}),
		).toEqual({ tokens: 0, costUsd: 0 });
	});
});
