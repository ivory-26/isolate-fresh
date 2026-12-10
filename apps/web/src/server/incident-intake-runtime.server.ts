import "@tanstack/react-start/server-only";
import {
	createDb,
	type PgSql,
	PostgresIncidentRepository,
	PostgresRateLimitRepository,
} from "@isolate/db";
import {
	AXIOM_WEBHOOK_HEADER_PATTERN,
	AXIOM_WEBHOOK_MIN_SECRET_LENGTH,
	GITHUB_WEBHOOK_MIN_SECRET_LENGTH,
	GRAFANA_WEBHOOK_MIN_SECRET_LENGTH,
	HONEYCOMB_WEBHOOK_MIN_TOKEN_LENGTH,
	HONEYCOMB_WEBHOOK_TOKEN_HEADER,
	KUBERNETES_CLUSTER_ID_PATTERN,
	KUBERNETES_NAMESPACE_PATTERN,
	NEWRELIC_ACCOUNT_ID_PATTERN,
	PAGERDUTY_WEBHOOK_MIN_SECRET_LENGTH,
	SENTRY_WEBHOOK_MIN_SECRET_LENGTH,
	SIGNOZ_RULE_ID_PATTERN,
	SIGNOZ_WEBHOOK_TOKEN_HEADER,
} from "@isolate/integrations";
import { asOrganizationId, asUserId } from "@isolate/shared";
import { z } from "zod";
import { submitTaskSchema } from "../features/tasks/contracts";
import {
	PostgresEventDeliveryLedger,
	PostgresSubscriptionRegistry,
	PostgresSubscriptionRepositoryLookup,
	PostgresTaskAutonomyRecorder,
} from "./incident-delivery-postgres.server";
import {
	createIncidentIntake,
	createInMemoryIncidentDedupeStore,
	type IncidentRepositoryRoute,
	type WebhookRouteBinding,
} from "./incident-intake.server";
import { DEFAULT_AXIOM_WEBHOOK_HEADER } from "./incident-intake-connectors.server";
import { GRAFANA_DEFAULT_TIMESTAMP_HEADER } from "./incident-intake-grafana.server";
import { createPostgresStore } from "./postgres-store.server";
import { createTaskService } from "./task-service.server";
import { WEBHOOK_MIN_SECRET_LENGTH } from "./webhook-signature.server";

/**
 * Composition root for the signed webhook route.
 *
 * A webhook has no browser session, so its tenant and actor come from a
 * server-side route binding (environment configuration), never from the
 * request body. The binding names exactly one organization and one repository;
 * a delivery whose service does not match is treated as unmapped.
 *
 * All identifiers are inert configuration. The only secrets are per mode and
 * server-only: `WEBHOOK_SIGNING_SECRET` (generic), `WEBHOOK_GITHUB_SECRET`
 * (`x-github-event`), `WEBHOOK_SENTRY_SECRET`, `WEBHOOK_GRAFANA_SECRET` and
 * `WEBHOOK_PAGERDUTY_SECRET`. Any secret may be configured alone (or in any
 * combination); a delivery whose detected mode has no secret is refused with
 * 503 rather than downgraded to another verifier.
 *
 * Grafana is the one mode that may run unsigned: only when the operator sets
 * `WEBHOOK_GRAFANA_ALLOW_UNSIGNED=true` explicitly. The body cap still applies
 * and a claimed signature that cannot be verified is rejected. The Grafana
 * timestamp header name is `GRAFANA_WEBHOOK_TIMESTAMP_HEADER`
 * (default `x-grafana-alerting-timestamp`) and drives both mode selection and
 * the ±300 s replay window.
 */
export class IncidentIntakeNotConfiguredError extends Error {
	constructor() {
		super("incident webhook intake is not configured");
		this.name = "IncidentIntakeNotConfiguredError";
	}
}

export const WEBHOOK_SIGNING_SECRET_VARIABLE = "WEBHOOK_SIGNING_SECRET";
export const WEBHOOK_GITHUB_SECRET_VARIABLE = "WEBHOOK_GITHUB_SECRET";
export const WEBHOOK_SENTRY_SECRET_VARIABLE = "WEBHOOK_SENTRY_SECRET";
export const WEBHOOK_GRAFANA_SECRET_VARIABLE = "WEBHOOK_GRAFANA_SECRET";
export const WEBHOOK_PAGERDUTY_SECRET_VARIABLE = "WEBHOOK_PAGERDUTY_SECRET";
export const WEBHOOK_AXIOM_SECRET_VARIABLE = "WEBHOOK_AXIOM_SECRET";
export const WEBHOOK_AXIOM_HEADER_VARIABLE = "WEBHOOK_AXIOM_HEADER";
export const WEBHOOK_HONEYCOMB_SECRET_VARIABLE = "WEBHOOK_HONEYCOMB_SECRET";
export const WEBHOOK_HONEYCOMB_TOKEN_HEADER_VARIABLE =
	"WEBHOOK_HONEYCOMB_TOKEN_HEADER";
export const WEBHOOK_SIGNOZ_TOKEN_VARIABLE = "WEBHOOK_SIGNOZ_TOKEN";
export const WEBHOOK_SIGNOZ_TOKEN_HEADER_VARIABLE =
	"WEBHOOK_SIGNOZ_TOKEN_HEADER";
export const WEBHOOK_SIGNOZ_BASIC_USER_VARIABLE = "WEBHOOK_SIGNOZ_BASIC_USER";
export const WEBHOOK_SIGNOZ_BASIC_PASSWORD_VARIABLE =
	"WEBHOOK_SIGNOZ_BASIC_PASSWORD";
export const WEBHOOK_DATADOG_SITE_VARIABLE = "WEBHOOK_DATADOG_SITE";
export const WEBHOOK_NEWRELIC_ACCOUNT_ID_VARIABLE =
	"WEBHOOK_NEWRELIC_ACCOUNT_ID";
export const WEBHOOK_SIGNOZ_RULE_ID_VARIABLE = "WEBHOOK_SIGNOZ_RULE_ID";
export const WEBHOOK_KUBERNETES_CLUSTER_VARIABLE = "WEBHOOK_KUBERNETES_CLUSTER";
export const WEBHOOK_KUBERNETES_NAMESPACE_VARIABLE =
	"WEBHOOK_KUBERNETES_NAMESPACE";
export const UPTIME_KUMA_WEBHOOK_TOKEN_VARIABLE = "UPTIME_KUMA_WEBHOOK_TOKEN";
export const UPTIME_KUMA_ALLOWLIST_MONITORS_VARIABLE =
	"UPTIME_KUMA_ALLOWLIST_MONITORS";
/** Explicit opt-in for an unsigned Grafana contact point (deny by default). */
export const WEBHOOK_GRAFANA_ALLOW_UNSIGNED_VARIABLE =
	"WEBHOOK_GRAFANA_ALLOW_UNSIGNED";
/** Grafana timestamp header name; default `x-grafana-alerting-timestamp`. */
export const GRAFANA_WEBHOOK_TIMESTAMP_HEADER_VARIABLE =
	"GRAFANA_WEBHOOK_TIMESTAMP_HEADER";
export const WEBHOOK_ORGANIZATION_ID_VARIABLE = "WEBHOOK_ORGANIZATION_ID";
export const WEBHOOK_ACTOR_ID_VARIABLE = "WEBHOOK_ACTOR_ID";
export const WEBHOOK_ACTOR_ROLE_VARIABLE = "WEBHOOK_ACTOR_ROLE";
export const WEBHOOK_REPOSITORY_ID_VARIABLE = "WEBHOOK_REPOSITORY_ID";
export const WEBHOOK_BRANCH_VARIABLE = "WEBHOOK_BRANCH";
export const WEBHOOK_WORKFLOW_DEFINITION_ID_VARIABLE =
	"WEBHOOK_WORKFLOW_DEFINITION_ID";
export const WEBHOOK_WORKFLOW_VERSION_VARIABLE = "WEBHOOK_WORKFLOW_VERSION";
export const WEBHOOK_FILE_OWNERSHIP_VARIABLE = "WEBHOOK_FILE_OWNERSHIP";
/** Optional service filter; absent means any service routes to the repository. */
export const WEBHOOK_SERVICE_VARIABLE = "WEBHOOK_SERVICE";
/** Optional per-incident agent-turn budget; omitted keeps the submission default. */
export const WEBHOOK_MAX_AGENT_TURNS_VARIABLE = "WEBHOOK_MAX_AGENT_TURNS";
/**
 * Optional per-incident execution budget in milliseconds. The worker's own
 * `WORKER_JOB_TIMEOUT_MS` is the hard cut; this value is the task's declared
 * budget, so an incident allowed several turns must declare a window that can
 * hold them (the 120 s default cannot).
 */
export const WEBHOOK_JOB_TIMEOUT_MS_VARIABLE = "WEBHOOK_JOB_TIMEOUT_MS";

export type IncidentIntakeSettings = {
	/** Generic-mode HMAC secret; absent means generic deliveries get 503. */
	signingSecret?: string;
	/** GitHub-mode webhook secret; absent means GitHub deliveries get 503. */
	githubSecret?: string;
	/** Sentry-mode webhook secret; absent means Sentry deliveries get 503. */
	sentrySecret?: string;
	/** Grafana-mode webhook secret; absent enables unsigned only with the flag. */
	grafanaSecret?: string;
	/** PagerDuty-mode webhook secret; absent means those deliveries get 503. */
	pagerdutySecret?: string;
	/** Direct Axiom shared secret and header name. */
	axiomSecret?: string;
	axiomHeaderName: string;
	/** Direct Honeycomb webhook token secret and header name. */
	honeycombSecret?: string;
	honeycombTokenHeader: string;
	/** Direct SigNoz token or Basic auth credentials. */
	signozToken?: string;
	signozTokenHeader: string;
	signozBasicUser?: string;
	signozBasicPassword?: string;
	/** Optional vendor normalization defaults. */
	datadogSite?: string;
	newrelicAccountId?: string;
	signozRuleId?: string;
	kubernetesCluster?: string;
	kubernetesNamespace?: string;
	/** Direct Uptime Kuma bridge secret + allowlisted monitor IDs. */
	uptimeKumaSecret?: string;
	uptimeKumaAllowlistedMonitorIds: readonly string[];
	/** `WEBHOOK_GRAFANA_ALLOW_UNSIGNED=true`; false by default. */
	grafanaAllowUnsigned: boolean;
	/** Configured Grafana timestamp header; also drives mode selection. */
	grafanaTimestampHeader: string;
	binding: WebhookRouteBinding;
	repositoryId: string;
	branch: string;
	workflowDefinitionId: string;
	workflowVersion: number;
	fileOwnership: readonly string[];
	service?: string;
	/** Bounds how long an incident task may loop before the diff gate decides. */
	maxAgentTurns?: number;
	/** Declared wall-clock budget for the task, in milliseconds. */
	jobTimeoutMs?: number;
};

const GRAFANA_HEADER_NAME_PATTERN = /^[A-Za-z0-9-]{1,64}$/;
const SIGNOZ_MIN_SECRET_LENGTH = 16;

const settingsSchema = z
	.strictObject({
		signingSecret: z.string().min(WEBHOOK_MIN_SECRET_LENGTH).optional(),
		githubSecret: z.string().min(GITHUB_WEBHOOK_MIN_SECRET_LENGTH).optional(),
		sentrySecret: z.string().min(SENTRY_WEBHOOK_MIN_SECRET_LENGTH).optional(),
		grafanaSecret: z.string().min(GRAFANA_WEBHOOK_MIN_SECRET_LENGTH).optional(),
		pagerdutySecret: z
			.string()
			.min(PAGERDUTY_WEBHOOK_MIN_SECRET_LENGTH)
			.optional(),
		axiomSecret: z.string().min(AXIOM_WEBHOOK_MIN_SECRET_LENGTH).optional(),
		axiomHeaderName: z
			.string()
			.trim()
			.regex(AXIOM_WEBHOOK_HEADER_PATTERN, "invalid header name"),
		honeycombSecret: z
			.string()
			.min(HONEYCOMB_WEBHOOK_MIN_TOKEN_LENGTH)
			.optional(),
		honeycombTokenHeader: z
			.string()
			.trim()
			.regex(GRAFANA_HEADER_NAME_PATTERN, "invalid header name"),
		signozToken: z.string().min(SIGNOZ_MIN_SECRET_LENGTH).optional(),
		signozTokenHeader: z
			.string()
			.trim()
			.regex(GRAFANA_HEADER_NAME_PATTERN, "invalid header name"),
		signozBasicUser: z.string().trim().min(1).max(128).optional(),
		signozBasicPassword: z.string().min(SIGNOZ_MIN_SECRET_LENGTH).optional(),
		datadogSite: z.string().trim().min(1).max(256).optional(),
		newrelicAccountId: z
			.string()
			.trim()
			.regex(NEWRELIC_ACCOUNT_ID_PATTERN)
			.optional(),
		signozRuleId: z.string().trim().regex(SIGNOZ_RULE_ID_PATTERN).optional(),
		kubernetesCluster: z
			.string()
			.trim()
			.regex(KUBERNETES_CLUSTER_ID_PATTERN)
			.optional(),
		kubernetesNamespace: z
			.string()
			.trim()
			.regex(KUBERNETES_NAMESPACE_PATTERN)
			.optional(),
		uptimeKumaSecret: z.string().min(WEBHOOK_MIN_SECRET_LENGTH).optional(),
		uptimeKumaAllowlistedMonitorIds: z
			.array(z.string().trim().min(1).max(64))
			.max(100),
		grafanaAllowUnsigned: z.boolean(),
		grafanaTimestampHeader: z
			.string()
			.trim()
			.regex(GRAFANA_HEADER_NAME_PATTERN, "invalid header name"),
		organizationId: z.uuid(),
		actorId: z.uuid(),
		actorRole: z.enum(["owner", "admin", "member"]).default("member"),
		repositoryId: z.uuid(),
		branch: submitTaskSchema.shape.branch,
		workflowDefinitionId: z.uuid(),
		workflowVersion: z.number().int().min(1).max(2147483647),
		fileOwnership: submitTaskSchema.shape.fileOwnership,
		service: z.string().trim().min(1).max(128).optional(),
		maxAgentTurns: z.number().int().min(1).max(50).optional(),
		jobTimeoutMs: z.number().int().min(1000).max(3_600_000).optional(),
	})
	.refine(
		(v) =>
			(v.signozBasicUser === undefined) ===
			(v.signozBasicPassword === undefined),
		{ message: "signoz basic auth requires both user and password" },
	);

function commaListFrom(
	env: Record<string, string | undefined>,
	name: string,
): string[] {
	const raw = env[name];
	if (raw === undefined) return [];
	return raw
		.split(",")
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0);
}

function fileOwnershipFrom(env: Record<string, string | undefined>): string[] {
	return commaListFrom(env, WEBHOOK_FILE_OWNERSHIP_VARIABLE);
}

/**
 * An empty or whitespace secret is "not configured", not a zero-length key:
 * CI passes unset variables as empty strings. Each mode then fails closed on
 * its own instead of disabling the other mode's secret.
 */
function secretFrom(
	env: Record<string, string | undefined>,
	name: string,
): string | undefined {
	const value = env[name];
	return value === undefined || value.trim().length === 0 ? undefined : value;
}

/**
 * The explicit unsigned-Grafana opt-in. Only the literal `true` (trimmed,
 * case-insensitive) enables it; any other value — including a typo — stays
 * deny-by-default.
 */
function allowUnsignedFrom(env: Record<string, string | undefined>): boolean {
	return (
		env[WEBHOOK_GRAFANA_ALLOW_UNSIGNED_VARIABLE]?.trim().toLowerCase() ===
		"true"
	);
}

/** Configured timestamp header name, or the documented default. */
function headerNameFrom(
	env: Record<string, string | undefined>,
	variable: string,
	fallback: string,
): string {
	const raw = secretFrom(env, variable);
	return raw === undefined ? fallback : raw.trim();
}

/** Returns null when any required binding value is absent or invalid. */
export function readIncidentIntakeSettings(
	env: Record<string, string | undefined>,
): IncidentIntakeSettings | null {
	const signingSecret = secretFrom(env, WEBHOOK_SIGNING_SECRET_VARIABLE);
	const githubSecret = secretFrom(env, WEBHOOK_GITHUB_SECRET_VARIABLE);
	const sentrySecret = secretFrom(env, WEBHOOK_SENTRY_SECRET_VARIABLE);
	const grafanaSecret = secretFrom(env, WEBHOOK_GRAFANA_SECRET_VARIABLE);
	const pagerdutySecret = secretFrom(env, WEBHOOK_PAGERDUTY_SECRET_VARIABLE);
	const axiomSecret = secretFrom(env, WEBHOOK_AXIOM_SECRET_VARIABLE);
	const honeycombSecret = secretFrom(env, WEBHOOK_HONEYCOMB_SECRET_VARIABLE);
	const signozToken = secretFrom(env, WEBHOOK_SIGNOZ_TOKEN_VARIABLE);
	const signozBasicUser = secretFrom(env, WEBHOOK_SIGNOZ_BASIC_USER_VARIABLE);
	const signozBasicPassword = secretFrom(
		env,
		WEBHOOK_SIGNOZ_BASIC_PASSWORD_VARIABLE,
	);
	const uptimeKumaSecret = secretFrom(env, UPTIME_KUMA_WEBHOOK_TOKEN_VARIABLE);
	const datadogSite = secretFrom(env, WEBHOOK_DATADOG_SITE_VARIABLE);
	const newrelicAccountId = secretFrom(
		env,
		WEBHOOK_NEWRELIC_ACCOUNT_ID_VARIABLE,
	);
	const signozRuleId = secretFrom(env, WEBHOOK_SIGNOZ_RULE_ID_VARIABLE);
	const kubernetesCluster = secretFrom(
		env,
		WEBHOOK_KUBERNETES_CLUSTER_VARIABLE,
	);
	const kubernetesNamespace = secretFrom(
		env,
		WEBHOOK_KUBERNETES_NAMESPACE_VARIABLE,
	);
	const parsed = settingsSchema.safeParse({
		...(signingSecret === undefined ? {} : { signingSecret }),
		...(githubSecret === undefined ? {} : { githubSecret }),
		...(sentrySecret === undefined ? {} : { sentrySecret }),
		...(grafanaSecret === undefined ? {} : { grafanaSecret }),
		...(pagerdutySecret === undefined ? {} : { pagerdutySecret }),
		...(axiomSecret === undefined ? {} : { axiomSecret }),
		axiomHeaderName: headerNameFrom(
			env,
			WEBHOOK_AXIOM_HEADER_VARIABLE,
			DEFAULT_AXIOM_WEBHOOK_HEADER,
		),
		...(honeycombSecret === undefined ? {} : { honeycombSecret }),
		honeycombTokenHeader: headerNameFrom(
			env,
			WEBHOOK_HONEYCOMB_TOKEN_HEADER_VARIABLE,
			HONEYCOMB_WEBHOOK_TOKEN_HEADER,
		),
		...(signozToken === undefined ? {} : { signozToken }),
		signozTokenHeader: headerNameFrom(
			env,
			WEBHOOK_SIGNOZ_TOKEN_HEADER_VARIABLE,
			SIGNOZ_WEBHOOK_TOKEN_HEADER,
		),
		...(signozBasicUser === undefined ? {} : { signozBasicUser }),
		...(signozBasicPassword === undefined ? {} : { signozBasicPassword }),
		...(datadogSite === undefined ? {} : { datadogSite }),
		...(newrelicAccountId === undefined ? {} : { newrelicAccountId }),
		...(signozRuleId === undefined ? {} : { signozRuleId }),
		...(kubernetesCluster === undefined ? {} : { kubernetesCluster }),
		...(kubernetesNamespace === undefined ? {} : { kubernetesNamespace }),
		...(uptimeKumaSecret === undefined ? {} : { uptimeKumaSecret }),
		uptimeKumaAllowlistedMonitorIds: commaListFrom(
			env,
			UPTIME_KUMA_ALLOWLIST_MONITORS_VARIABLE,
		),
		grafanaAllowUnsigned: allowUnsignedFrom(env),
		grafanaTimestampHeader: headerNameFrom(
			env,
			GRAFANA_WEBHOOK_TIMESTAMP_HEADER_VARIABLE,
			GRAFANA_DEFAULT_TIMESTAMP_HEADER,
		),
		organizationId: env[WEBHOOK_ORGANIZATION_ID_VARIABLE],
		actorId: env[WEBHOOK_ACTOR_ID_VARIABLE],
		actorRole: env[WEBHOOK_ACTOR_ROLE_VARIABLE] ?? "member",
		repositoryId: env[WEBHOOK_REPOSITORY_ID_VARIABLE],
		branch: env[WEBHOOK_BRANCH_VARIABLE],
		workflowDefinitionId: env[WEBHOOK_WORKFLOW_DEFINITION_ID_VARIABLE],
		workflowVersion:
			env[WEBHOOK_WORKFLOW_VERSION_VARIABLE] === undefined
				? undefined
				: Number(env[WEBHOOK_WORKFLOW_VERSION_VARIABLE]),
		fileOwnership: fileOwnershipFrom(env),
		...(env[WEBHOOK_SERVICE_VARIABLE] === undefined
			? {}
			: { service: env[WEBHOOK_SERVICE_VARIABLE] }),
		maxAgentTurns:
			env[WEBHOOK_MAX_AGENT_TURNS_VARIABLE] === undefined
				? undefined
				: Number(env[WEBHOOK_MAX_AGENT_TURNS_VARIABLE]),
		jobTimeoutMs:
			env[WEBHOOK_JOB_TIMEOUT_MS_VARIABLE] === undefined
				? undefined
				: Number(env[WEBHOOK_JOB_TIMEOUT_MS_VARIABLE]),
	});
	if (!parsed.success) return null;
	const service = parsed.data.service;
	return {
		...(parsed.data.signingSecret === undefined
			? {}
			: { signingSecret: parsed.data.signingSecret }),
		...(parsed.data.githubSecret === undefined
			? {}
			: { githubSecret: parsed.data.githubSecret }),
		...(parsed.data.sentrySecret === undefined
			? {}
			: { sentrySecret: parsed.data.sentrySecret }),
		...(parsed.data.grafanaSecret === undefined
			? {}
			: { grafanaSecret: parsed.data.grafanaSecret }),
		...(parsed.data.pagerdutySecret === undefined
			? {}
			: { pagerdutySecret: parsed.data.pagerdutySecret }),
		...(parsed.data.axiomSecret === undefined
			? {}
			: { axiomSecret: parsed.data.axiomSecret }),
		axiomHeaderName: parsed.data.axiomHeaderName,
		...(parsed.data.honeycombSecret === undefined
			? {}
			: { honeycombSecret: parsed.data.honeycombSecret }),
		honeycombTokenHeader: parsed.data.honeycombTokenHeader,
		...(parsed.data.signozToken === undefined
			? {}
			: { signozToken: parsed.data.signozToken }),
		signozTokenHeader: parsed.data.signozTokenHeader,
		...(parsed.data.signozBasicUser === undefined
			? {}
			: { signozBasicUser: parsed.data.signozBasicUser }),
		...(parsed.data.signozBasicPassword === undefined
			? {}
			: { signozBasicPassword: parsed.data.signozBasicPassword }),
		...(parsed.data.datadogSite === undefined
			? {}
			: { datadogSite: parsed.data.datadogSite }),
		...(parsed.data.newrelicAccountId === undefined
			? {}
			: { newrelicAccountId: parsed.data.newrelicAccountId }),
		...(parsed.data.signozRuleId === undefined
			? {}
			: { signozRuleId: parsed.data.signozRuleId }),
		...(parsed.data.kubernetesCluster === undefined
			? {}
			: { kubernetesCluster: parsed.data.kubernetesCluster }),
		...(parsed.data.kubernetesNamespace === undefined
			? {}
			: { kubernetesNamespace: parsed.data.kubernetesNamespace }),
		...(parsed.data.uptimeKumaSecret === undefined
			? {}
			: { uptimeKumaSecret: parsed.data.uptimeKumaSecret }),
		uptimeKumaAllowlistedMonitorIds:
			parsed.data.uptimeKumaAllowlistedMonitorIds,
		grafanaAllowUnsigned: parsed.data.grafanaAllowUnsigned,
		grafanaTimestampHeader: parsed.data.grafanaTimestampHeader,
		binding: {
			organizationId: asOrganizationId(
				parsed.data.organizationId.toLowerCase(),
			),
			userId: asUserId(parsed.data.actorId.toLowerCase()),
			role: parsed.data.actorRole,
		},
		repositoryId: parsed.data.repositoryId.toLowerCase(),
		branch: parsed.data.branch,
		workflowDefinitionId: parsed.data.workflowDefinitionId.toLowerCase(),
		workflowVersion: parsed.data.workflowVersion,
		fileOwnership: parsed.data.fileOwnership,
		...(service === undefined ? {} : { service }),
		...(parsed.data.maxAgentTurns === undefined
			? {}
			: { maxAgentTurns: parsed.data.maxAgentTurns }),
		...(parsed.data.jobTimeoutMs === undefined
			? {}
			: { jobTimeoutMs: parsed.data.jobTimeoutMs }),
	};
}

let sql: PgSql | undefined;
let sqlUrl: string | undefined;
let store: ReturnType<typeof createPostgresStore> | undefined;
let incidentRepository: PostgresIncidentRepository | undefined;
let subscriptions: PostgresSubscriptionRegistry | undefined;
let deliveries: PostgresEventDeliveryLedger | undefined;
let autonomy: PostgresTaskAutonomyRecorder | undefined;
let repositoryLookup: PostgresSubscriptionRepositoryLookup | undefined;
let intake: ReturnType<typeof createIncidentIntake> | undefined;
/**
 * Process-local dedupe for the single-process deployment. A multi-instance
 * deployment must inject a SQL-backed store; the intake interface is the seam.
 */
const dedupe = createInMemoryIncidentDedupeStore();

type PostgresBundle = {
	database: PgSql;
	store: ReturnType<typeof createPostgresStore>;
	incidentRepository: PostgresIncidentRepository;
	subscriptions: PostgresSubscriptionRegistry;
	deliveries: PostgresEventDeliveryLedger;
	autonomy: PostgresTaskAutonomyRecorder;
	repositoryLookup: PostgresSubscriptionRepositoryLookup;
};

function getStore(databaseUrl: string): PostgresBundle {
	if (
		store !== undefined &&
		incidentRepository !== undefined &&
		subscriptions !== undefined &&
		deliveries !== undefined &&
		autonomy !== undefined &&
		repositoryLookup !== undefined &&
		sqlUrl === databaseUrl &&
		sql !== undefined
	)
		return {
			database: sql,
			store,
			incidentRepository,
			subscriptions,
			deliveries,
			autonomy,
			repositoryLookup,
		};
	sql = createDb(databaseUrl);
	sqlUrl = databaseUrl;
	store = createPostgresStore(sql);
	// Signal dedupe, the per-org cap, subscriptions and the delivery ledger share
	// the same connection pool.
	incidentRepository = new PostgresIncidentRepository(sql);
	subscriptions = new PostgresSubscriptionRegistry(sql);
	deliveries = new PostgresEventDeliveryLedger(sql);
	autonomy = new PostgresTaskAutonomyRecorder(sql);
	repositoryLookup = new PostgresSubscriptionRepositoryLookup(sql);
	return {
		database: sql,
		store,
		incidentRepository,
		subscriptions,
		deliveries,
		autonomy,
		repositoryLookup,
	};
}

/**
 * The declared task budget. Both bounds come from operator configuration and
 * are omitted when unset, so the submission defaults still apply.
 */
function budgetProperty(settings: IncidentIntakeSettings): {
	budget?: NonNullable<IncidentRepositoryRoute["budget"]>;
} {
	if (
		settings.maxAgentTurns === undefined &&
		settings.jobTimeoutMs === undefined
	) {
		return {};
	}
	return {
		budget: {
			...(settings.maxAgentTurns === undefined
				? {}
				: { maxAgentTurns: settings.maxAgentTurns }),
			...(settings.jobTimeoutMs === undefined
				? {}
				: { jobTimeoutMs: settings.jobTimeoutMs }),
		},
	};
}

export function incidentRepositoryRoute(
	settings: IncidentIntakeSettings,
	input: { organizationId: string; service: string },
): IncidentRepositoryRoute | null {
	if (input.organizationId !== settings.binding.organizationId) return null;
	if (settings.service !== undefined && input.service !== settings.service)
		return null;
	return {
		organizationId: settings.binding.organizationId,
		repositoryId: settings.repositoryId,
		branch: settings.branch,
		workflowDefinitionId: settings.workflowDefinitionId,
		workflowVersion: settings.workflowVersion,
		fileOwnership: settings.fileOwnership,
		...budgetProperty(settings),
	};
}

/**
 * Route resolution for the managed pipeline. A subscription may name a
 * repository other than the legacy env binding; that id is checked against
 * `repositories` under the caller's organization, so a foreign or unknown id
 * resolves to `null` (404) instead of crossing tenants. The worktree branch and
 * the pinned workflow still come from server-side configuration.
 */
async function resolveSubscriptionRoute(
	settings: IncidentIntakeSettings,
	lookup: PostgresSubscriptionRepositoryLookup,
	input: {
		organizationId: string;
		service: string;
		repositoryId?: string;
		baseBranch?: string;
	},
): Promise<IncidentRepositoryRoute | null> {
	const requested = input.repositoryId?.toLowerCase();
	if (requested === undefined || requested === settings.repositoryId) {
		return incidentRepositoryRoute(settings, {
			organizationId: input.organizationId,
			service: input.service,
		});
	}
	if (input.organizationId !== settings.binding.organizationId) return null;
	const defaultBranch = await lookup.defaultBranch({
		organizationId: settings.binding.organizationId,
		repositoryId: requested,
	});
	if (defaultBranch === null) return null;
	return {
		organizationId: settings.binding.organizationId,
		repositoryId: requested,
		branch: settings.branch,
		workflowDefinitionId: settings.workflowDefinitionId,
		workflowVersion: settings.workflowVersion,
		fileOwnership: settings.fileOwnership,
		...budgetProperty(settings),
	};
}

/**
 * At least one mode must be usable: any per-mode secret, or the explicit
 * unsigned-Grafana opt-in (which needs no secret).
 */
export function hasConfiguredIntakeMode(
	settings: IncidentIntakeSettings,
): boolean {
	return (
		settings.signingSecret !== undefined ||
		settings.githubSecret !== undefined ||
		settings.sentrySecret !== undefined ||
		settings.grafanaSecret !== undefined ||
		settings.pagerdutySecret !== undefined ||
		settings.axiomSecret !== undefined ||
		settings.honeycombSecret !== undefined ||
		settings.signozToken !== undefined ||
		settings.signozBasicPassword !== undefined ||
		settings.uptimeKumaSecret !== undefined ||
		settings.grafanaAllowUnsigned
	);
}

/**
 * Builds (once) the intake used by the route. Missing configuration fails
 * closed; the route maps that to 503 without detail. At least one mode must be
 * usable: any secret, or the explicit unsigned-Grafana opt-in.
 */
export function getIncidentIntake(
	env: Record<string, string | undefined> = process.env,
): ReturnType<typeof createIncidentIntake> {
	if (intake !== undefined) return intake;
	const settings = readIncidentIntakeSettings(env);
	const databaseUrl = env.DATABASE_URL;
	if (settings === null) throw new IncidentIntakeNotConfiguredError();
	if (
		!hasConfiguredIntakeMode(settings) ||
		databaseUrl === undefined ||
		databaseUrl.length === 0
	)
		throw new IncidentIntakeNotConfiguredError();
	const {
		database,
		store: taskStore,
		incidentRepository: signals,
		subscriptions: subscriptionRegistry,
		deliveries: deliveryLedger,
		autonomy: autonomyRecorder,
		repositoryLookup: subscriptionRepositories,
	} = getStore(databaseUrl);
	const service = createTaskService({
		// The verified route binding is the caller identity for this path.
		resolveScope: async () => settings.binding,
		getStore: async () => taskStore,
	});
	intake = createIncidentIntake({
		// Explicit null means "this mode is not configured"; a missing secret is
		// refused per mode rather than silently downgraded to another verifier.
		signingSecret: settings.signingSecret ?? null,
		githubSecret: settings.githubSecret ?? null,
		sentrySecret: settings.sentrySecret ?? null,
		grafanaSecret: settings.grafanaSecret ?? null,
		pagerdutySecret: settings.pagerdutySecret ?? null,
		axiomHeaderName: settings.axiomHeaderName,
		axiomSecret: settings.axiomSecret ?? null,
		honeycombTokenHeader: settings.honeycombTokenHeader,
		honeycombSecret: settings.honeycombSecret ?? null,
		signozCredentials: {
			basicUser: settings.signozBasicUser ?? null,
			basicPassword: settings.signozBasicPassword ?? null,
			token: settings.signozToken ?? null,
			tokenHeader: settings.signozTokenHeader,
		},
		datadogSite: settings.datadogSite ?? null,
		newrelicAccountId: settings.newrelicAccountId ?? null,
		signozRuleId: settings.signozRuleId ?? null,
		kubernetesCluster: settings.kubernetesCluster ?? null,
		kubernetesNamespace: settings.kubernetesNamespace ?? null,
		uptimeKumaSecret: settings.uptimeKumaSecret ?? null,
		uptimeKumaAllowlistedMonitorIds: settings.uptimeKumaAllowlistedMonitorIds,
		grafanaAllowUnsigned: settings.grafanaAllowUnsigned,
		grafanaTimestampHeader: settings.grafanaTimestampHeader,
		binding: settings.binding,
		resolveRepository: async (input) =>
			resolveSubscriptionRoute(settings, subscriptionRepositories, input),
		incidentRepository: signals,
		// Wave 23: subscription policy, delivery receipts and task autonomy.
		subscriptions: subscriptionRegistry,
		deliveries: deliveryLedger,
		recordTaskAutonomy: (input) => autonomyRecorder.record(input),
		dedupe,
		// One durable bucket per detected provider mode (600/min).
		rateLimits: new PostgresRateLimitRepository(database),
		submitTask: (input) => service.submit(input),
	});
	return intake;
}
