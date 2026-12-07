import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
	type ArtifactRepository,
	type ConnectorCallRepository,
	createDb,
	type GitHubInstallationRepository,
	type PgSql,
	PostgresArtifactRepository,
	PostgresAuditRepository,
	PostgresBlobStore,
	PostgresBranchLockRepository,
	PostgresConnectorCallRepository,
	PostgresConnectorCredentialRepository,
	PostgresConnectorDeviceRepository,
	PostgresExecutionLifecycle,
	PostgresGitHubInstallationRepository,
	PostgresIncidentRepository,
	PostgresQueueRepository,
	PostgresRepositoryRepository,
	PostgresRunEventRepository,
	PostgresTaskAttemptRepository,
	PostgresTaskContextRepository,
	PostgresTaskRepository,
	PostgresToolInvocationRepository,
	PostgresUsageRepository,
	type RepositoryRepository,
	type RunEventRepository,
	type TaskAttemptRepository,
	type TaskRepository,
	type UsageRepository,
} from "@isolate/db";
import {
	createConnectorDeviceBroker,
	createGitHubAppTokenProvider,
	createNullDeviceProxyFactory,
	createPullRequestForTask,
	fetchGitHubIncidentContext,
	type GitHubTokenProvider,
} from "@isolate/integrations";
import {
	BASETEN_PROVIDER_ID,
	type ByoAgentRegistry,
	CODEX_PROVIDER_ID,
	CONNECTOR_TOOL_RISKS,
	type CodexAppServerSpawnFn,
	type CodingAgentRuntimeFactory,
	META_PROVIDER_ID,
	OPENAI_PROVIDER_ID,
	type SandboxToolBackend,
} from "@isolate/mastra";
import {
	createModalSandboxClient,
	createTaskWorkspaceGit,
	DEFAULT_MODAL_IMAGE_SETUP,
	ModalSandboxProvider,
	NullProvider,
	type SandboxProvider,
} from "@isolate/sandbox";
import {
	type ContextBundle,
	createLoggerTraceSink,
	createMultiTraceSink,
	createOtlpTraceSink,
	type ExecutionLifecycle,
	type Logger,
	type OrganizationId,
	PlatformError,
	type RepositoryId,
	type RunSummary,
	type TaskId,
	type TaskStatus,
	type TraceSink,
	type UsageSink,
} from "@isolate/shared";
import type { WorkerCompositionOverrides } from "./composition";
import type { WorkerConfig } from "./config";
import {
	type ConnectorContextSkipObserver,
	createConnectorContextLoader,
	createRoutedContextLoader,
} from "./connector-context";
import { createConnectorToolImplementations } from "./connector-tools";
import type { QueueLike } from "./contracts";
import type {
	CreatePullRequestSeam,
	PullRequestTaskState,
} from "./create-pull-request-handler";
import { loadCostPriceTable } from "./pricing";
import {
	PULL_REQUEST_APPROVAL_ACTION,
	type PullRequestTarget,
	parseGitHubFullName,
	parsePullRequestApprovalEventData,
} from "./pull-request-approval";
import { buildRunSummary } from "./run-summary";
import {
	type CodexRuntimeFactoryOptions,
	type ConnectorToolBinding,
	createBasetenRuntimeFactory,
	createCodexRuntimeFactory,
	createCustomAgentRuntimeFactory,
	createMetaRuntimeFactory,
	createOpenAIAgentRuntimeFactory,
	type OpenAIRuntimeFactoryOptions,
} from "./runtime-factory";
import {
	createSandboxToolBackend,
	createWorkspaceToolPolicy,
} from "./sandbox-tool-backend";
import { createTaskContextLoader } from "./task-context";

export { parseGitHubFullName } from "./pull-request-approval";

/**
 * Production composition for the worker (wave 6).
 *
 * Offline defaults stay in `composition.ts`. This module binds the real
 * database queue, usage sink and task-context loader, plus the opted-in
 * providers:
 * - `SANDBOX_PROVIDER=modal` builds the lazy Modal client (no network at boot)
 *   and the per-job sandbox tool backend;
 * - `INFERENCE_PROVIDER=baseten` builds the Mastra runtime factory.
 *
 * Every provider selection fails closed with `MISSING_CONFIG`; nothing falls
 * back to a local process, a different provider, or a key-free path.
 */

export const DEFAULT_WORKER_SANDBOX_ROOT = "/tmp";
export const DEFAULT_MODAL_APP_NAME = "isolate-platform";

export type ConfiguredWorkerComposition = {
	/** Durable queue when a database is configured; otherwise the loop stays unavailable. */
	queue?: QueueLike;
	overrides: WorkerCompositionOverrides;
	providerName: string;
	inferenceProvider: string;
	/** True when a GitHub App broker is configured (no token is exposed). */
	githubAuth: boolean;
	/**
	 * Wave 11 tenant-scoped run summary reader (`usage_records` +
	 * `task_attempts` + `artifacts`). Bound whenever a database exists; the
	 * control plane wires its API consumer later.
	 */
	summarizeTask?: RunSummaryReader;
	/** Periodic connector-call expiry sweep; present only with the device gateway. */
	connectorCallReaper?: { stop(): void };
};

/** One bounded sweep per interval; failures are logged and retried next tick. */
export function createConnectorCallReaper(
	calls: Pick<ConnectorCallRepository, "expireStale">,
	logger: Logger,
	intervalMs = 60_000,
): { stop(): void } {
	const timer = setInterval(() => {
		void calls.expireStale(new Date()).catch(() => {
			logger.warn("connector call reaper failed");
		});
	}, intervalMs);
	// Never keep the process alive for the reaper alone.
	(timer as { unref?: () => void }).unref?.();
	let stopped = false;
	return {
		stop() {
			if (stopped) return;
			stopped = true;
			clearInterval(timer);
		},
	};
}

export type CompositionDependencies = {
	createDb?: (databaseUrl: string) => PgSql;
	createModalClient?: typeof createModalSandboxClient;
	/** Operator-registered BYO agent adapters for `INFERENCE_PROVIDER=custom`. */
	customAgents?: ByoAgentRegistry;
};

function usageSinkFor(repository: PostgresUsageRepository): UsageSink {
	return {
		async record(input) {
			await repository.record(input);
		},
	};
}

/** Tenant-scoped per-task rollup read; `null` for a missing/foreign task. */
export type RunSummaryReader = (input: {
	organizationId: OrganizationId;
	taskId: TaskId;
}) => Promise<RunSummary | null>;

/**
 * Binds `buildRunSummary` to the Postgres reads that are already part of the
 * worker composition. The task read is the tenant gate: a foreign or missing
 * task is indistinguishable from absent (`null`). Usage uses the existing
 * exact-decimal aggregate (`sumByTask`), so the summary never re-sums floats.
 */
export function createRunSummaryReader(deps: {
	tasks: Pick<TaskRepository, "get">;
	usage: Pick<UsageRepository, "sumByTask">;
	attempts: Pick<TaskAttemptRepository, "listByTask">;
	artifacts: Pick<ArtifactRepository, "listByTask">;
}): RunSummaryReader {
	return async (input) => {
		const task = await deps.tasks.get(input.taskId);
		if (task === null || task.organization_id !== input.organizationId) {
			return null;
		}
		const [totals, attempts, artifacts] = await Promise.all([
			deps.usage.sumByTask(input.taskId),
			deps.attempts.listByTask(input.taskId),
			deps.artifacts.listByTask({
				organizationId: input.organizationId,
				taskId: input.taskId,
			}),
		]);
		return buildRunSummary({
			task,
			// `sumByTask` already returns the bounded per-task totals; the summary
			// only needs token and cost sums, so one aggregate row is enough.
			usage: [
				{
					prompt_tokens: totals.promptTokens,
					completion_tokens: totals.completionTokens,
					cost_usd: totals.costUsd,
				},
			],
			attempts,
			artifacts,
		});
	};
}

/**
 * Wave 26: task-wide spend for the executor's cumulative caps. The task read is
 * the tenant gate; `sumByTask` is keyed by task id alone, so a foreign task
 * must never be read. Both model and sandbox rows are included by the existing
 * aggregate. The USD total is converted only for comparison against the cap;
 * the exact-decimal source is never rewritten or re-summed here.
 */
export function createTaskUsageLoader(deps: {
	tasks: Pick<TaskRepository, "get">;
	usage: Pick<UsageRepository, "sumByTask">;
}): NonNullable<WorkerCompositionOverrides["loadTaskUsage"]> {
	return async (input) => {
		const task = await deps.tasks.get(input.taskId);
		if (task === null || task.organization_id !== input.organizationId) {
			return null;
		}
		const totals = await deps.usage.sumByTask(input.taskId);
		return {
			tokens: totals.totalTokens,
			costUsd: usageCostUsdToNumber(totals.costUsd),
		};
	};
}

/**
 * Exact decimal string → JS number for cap comparison only. `null`, malformed
 * and non-positive values count as zero; spend is never invented or rounded up.
 */
export function usageCostUsdToNumber(value: string | null): number {
	if (value === null) return 0;
	const parsed = Number(value);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function readProviderName(env: Record<string, string | undefined>): string {
	return env.SANDBOX_PROVIDER?.trim() || "null";
}

export function readInferenceProvider(
	env: Record<string, string | undefined>,
): string {
	return env.INFERENCE_PROVIDER?.trim() || "none";
}

const MAX_OTLP_HEADERS = 8;
const MAX_OTLP_HEADER_VALUE_CHARS = 1024;
const OTLP_HEADER_NAME_PATTERN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;

/**
 * Parses `OTEL_EXPORTER_OTLP_HEADERS` (`key=value,key2=value2`).
 *
 * Header values are credentials, so they are never logged and never returned
 * to a caller that would print them. A malformed pair is dropped instead of
 * failing the worker; a present-but-unusable header set exports without it.
 */
export function parseOtlpHeaders(
	raw: string | undefined,
): Record<string, string> | undefined {
	const text = raw?.trim();
	if (text === undefined || text.length === 0) return undefined;
	const entries: Array<[string, string]> = [];
	for (const pair of text.split(",")) {
		if (entries.length >= MAX_OTLP_HEADERS) break;
		const separator = pair.indexOf("=");
		if (separator <= 0) continue;
		const key = pair.slice(0, separator).trim();
		const value = pair.slice(separator + 1).trim();
		if (!OTLP_HEADER_NAME_PATTERN.test(key)) continue;
		if (value.length === 0 || value.length > MAX_OTLP_HEADER_VALUE_CHARS) {
			continue;
		}
		entries.push([key, value]);
	}
	return entries.length === 0 ? undefined : Object.fromEntries(entries);
}

/**
 * Opt-in OTLP/HTTP JSON trace export.
 *
 * When `OTEL_EXPORTER_OTLP_ENDPOINT` is set the handler receives a multi sink
 * (redacting logger + OTLP exporter); without it `undefined` keeps the
 * handler's existing logger default. Endpoint validation happens here, at
 * boot: an invalid URL (http off-loopback, embedded credentials, query token)
 * fails closed before any job is claimed. No endpoint or header value is
 * logged.
 */
export function selectTraceSink(
	env: Record<string, string | undefined>,
	logger: Logger,
	fetchImpl?: typeof fetch,
): TraceSink | undefined {
	const endpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
	if (endpoint === undefined || endpoint.length === 0) return undefined;
	const headers = parseOtlpHeaders(env.OTEL_EXPORTER_OTLP_HEADERS);
	const otlp = createOtlpTraceSink({
		endpoint,
		...(headers === undefined ? {} : { headers }),
		...(fetchImpl === undefined ? {} : { fetchImpl }),
	});
	return createMultiTraceSink([createLoggerTraceSink(logger), otlp]);
}

/**
 * Builds the opted-in sandbox provider. The Modal client only resolves its app
 * on the first create, so this is safe to construct at boot; the SDK module is
 * still loaded lazily inside `createModalSandboxClient`.
 */
export async function selectSandboxProvider(
	env: Record<string, string | undefined>,
	deps: Pick<CompositionDependencies, "createModalClient"> = {},
): Promise<{ provider: SandboxProvider; real: boolean }> {
	const name = readProviderName(env);
	if (name === "null") return { provider: new NullProvider(), real: false };
	if (name !== "modal") {
		throw new PlatformError(
			"MISSING_CONFIG",
			"SANDBOX_PROVIDER must be 'null' or 'modal'",
		);
	}
	const tokenId = env.MODAL_TOKEN_ID?.trim();
	const tokenSecret = env.MODAL_TOKEN_SECRET?.trim();
	if (!tokenId || !tokenSecret) {
		throw new PlatformError(
			"MISSING_CONFIG",
			"MODAL_TOKEN_ID and MODAL_TOKEN_SECRET are required when SANDBOX_PROVIDER=modal",
		);
	}
	const createClient = deps.createModalClient ?? createModalSandboxClient;
	const image = env.MODAL_IMAGE?.trim();
	// `oven/bun:1` ships Bun but not git/grep. Build the default image with the
	// missing tools; a custom image is assumed to provide its own toolchain.
	// `MODAL_IMAGE_SETUP=off` disables the layer.
	const imageSetup =
		env.MODAL_IMAGE_SETUP?.trim() === "off"
			? undefined
			: image === undefined || image === "oven/bun:1"
				? DEFAULT_MODAL_IMAGE_SETUP
				: undefined;
	const client = await createClient({
		tokenId,
		tokenSecret,
		appName: env.MODAL_APP_NAME?.trim() || DEFAULT_MODAL_APP_NAME,
		...(image ? { image } : {}),
		...(imageSetup ? { imageSetupCommands: imageSetup } : {}),
	});
	return { provider: new ModalSandboxProvider({ client }), real: true };
}

export const CUSTOM_INFERENCE_PROVIDER_ID = "custom";

type RuntimeFactoryBuilderOptions = OpenAIRuntimeFactoryOptions &
	Pick<CodexRuntimeFactoryOptions, "spawnAppServer">;

type RuntimeFactoryBuilder = (
	env: Record<string, string | undefined>,
	options: RuntimeFactoryBuilderOptions,
) => CodingAgentRuntimeFactory;

/**
 * Declarative provider seam (harness study P0-1): the registry is data, not an
 * if/else. `none` remains the offline default and is handled before lookup so
 * no key or config is read.
 */
const RUNTIME_FACTORY_BUILDERS: ReadonlyMap<string, RuntimeFactoryBuilder> =
	new Map<string, RuntimeFactoryBuilder>([
		[META_PROVIDER_ID, createMetaRuntimeFactory],
		[BASETEN_PROVIDER_ID, createBasetenRuntimeFactory],
		[OPENAI_PROVIDER_ID, createOpenAIAgentRuntimeFactory],
		[CODEX_PROVIDER_ID, createCodexRuntimeFactory],
	]);

export type RuntimeSelectionOptions = {
	customAgents?: ByoAgentRegistry;
	fetchImpl?: typeof fetch;
	spawnCodexAppServer?: CodexAppServerSpawnFn;
};

export function selectRuntimeFactory(
	env: Record<string, string | undefined>,
	connectorTools?: ConnectorToolBinding,
	selectionOptions?: RuntimeSelectionOptions,
): WorkerCompositionOverrides["createRuntime"] {
	const name = readInferenceProvider(env);
	if (name === "none") return undefined;
	const options: RuntimeFactoryBuilderOptions = {
		...(connectorTools === undefined ? {} : { connectorTools }),
		...(selectionOptions?.fetchImpl === undefined
			? {}
			: { fetchImpl: selectionOptions.fetchImpl }),
		...(selectionOptions?.spawnCodexAppServer === undefined
			? {}
			: { spawnAppServer: selectionOptions.spawnCodexAppServer }),
	};
	if (name === CUSTOM_INFERENCE_PROVIDER_ID) {
		const agentId = env.CUSTOM_AGENT_ID?.trim();
		if (agentId === undefined || agentId === "") {
			throw new PlatformError(
				"MISSING_CONFIG",
				"CUSTOM_AGENT_ID is required when INFERENCE_PROVIDER=custom",
			);
		}
		const adapter = selectionOptions?.customAgents?.get(agentId);
		if (adapter === undefined) {
			throw new PlatformError(
				"MISSING_CONFIG",
				"CUSTOM_AGENT_ID is not registered in the trusted custom agent registry",
			);
		}
		return createCustomAgentRuntimeFactory(adapter, options);
	}
	const builder = RUNTIME_FACTORY_BUILDERS.get(name);
	if (builder === undefined) {
		throw new PlatformError(
			"MISSING_CONFIG",
			"INFERENCE_PROVIDER must be 'none', 'meta', 'baseten', 'openai', 'codex' or 'custom'",
		);
	}
	return builder(env, options);
}

function sandboxBackendFactory(
	provider: SandboxProvider,
): (input: {
	sandbox: { id: string; workspaceRoot: string };
	signal: AbortSignal;
	baseBranch?: string;
	repoPath?: string;
}) => SandboxToolBackend {
	return ({ sandbox, signal, baseBranch, repoPath }) =>
		createSandboxToolBackend({
			provider,
			sandbox,
			policy: createWorkspaceToolPolicy(sandbox.workspaceRoot),
			signal,
			...(baseBranch === undefined ? {} : { baseBranch }),
			...(repoPath === undefined ? {} : { repoPath }),
		});
}

/**
 * Builds the GitHub App token broker only when the App identity and a complete
 * private key are present. A partial configuration fails closed instead of
 * silently cloning without a credential. No value is logged.
 *
 * The key may be supplied inline (`GITHUB_APP_PRIVATE_KEY`, quoted multiline or
 * literal `\n` escapes) or as a server-side file path
 * (`GITHUB_APP_PRIVATE_KEY_PATH`). The path form exists because an unquoted
 * multiline `.env` value is truncated by the dotenv parser; the file is read at
 * worker boot and never logged.
 */
export function selectGitHubTokenProvider(
	env: Record<string, string | undefined>,
): GitHubTokenProvider | null {
	const appId = env.GITHUB_APP_ID?.trim();
	const installationId = env.GITHUB_APP_INSTALLATION_ID?.trim();
	const inlineKey = env.GITHUB_APP_PRIVATE_KEY?.trim();
	const keyPath = env.GITHUB_APP_PRIVATE_KEY_PATH?.trim();
	const inlineComplete = inlineKey?.includes("END PRIVATE KEY") === true;

	const configured = [appId, installationId, inlineKey, keyPath].filter(
		(value) => value !== undefined && value.length > 0,
	).length;
	if (configured === 0) return null;
	if (!appId || !installationId) {
		throw new PlatformError(
			"MISSING_CONFIG",
			"GITHUB_APP_ID and GITHUB_APP_INSTALLATION_ID are required",
		);
	}
	if (!inlineComplete && !keyPath) {
		throw new PlatformError(
			"MISSING_CONFIG",
			inlineKey === undefined || inlineKey.length === 0
				? "GITHUB_APP_PRIVATE_KEY or GITHUB_APP_PRIVATE_KEY_PATH is required"
				: "GITHUB_APP_PRIVATE_KEY is incomplete; quote the multiline value or set GITHUB_APP_PRIVATE_KEY_PATH",
		);
	}

	let privateKeyPem: string;
	if (inlineComplete && inlineKey !== undefined) {
		privateKeyPem = inlineKey;
	} else {
		const resolvedPath = resolve(keyPath as string);
		try {
			privateKeyPem = readFileSync(resolvedPath, "utf8");
		} catch {
			throw new PlatformError(
				"MISSING_CONFIG",
				"GITHUB_APP_PRIVATE_KEY_PATH could not be read",
			);
		}
	}

	const apiBaseUrl = env.GITHUB_API_BASE_URL?.trim();
	return createGitHubAppTokenProvider({
		appId,
		installationId,
		privateKeyPem,
		...(apiBaseUrl ? { apiBaseUrl } : {}),
	});
}

export type GitHubAppCredentialsConfig = {
	readonly appId: string;
	readonly privateKeyPem: string;
	/** Legacy deployment-level fallback; null means "resolve per tenant only". */
	readonly installationId: string | null;
	readonly apiBaseUrl?: string;
};

const INSTALLATION_ID_PATTERN = /^[1-9][0-9]{0,19}$/;

/**
 * App identity without requiring a deployment-bound installation. The private
 * key is read at boot (inline or file path, same rules as the legacy selector)
 * but no token is minted and no provider request is made here.
 *
 * A fully absent App config returns `null`; a partial one fails closed with a
 * `MISSING_CONFIG` message that never includes a key or path value.
 */
export function selectGitHubAppCredentials(
	env: Record<string, string | undefined>,
): GitHubAppCredentialsConfig | null {
	const appId = env.GITHUB_APP_ID?.trim();
	const installationId = env.GITHUB_APP_INSTALLATION_ID?.trim();
	const inlineKey = env.GITHUB_APP_PRIVATE_KEY?.trim();
	const keyPath = env.GITHUB_APP_PRIVATE_KEY_PATH?.trim();
	const inlineComplete = inlineKey?.includes("END PRIVATE KEY") === true;

	const configured = [appId, installationId, inlineKey, keyPath].filter(
		(value) => value !== undefined && value.length > 0,
	).length;
	if (configured === 0) return null;
	if (!appId) {
		throw new PlatformError(
			"MISSING_CONFIG",
			"GITHUB_APP_ID is required when other GitHub App settings are present",
		);
	}
	if (!inlineComplete && !keyPath) {
		throw new PlatformError(
			"MISSING_CONFIG",
			inlineKey === undefined || inlineKey.length === 0
				? "GITHUB_APP_PRIVATE_KEY or GITHUB_APP_PRIVATE_KEY_PATH is required"
				: "GITHUB_APP_PRIVATE_KEY is incomplete; quote the multiline value or set GITHUB_APP_PRIVATE_KEY_PATH",
		);
	}
	if (
		installationId !== undefined &&
		!INSTALLATION_ID_PATTERN.test(installationId)
	) {
		throw new PlatformError(
			"MISSING_CONFIG",
			"GITHUB_APP_INSTALLATION_ID must be a positive numeric string",
		);
	}

	let privateKeyPem: string;
	if (inlineComplete && inlineKey !== undefined) {
		privateKeyPem = inlineKey;
	} else {
		const resolvedPath = resolve(keyPath as string);
		try {
			privateKeyPem = readFileSync(resolvedPath, "utf8");
		} catch {
			throw new PlatformError(
				"MISSING_CONFIG",
				"GITHUB_APP_PRIVATE_KEY_PATH could not be read",
			);
		}
	}
	const apiBaseUrl = env.GITHUB_API_BASE_URL?.trim();
	return {
		appId,
		privateKeyPem,
		installationId: installationId ?? null,
		...(apiBaseUrl ? { apiBaseUrl } : {}),
	};
}

export type GitHubInstallationIdResolverInput = {
	readonly organizationId: OrganizationId;
	readonly installations: Pick<
		GitHubInstallationRepository,
		"findActiveByOrganization"
	> | null;
	readonly fallbackInstallationId?: string | null;
};

/**
 * Resolves the installation id for one task's organization.
 *
 * Precedence: an active tenant installation wins; otherwise a legacy
 * deployment fallback (`GITHUB_APP_INSTALLATION_ID`) is used. A repository
 * error, an invalid organization or a malformed fallback fails closed with
 * `null` — the worker then runs the task without a GitHub token rather than
 * borrowing another tenant's installation.
 */
export async function resolveGitHubInstallationIdForOrganization(
	input: GitHubInstallationIdResolverInput,
): Promise<string | null> {
	if (
		typeof input.organizationId !== "string" ||
		input.organizationId.trim().length === 0
	) {
		return null;
	}
	const fallback =
		typeof input.fallbackInstallationId === "string" &&
		INSTALLATION_ID_PATTERN.test(input.fallbackInstallationId.trim())
			? input.fallbackInstallationId.trim()
			: null;
	if (input.installations === null) return fallback;
	try {
		const installation = await input.installations.findActiveByOrganization(
			input.organizationId,
		);
		if (
			installation !== null &&
			installation.status === "active" &&
			INSTALLATION_ID_PATTERN.test(installation.installation_id)
		) {
			return installation.installation_id;
		}
		return fallback;
	} catch {
		// A database failure is not permission to use the deployment fallback:
		// that could attach one tenant's task to another tenant's installation.
		return null;
	}
}

/** Lazily builds one token provider per resolved installation id. */
export function createOrganizationGitHubTokenProvider(options: {
	readonly credentials: GitHubAppCredentialsConfig;
	readonly resolveInstallationId: (
		organizationId: OrganizationId,
	) => Promise<string | null>;
}): (organizationId: OrganizationId) => Promise<GitHubTokenProvider | null> {
	const providers = new Map<string, GitHubTokenProvider>();
	return async (organizationId) => {
		const installationId = await options.resolveInstallationId(organizationId);
		if (installationId === null) return null;
		let provider = providers.get(installationId);
		if (provider === undefined) {
			provider = createGitHubAppTokenProvider({
				appId: options.credentials.appId,
				installationId,
				privateKeyPem: options.credentials.privateKeyPem,
				...(options.credentials.apiBaseUrl
					? { apiBaseUrl: options.credentials.apiBaseUrl }
					: {}),
			});
			providers.set(installationId, provider);
		}
		return provider;
	};
}

/**
 * Wave-8 validation policy read: task → repository, both tenant-scoped. A
 * foreign task or a repository without a configured command yields `null`
 * (the handler then keeps the wave-7 "diff present" gate).
 */
export async function loadValidationPolicyForTask(
	tasks: Pick<TaskRepository, "get">,
	repositories: Pick<RepositoryRepository, "get">,
	input: { organizationId: OrganizationId; taskId: TaskId },
): Promise<{ command: string; timeoutMs: number } | null> {
	const task = await tasks.get(input.taskId);
	if (task === null || task.organization_id !== input.organizationId)
		return null;
	const repository = await repositories.get({
		organizationId: input.organizationId,
		repositoryId: task.repository_id,
	});
	if (repository === null || repository.validation_command === null)
		return null;
	return {
		command: repository.validation_command,
		timeoutMs: repository.validation_timeout_ms,
	};
}

/**
 * Wave-8 PR target read: the latest `approval.requested` event carrying a
 * strict, validated `github.create_pull_request` payload. Anything malformed
 * is indistinguishable from absent, so the PR job fails closed.
 */
export async function loadPullRequestTargetFromEvents(
	runEvents: Pick<RunEventRepository, "listByTask">,
	input: { organizationId: OrganizationId; taskId: TaskId },
): Promise<PullRequestTarget | null> {
	const events = await runEvents.listByTask({
		organizationId: input.organizationId,
		taskId: input.taskId,
		limit: 500,
	});
	for (let index = events.length - 1; index >= 0; index--) {
		const event = events[index];
		if (event === undefined || event.type !== "approval.requested") continue;
		const data = event.data;
		if (data === null || typeof data !== "object" || Array.isArray(data))
			continue;
		// Only the PR action is interesting; an older push approval never
		// becomes a PR target. A malformed PR event fails closed: no fallback
		// to an earlier event, because that would approve a stale request.
		if (
			(data as Record<string, unknown>).action !== PULL_REQUEST_APPROVAL_ACTION
		) {
			continue;
		}
		return parsePullRequestApprovalEventData(data);
	}
	return null;
}

/** Tenant-scoped task snapshot for the PR job (number/url/status only). */
export async function loadPullRequestTaskState(
	tasks: Pick<TaskRepository, "get">,
	input: { organizationId: OrganizationId; taskId: TaskId },
): Promise<PullRequestTaskState | null> {
	const task = await tasks.get(input.taskId);
	if (task === null || task.organization_id !== input.organizationId)
		return null;
	return {
		status: task.status as TaskStatus,
		pullRequestNumber: task.pull_request_number,
		pullRequestUrl: task.pull_request_url,
	};
}

/**
 * Binds `createPullRequestForTask` with the repository-scoped token broker and
 * the audit sink already attached. `organizationId` is supplied per call so
 * one worker composition serves every tenant without logging a token.
 */
export function createPullRequestService(
	sql: PgSql,
	tokenProvider: GitHubTokenProvider,
): CreatePullRequestSeam {
	const audit = new PostgresAuditRepository(sql);
	return async (input) => {
		const { organizationId, ...request } = input;
		return createPullRequestForTask(
			{
				tokenProvider,
				audit,
				actor: { organizationId, actorId: null, actorKind: "worker" },
			},
			request,
		);
	};
}

/** PR creation with a per-organization installation token. */
export function createOrganizationPullRequestService(
	sql: PgSql,
	providerFor: (
		organizationId: OrganizationId,
	) => Promise<GitHubTokenProvider | null>,
): CreatePullRequestSeam {
	return async (input) => {
		const provider = await providerFor(input.organizationId);
		if (provider === null) {
			throw new PlatformError(
				"MISSING_CONFIG",
				"no GitHub installation is available for this organization",
			);
		}
		return createPullRequestService(sql, provider)(input);
	};
}

/**
 * Create-time sandbox environment for a private clone/push. The installation
 * token is consumed by Git through `GIT_CONFIG_*` (`http.extraheader`), so the
 * repository URL stays credential-free and the token never enters argv.
 */
export function createSandboxEnvResolver(provider: GitHubTokenProvider) {
	return async (input: {
		organizationId: string;
		taskId: string;
		repoUrl: string;
	}): Promise<Record<string, string>> => {
		const repositoryFullName = parseGitHubFullName(input.repoUrl);
		const installation = await provider.getInstallationToken({
			repositoryFullName,
			contents: "write",
		});
		const basic = Buffer.from(
			`x-access-token:${installation.token}`,
			"utf8",
		).toString("base64");
		return {
			GIT_CONFIG_COUNT: "1",
			GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
			GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
			GIT_TERMINAL_PROMPT: "0",
		};
	};
}

/**
 * Per-organization sandbox credentials. The installation is resolved from the
 * task's organization; no provider is available means the task fails closed
 * before a sandbox clone (never a deployment-wide token).
 */
export function createOrganizationSandboxEnvResolver(
	providerFor: (
		organizationId: OrganizationId,
	) => Promise<GitHubTokenProvider | null>,
) {
	return async (input: {
		organizationId: string;
		taskId: string;
		repoUrl: string;
	}): Promise<Record<string, string>> => {
		const provider = await providerFor(input.organizationId as OrganizationId);
		if (provider === null) {
			throw new PlatformError(
				"MISSING_CONFIG",
				"no GitHub installation is available for this organization",
			);
		}
		return createSandboxEnvResolver(provider)(input);
	};
}

/**
 * Wave 9 tool audit writer: maps the handler's bounded audit record onto the
 * existing `tool_invocations` repository. Only the argument digest is stored
 * (`arguments_redacted = { sha256 }`), so no tool payload can reach the table.
 * `executed` maps to the DB's `allowed` decision; denials keep their reason.
 */
export function createToolInvocationRecorder(
	sql: PgSql,
): NonNullable<WorkerCompositionOverrides["recordToolInvocation"]> {
	const repository = new PostgresToolInvocationRepository(sql);
	return async (input) => {
		await repository.record({
			organizationId: input.organizationId,
			taskId: input.taskId,
			workflowRunId: input.workflowRunId,
			toolName: input.toolName,
			argumentsRedacted:
				input.argumentsSha256 === null ? {} : { sha256: input.argumentsSha256 },
			decision: input.outcome === "executed" ? "allowed" : "denied",
			denialReason: input.denialReason,
			durationMs: input.durationMs,
		});
	};
}

/**
 * Wave 13: read-only incident context for tasks that carry a fingerprint.
 * The task row is the gate, so an ordinary task never triggers GitHub reads.
 * The GitHub client returns a bounded, cited bundle; failures are the
 * handler's to degrade (it logs a bounded code and runs without evidence).
 */
export function createIncidentContextBundleLoader(
	tokenProvider: Pick<GitHubTokenProvider, "getInstallationToken">,
	tasks: Pick<TaskRepository, "get">,
) {
	return async (input: {
		organizationId: OrganizationId;
		taskId: TaskId;
		repositoryFullName: string;
		ref: string;
	}): Promise<ContextBundle | null> => {
		const task = await tasks.get(input.taskId);
		if (task === null || task.organization_id !== input.organizationId) {
			return null;
		}
		const fingerprint = task.incident_fingerprint;
		if (typeof fingerprint !== "string" || fingerprint.trim().length === 0) {
			return null;
		}
		return fetchGitHubIncidentContext(
			{ tokenProvider },
			{
				repositoryFullName: input.repositoryFullName,
				ref: input.ref,
				incidentFingerprint: fingerprint.trim(),
			},
		);
	};
}

/**
 * Per-organization incident context. With no installation for the tenant the
 * loader degrades to "no evidence" instead of borrowing the deployment token.
 */
export function createOrganizationIncidentContextBundleLoader(
	providerFor: (
		organizationId: OrganizationId,
	) => Promise<GitHubTokenProvider | null>,
	tasks: Pick<TaskRepository, "get">,
) {
	return async (input: {
		organizationId: OrganizationId;
		taskId: TaskId;
		repositoryFullName: string;
		ref: string;
	}): Promise<ContextBundle | null> => {
		const provider = await providerFor(input.organizationId);
		if (provider === null) return null;
		return createIncidentContextBundleLoader(provider, tasks)(input);
	};
}

/**
 * Wave 28: records a skipped evidence read on the run timeline.
 *
 * The payload is a bounded reason and a source token — never provider text, a
 * URL, a header or a secret. The observers that call this swallow failures, so
 * an unavailable timeline can never fail the task or change its verdict.
 */
export function createConnectorContextSkipSink(
	lifecycle: Pick<ExecutionLifecycle, "event">,
): ConnectorContextSkipObserver {
	return async ({ organizationId, taskId, source, reason }) => {
		await lifecycle.event({
			organizationId,
			taskId,
			workflowRunId: null,
			type: "connector.context_skipped",
			actor: "worker",
			data: { source, reason },
		});
	};
}

/**
 * Wave 17: connector tool binding for the device poll queue.
 *
 * Enabled only when `DEVICE_GATEWAY_ENABLED` is exactly `true` (the same gate
 * the web claim/result endpoints use) and a database exists. The device broker
 * resolves metadata only; the queue carries typed arguments and a bounded
 * result. `NullDeviceProxy` is passed because the transport is the queue, not
 * a synchronous proxy: no provider call ever originates in the worker.
 *
 * With the flag off (or no database) this returns `null` and the connector
 * names stay registered but unimplemented, i.e. denied by the registry.
 */
export function createConfiguredConnectorTools(
	sql: PgSql,
	env: Record<string, string | undefined>,
): ConnectorToolBinding | null {
	if (env.DEVICE_GATEWAY_ENABLED?.trim().toLowerCase() !== "true") return null;
	const broker = createConnectorDeviceBroker({
		devices: new PostgresConnectorDeviceRepository(sql),
		credentials: new PostgresConnectorCredentialRepository(sql),
		proxyFactory: createNullDeviceProxyFactory(),
	});
	return {
		implementations: createConnectorToolImplementations({
			broker,
			calls: new PostgresConnectorCallRepository(sql),
		}),
		riskFor: CONNECTOR_TOOL_RISKS,
	};
}

export async function createConfiguredWorkerComposition(
	config: WorkerConfig,
	logger: Logger,
	env: Record<string, string | undefined> = process.env,
	deps: CompositionDependencies = {},
): Promise<ConfiguredWorkerComposition> {
	const inferenceProvider = readInferenceProvider(env);
	// Opt-in OTLP export. Built before any database check so a worker without
	// durable storage still streams spans; absent endpoint = logger default.
	const traceSink = selectTraceSink(env, logger);
	const traceOverrides: WorkerCompositionOverrides =
		traceSink === undefined ? {} : { traceSink };
	// Wave 11: validated at boot. Absence is fine (unknown cost); a present but
	// malformed table fails closed before any job is claimed.
	const priceTable = loadCostPriceTable(env);
	if (!config.databaseUrl) {
		if (env.DEVICE_GATEWAY_ENABLED?.trim().toLowerCase() === "true") {
			logger.warn(
				"DEVICE_GATEWAY_ENABLED is set but DATABASE_URL is missing; connector tools stay unbound",
			);
		}
		logger.warn(
			"worker has no DATABASE_URL; queue, usage and task context stay unbound",
		);
		return {
			overrides: traceOverrides,
			providerName: readProviderName(env),
			inferenceProvider,
			githubAuth: false,
		};
	}

	const sql = (deps.createDb ?? createDb)(config.databaseUrl);
	const queue = new PostgresQueueRepository(sql);
	const usageRepository = new PostgresUsageRepository(sql);
	const usageSink = usageSinkFor(usageRepository);
	const loadStoredTaskContext = createTaskContextLoader(
		new PostgresTaskContextRepository(sql),
	);
	const taskRepository = new PostgresTaskRepository(sql);
	const repositoryRepository = new PostgresRepositoryRepository(sql);
	const runEventRepository = new PostgresRunEventRepository(sql);
	const taskAttemptRepository = new PostgresTaskAttemptRepository(sql);
	const artifactRepository = new PostgresArtifactRepository(sql);
	const branchLocks = new PostgresBranchLockRepository(sql);
	// One durable lifecycle per worker: the task surface and the evidence-skip
	// timeline share it.
	const executionLifecycle = new PostgresExecutionLifecycle(sql);

	const overrides: WorkerCompositionOverrides = {
		...traceOverrides,
		usageSink,
		// Wave 26: cumulative caps need spend persisted by earlier attempts
		// (model + sandbox rows). Tenant-gated and read from the same aggregate
		// the run summary uses.
		loadTaskUsage: createTaskUsageLoader({
			tasks: taskRepository,
			usage: usageRepository,
		}),
		// Wave 13: the task-context projection predates the incident columns, so
		// the task row is consulted once to carry the fingerprint into the
		// context. Only an incident task pays for that second read.
		loadTaskContext: async (input) => {
			const context = await loadStoredTaskContext(input);
			if (
				typeof context.incidentFingerprint === "string" &&
				context.incidentFingerprint.trim().length > 0
			) {
				return context;
			}
			const task = await taskRepository.get(input.taskId);
			if (task === null || task.organization_id !== input.organizationId) {
				return context;
			}
			const fingerprint = task.incident_fingerprint;
			if (typeof fingerprint !== "string" || fingerprint.trim().length === 0) {
				return context;
			}
			return { ...context, incidentFingerprint: fingerprint.trim() };
		},
		// Wave 11: trusted, config-loaded prices. `null` records unknown cost.
		priceTable,
		// Wave 11: one durable lifecycle per worker. It is inert until a task
		// actually moves through the new handler path.
		lifecycle: executionLifecycle,
		// Wave 11: full large payloads (diffs) go to the tenant-scoped blob table;
		// artifacts keep a bounded inline preview and a `blob:<sha256>` reference.
		blobStore: new PostgresBlobStore(sql),
		pushEnabled: false,
		// Wave 8 review surface: the validation read is tenant-scoped and always
		// safe to bind; the PR reads are bound with the PR stage below.
		loadValidationPolicy: (input) =>
			loadValidationPolicyForTask(taskRepository, repositoryRepository, input),
		// Wave 9 tool audit: one `tool_invocations` row per gated call (executed
		// or denied), carrying a SHA-256 argument digest — never the arguments.
		recordToolInvocation: createToolInvocationRecorder(sql),
		// Wave 9: machine-checkable acceptance criteria, read tenant-scoped.
		loadAcceptanceChecks: async (input) => {
			const task = await taskRepository.get(input.taskId);
			return task === null || task.organization_id !== input.organizationId
				? null
				: task.acceptance_checks;
		},
		// Wave 9: one writer per repository+branch. A held lease is a bounded
		// requeue in the handler; the row lease is safe under transaction pooling.
		// Wave 12: the lease is renewable so a job longer than the 15-minute TTL
		// is not taken over by the next worker; renewal uses the same owner token
		// and reports `false` once the row is gone.
		acquireBranchLock: async (input) => {
			const lease = await branchLocks.acquire({
				organizationId: input.organizationId,
				repositoryId: input.repositoryId as RepositoryId,
				branch: input.branch,
			});
			if (!lease.ok) return null;
			return {
				release: () => lease.release(),
				renew: async () => {
					const renewed = await branchLocks.renew({
						organizationId: input.organizationId,
						repositoryId: input.repositoryId as RepositoryId,
						branch: input.branch,
						ownerId: lease.ownerId,
					});
					return renewed.ok;
				},
			};
		},
	};

	const sandbox = await selectSandboxProvider(env, deps);
	if (sandbox.real) {
		const root =
			env.WORKER_WORKSPACE_ROOT?.trim() || DEFAULT_WORKER_SANDBOX_ROOT;
		overrides.provider = sandbox.provider;
		overrides.sandboxPolicy = createWorkspaceToolPolicy(root);
		overrides.createSandboxBackend = sandboxBackendFactory(sandbox.provider);
		overrides.createWorkspaceGit = createTaskWorkspaceGit;
	}
	const createRuntime = selectRuntimeFactory(
		env,
		createConfiguredConnectorTools(sql, env) ?? undefined,
		deps.customAgents === undefined
			? undefined
			: { customAgents: deps.customAgents },
	);
	if (createRuntime !== undefined) overrides.createRuntime = createRuntime;

	// Wave 23: per-organization installation resolution with a legacy
	// deployment fallback. Providers are built lazily per installation id, so
	// boot performs no network call and no token is minted until a task needs
	// one.
	const appCredentials = selectGitHubAppCredentials(env);
	const installationRepository = new PostgresGitHubInstallationRepository(sql);
	const resolveInstallationId = (organizationId: OrganizationId) =>
		resolveGitHubInstallationIdForOrganization({
			organizationId,
			installations: installationRepository,
			fallbackInstallationId: appCredentials?.installationId ?? null,
		});
	const providerForOrganization =
		appCredentials === null
			? null
			: createOrganizationGitHubTokenProvider({
					credentials: appCredentials,
					resolveInstallationId,
				});
	if (providerForOrganization !== null && sandbox.real) {
		overrides.resolveSandboxEnv = createOrganizationSandboxEnvResolver(
			providerForOrganization,
		);
		// Push is the approval-gated action. Opt out explicitly with
		// GITHUB_PUSH_ENABLED=false; without a broker, tasks stop at review_ready.
		overrides.pushEnabled = env.GITHUB_PUSH_ENABLED?.trim() !== "false";
		// PR creation is bound only with a real broker AND a real sandbox: the
		// token can then be minted repo-scoped and the PR is bound to the exact
		// pushed commit. No token or SDK symbol escapes this module.
		overrides.pullRequest = {
			loadTaskState: (input) => loadPullRequestTaskState(taskRepository, input),
			loadPullRequestTarget: (input) =>
				loadPullRequestTargetFromEvents(runEventRepository, input),
			recordPullRequest: async (input) => ({
				ok: (await taskRepository.recordPullRequest(input)) !== null,
			}),
			createPullRequest: createOrganizationPullRequestService(
				sql,
				providerForOrganization,
			),
		};
	}

	// Wave 13/19: read-only incident context. Both readers are gated per call
	// by the task row, so a normal task never pays for a provider read and never
	// receives incident evidence.
	const deviceGatewayEnabled =
		env.DEVICE_GATEWAY_ENABLED?.trim().toLowerCase() === "true";
	// Evidence loss is observable: a skipped connector read lands on the run
	// timeline with a bounded reason, never as an empty bundle the run page
	// cannot explain. The payload carries no provider text.
	const reportContextSkip = createConnectorContextSkipSink(executionLifecycle);
	// Wave 19: non-GitHub incidents are read by the user's device, which holds
	// the provider key. Built only with the device gateway; the queue transport
	// is `connector_calls`, never a synchronous provider call in the worker.
	const connectorContextLoader = deviceGatewayEnabled
		? createConnectorContextLoader({
				broker: createConnectorDeviceBroker({
					devices: new PostgresConnectorDeviceRepository(sql),
					credentials: new PostgresConnectorCredentialRepository(sql),
					proxyFactory: createNullDeviceProxyFactory(),
				}),
				calls: new PostgresConnectorCallRepository(sql),
				signals: new PostgresIncidentRepository(sql),
				onSkip: reportContextSkip,
			})
		: undefined;
	const githubContextLoader =
		providerForOrganization === null
			? undefined
			: createOrganizationIncidentContextBundleLoader(
					providerForOrganization,
					taskRepository,
				);
	// One router for both readers: `github:` stays server-side, every other
	// recognized source goes to the device. Binding it only when at least one
	// reader exists keeps a GitHub-less, gateway-less worker unbound.
	if (
		githubContextLoader !== undefined ||
		connectorContextLoader !== undefined
	) {
		overrides.loadContextBundle = createRoutedContextLoader({
			tasks: taskRepository,
			...(githubContextLoader === undefined
				? {}
				: { github: githubContextLoader }),
			...(connectorContextLoader === undefined
				? {}
				: { connector: connectorContextLoader }),
			// A routing-level skip (no device gateway bound) uses the same sink
			// as the loader's own reasons.
			onSkip: reportContextSkip,
		});
	}

	const connectorCallReaper = deviceGatewayEnabled
		? createConnectorCallReaper(
				new PostgresConnectorCallRepository(sql),
				logger,
			)
		: undefined;

	return {
		queue,
		overrides,
		providerName: sandbox.provider.name,
		inferenceProvider,
		githubAuth: providerForOrganization !== null,
		...(connectorCallReaper === undefined ? {} : { connectorCallReaper }),
		// Wave 11: read-only rollup over durable rows; the consumer (API) is
		// wired by the coordinator, not here.
		summarizeTask: createRunSummaryReader({
			tasks: taskRepository,
			usage: usageRepository,
			attempts: taskAttemptRepository,
			artifacts: artifactRepository,
		}),
	};
}
