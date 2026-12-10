import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import type {
	CountActiveIncidentTasksInput,
	IncidentRepository,
	IncidentSignalInput,
} from "@isolate/db";
import {
	HONEYCOMB_DELIVERY_HEADER,
	HONEYCOMB_WEBHOOK_TOKEN_HEADER,
	parseConnectorIncidentFingerprint,
	SIGNOZ_WEBHOOK_TOKEN_HEADER,
	UPTIME_KUMA_TOKEN_HEADER,
} from "@isolate/integrations";
import {
	INTEGRATION_CONNECTOR_IDS,
	type IntegrationConnectorId,
} from "@isolate/shared";
import { localDemo } from "./caller-scope.server";
import { createInMemoryEventDeliveryLedger } from "./incident-delivery.server";
import {
	acceptIncident,
	createInMemoryIncidentDedupeStore,
	detectIncidentIntakeMode,
	INCIDENT_DEDUPE_WINDOW_MS,
	type IncidentIntakeDependencies,
	type IncidentRepositoryRoute,
} from "./incident-intake.server";
import { DEFAULT_AXIOM_WEBHOOK_HEADER } from "./incident-intake-connectors.server";
import { GRAFANA_DEFAULT_TIMESTAMP_HEADER } from "./incident-intake-grafana.server";
import {
	DEFAULT_SUBSCRIPTION_ENVIRONMENTS,
	DEFAULT_SUBSCRIPTION_MIN_SEVERITY,
	type IntegrationSubscriptionRecord,
	type SubscriptionRegistry,
} from "./incident-subscription.server";
import { harness, scope, workflowPin } from "./test-fixtures";
import {
	WEBHOOK_SIGNATURE_HEADER,
	WEBHOOK_TIMESTAMP_HEADER,
} from "./webhook-signature.server";

const NOW = 1_800_000_000_000;
const NOW_SECONDS = Math.floor(NOW / 1000);
const NOW_ISO = new Date(NOW).toISOString();

const SIGNING_SECRET = "fabricated-bridge-signing-secret-0123456789abcdef";
const GITHUB_SECRET = "fabricated-github-webhook-secret-0123456789";
const SENTRY_SECRET = "fabricated-sentry-secret-0123456789";
const GRAFANA_SECRET = "fabricated-grafana-secret-0123456789abcdef";
const PAGERDUTY_SECRET = "fabricated-pagerduty-secret-0123456789abcdef";
const AXIOM_SECRET = "fabricated-axiom-webhook-secret-012345";
const HONEYCOMB_SECRET = "fabricated-honeycomb-webhook-secret";
const SIGNOZ_TOKEN = "fabricated-signoz-webhook-token-01234";
const SIGNOZ_USER = "isolate-signoz";
const SIGNOZ_PASS = "fabricated-signoz-basic-password-99";
const UPTIME_KUMA_SECRET =
	"fabricated-uptime-kuma-bridge-token-0123456789abcdef";
const HEAD_SHA = "a".repeat(40);

const route: IncidentRepositoryRoute = {
	organizationId: scope.organizationId,
	repositoryId: localDemo.repositoryId,
	branch: "isolate/incident",
	workflowDefinitionId: workflowPin.workflowDefinitionId,
	workflowVersion: workflowPin.workflowVersion,
	fileOwnership: ["INCIDENT_REPORT.md"],
};

function fakeIncidentRepository() {
	const signals: IncidentSignalInput[] = [];
	const recorded = new Map<string, string>();
	const repository: IncidentRepository = {
		async recordIfNew(input) {
			signals.push(input);
			const bucket = Math.floor(
				(input.receivedAt ?? new Date(NOW)).getTime() /
					INCIDENT_DEDUPE_WINDOW_MS,
			);
			const key = `${input.organizationId}:${input.source}:${input.fingerprint}:${bucket}`;
			const existing = recorded.get(key);
			if (existing !== undefined)
				return { ok: true, signalId: existing, created: false };
			const signalId = crypto.randomUUID();
			recorded.set(key, signalId);
			return { ok: true, signalId, created: true };
		},
		async getLatestSignal() {
			return null;
		},
		async reserveIfNewUnderCap(input) {
			const recordedRow = await repository.recordIfNew(input);
			return { ...recordedRow, capped: false };
		},
		async countActiveIncidentTasks(input: CountActiveIncidentTasksInput) {
			void input;
			return 0;
		},
	};
	return { repository, signals };
}

function makeDeps(
	h: ReturnType<typeof harness>,
	options: {
		subscriptions?: IntegrationSubscriptionRecord[];
		ledger?: ReturnType<typeof createInMemoryEventDeliveryLedger>;
		managed?: boolean;
		overrides?: Partial<IncidentIntakeDependencies>;
	} = {},
) {
	const store = fakeIncidentRepository();
	const ledger = options.ledger ?? createInMemoryEventDeliveryLedger();
	const managed = options.managed ?? true;
	const registry: SubscriptionRegistry = {
		async listEnabled(input) {
			return (options.subscriptions ?? []).filter(
				(s) =>
					s.organizationId === input.organizationId &&
					s.connectorId === input.connectorId,
			);
		},
	};
	const deps: IncidentIntakeDependencies = {
		signingSecret: SIGNING_SECRET,
		githubSecret: GITHUB_SECRET,
		sentrySecret: SENTRY_SECRET,
		grafanaSecret: GRAFANA_SECRET,
		pagerdutySecret: PAGERDUTY_SECRET,
		grafanaAllowUnsigned: false,
		axiomHeaderName: DEFAULT_AXIOM_WEBHOOK_HEADER,
		axiomSecret: AXIOM_SECRET,
		honeycombTokenHeader: HONEYCOMB_WEBHOOK_TOKEN_HEADER,
		honeycombSecret: HONEYCOMB_SECRET,
		signozCredentials: {
			basicUser: SIGNOZ_USER,
			basicPassword: SIGNOZ_PASS,
			token: SIGNOZ_TOKEN,
			tokenHeader: SIGNOZ_WEBHOOK_TOKEN_HEADER,
		},
		datadogSite: "https://app.datadoghq.com",
		newrelicAccountId: "424242",
		signozRuleId: "rule-signoz-1",
		kubernetesCluster: "prod-us-east-1",
		kubernetesNamespace: "checkout",
		uptimeKumaSecret: UPTIME_KUMA_SECRET,
		uptimeKumaAllowlistedMonitorIds: ["42", "api-health"],
		binding: {
			organizationId: scope.organizationId,
			userId: scope.userId,
			role: "member",
		},
		resolveRepository: async () => route,
		incidentRepository: store.repository,
		...(managed
			? {
					subscriptions: registry,
					deliveries: ledger,
					recordTaskAutonomy: async () => undefined,
				}
			: {}),
		dedupe: createInMemoryIncidentDedupeStore(),
		submitTask: (input) => h.service.submit(input),
		now: () => new Date(NOW),
		...options.overrides,
	};
	return { deps, store, ledger };
}

function bridgeSignedDelivery(
	payload: unknown,
	options: {
		pathname?: string;
		secret?: string;
		timestamp?: number;
		extraHeaders?: Record<string, string>;
	} = {},
): { rawBody: string; headers: Headers; pathname?: string } {
	const rawBody =
		typeof payload === "string" ? payload : JSON.stringify(payload);
	const ts = String(options.timestamp ?? NOW_SECONDS);
	const sig = createHmac("sha256", options.secret ?? SIGNING_SECRET)
		.update(`${ts}.`)
		.update(rawBody)
		.digest("hex");
	const headers = new Headers(options.extraHeaders);
	headers.set(WEBHOOK_TIMESTAMP_HEADER, ts);
	headers.set(WEBHOOK_SIGNATURE_HEADER, `sha256=${sig}`);
	return {
		rawBody,
		headers,
		...(options.pathname ? { pathname: options.pathname } : {}),
	};
}

function subscription(
	connectorId: IntegrationConnectorId | "uptime-kuma",
	overrides: Partial<IntegrationSubscriptionRecord> = {},
): IntegrationSubscriptionRecord {
	return {
		id: `sub-${connectorId}`,
		organizationId: scope.organizationId,
		connectorId,
		displayName: `${connectorId} prod`,
		eventKinds: [],
		environmentAllowlist: [...DEFAULT_SUBSCRIPTION_ENVIRONMENTS],
		minSeverity: DEFAULT_SUBSCRIPTION_MIN_SEVERITY,
		repositoryId: null,
		baseBranch: null,
		autonomyLevel: "A2",
		enabled: true,
		...overrides,
	};
}

function expectCreated(result: Awaited<ReturnType<typeof acceptIncident>>) {
	if (!result.ok || !("taskId" in result)) {
		throw new Error(`Expected created task, got ${JSON.stringify(result)}`);
	}
	return result;
}

// ---------------------------------------------------------------------------
// Vendor payloads
// ---------------------------------------------------------------------------

function datadogRaw(transition?: string) {
	return {
		id: "dd-alert-901",
		title: "High checkout error rate",
		priority: "P1",
		alert_type: "error",
		...(transition ? { alert_transition: transition } : {}),
		date_happened: NOW_SECONDS - 30,
		tags: ["service:checkout-api", "env:production"],
		org: "acme",
		monitor_id: "987654",
	};
}

function newRelicRaw(
	state: "ACTIVATED" | "CLOSED" | "ACKNOWLEDGED" = "ACTIVATED",
) {
	return {
		id: "nr-issue-1",
		issueUrl: "https://one.newrelic.com/alerts-ai/issue/1",
		title: "Checkout API 5xx spike",
		priority: "CRITICAL",
		state,
		createdAt: new Date(NOW - 60_000).toISOString(),
		impactedEntities: [
			{
				guid: "MXxBUE18QVBQTElDQVRJT058MQ",
				name: "checkout-api",
				tags: [{ key: "env", values: ["production"] }],
			},
		],
		policyName: "Checkout Golden Signals",
		conditionName: "Error rate > 5%",
	};
}

function honeycombRaw(state: "triggered" | "resolved" | "ok" = "triggered") {
	return {
		dataset: "checkout",
		service: { name: "checkout-api" },
		environment: "production",
		trigger: {
			id: "trg-latency-1",
			name: "P95 latency above 500ms",
			state,
			threshold: { op: ">", value: 500 },
			url: "https://ui.honeycomb.io/checkout/triggers/trg-latency-1",
		},
		alert: {
			id: "alert-hc-1",
			state,
			timestamp: new Date(NOW - 30_000).toISOString(),
			url: "https://ui.honeycomb.io/checkout/alerts/alert-hc-1",
		},
		result: { value: 1200 },
	};
}

function axiomRaw(action = "triggered", state = "triggered") {
	return {
		action,
		monitor_id: "mon-ax-1",
		monitor_name: "Checkout API errors",
		dataset: "prod-logs",
		group: "checkout-api",
		state,
		value: 42,
		threshold: 10,
		timestamp: new Date(NOW - 45_000).toISOString(),
		service: "checkout-api",
		environment: "production",
		severity: "critical",
		url: "https://app.axiom.co/acme/monitors/mon-ax-1",
	};
}

function signozRaw(status: "firing" | "resolved" = "firing") {
	return {
		alerts: [
			{
				status,
				labels: {
					alertname: "CheckoutHighErrorRate",
					"service.name": "checkout-api",
					severity: "critical",
					environment: "production",
					rule_id: "rule-signoz-1",
				},
				annotations: { summary: "Error rate exceeded 5%" },
				startsAt: new Date(NOW - 60_000).toISOString(),
				generatorURL: "https://signoz.example.com/alerts/rules/rule-signoz-1",
				fingerprint: "sz-alert-fp-1",
			},
		],
		status,
		fingerprint: "sz-group-fp-1",
		version: "4",
	};
}

function kubernetesRaw(type: "Warning" | "Normal" = "Warning") {
	return {
		metadata: {
			name: "checkout-api-pod.evt1",
			namespace: "checkout",
			labels: {
				"app.kubernetes.io/name": "checkout-api",
				environment: "production",
			},
		},
		involvedObject: {
			kind: "Pod",
			name: "checkout-api-7c9f",
			namespace: "checkout",
		},
		reason: type === "Warning" ? "CrashLoopBackOff" : "Started",
		message:
			type === "Warning"
				? "Back-off restarting failed container"
				: "Started container checkout-api",
		type,
		count: 4,
		lastTimestamp: new Date(NOW - 20_000).toISOString(),
	};
}

function uptimeKumaRaw(status: "DOWN" | "UP" | "PENDING" = "DOWN") {
	return {
		monitorId: "42",
		monitorName: "checkout-api",
		status,
		environment: "production",
	};
}

describe("mode detection for all connectors and routes", () => {
	test("routes every vendor webhook subpath deterministically", () => {
		for (const vendor of [
			"github",
			"sentry",
			"grafana",
			"pagerduty",
			"datadog",
			"newrelic",
			"honeycomb",
			"axiom",
			"signoz",
			"kubernetes",
			"uptime-kuma",
		] as const) {
			expect(
				detectIncidentIntakeMode({}, { pathname: `/api/webhooks/${vendor}` }),
			).toBe(vendor);
			expect(
				detectIncidentIntakeMode({}, { pathname: `/api/webhooks/${vendor}/` }),
			).toBe(vendor);
		}
		expect(
			detectIncidentIntakeMode({}, { pathname: "/api/webhooks/custom-bridge" }),
		).toBe("generic");
	});

	test("detects extended vendor headers when path suffix is omitted", () => {
		expect(
			detectIncidentIntakeMode({ [UPTIME_KUMA_TOKEN_HEADER]: "tok" }),
		).toBe("uptime-kuma");
		expect(
			detectIncidentIntakeMode({ [HONEYCOMB_WEBHOOK_TOKEN_HEADER]: "tok" }),
		).toBe("honeycomb");
		expect(
			detectIncidentIntakeMode({ [HONEYCOMB_DELIVERY_HEADER]: "dlv-1" }),
		).toBe("honeycomb");
		expect(
			detectIncidentIntakeMode({ [SIGNOZ_WEBHOOK_TOKEN_HEADER]: "tok" }),
		).toBe("signoz");
		expect(
			detectIncidentIntakeMode(
				{ "x-custom-axiom": "tok" },
				{ axiomHeaderName: "x-custom-axiom" },
			),
		).toBe("axiom");
	});
});

describe("all 10 catalog connectors + uptime-kuma via signed bridge", () => {
	test("every catalog connector creates a task with valid source + parseable fingerprint even without explicit subscriptions", async () => {
		const signalsByConnector: Record<
			IntegrationConnectorId,
			Record<string, unknown>
		> = {
			github: {
				source: "github",
				kind: "workflow_failed",
				severity: "critical",
				service: "checkout-api",
				fingerprint: "github:owner/repo:run:1001",
				title: "CI workflow failed",
				summary: "Tests failed on main",
				links: [],
				receivedAt: NOW_ISO,
			},
			sentry: {
				source: "sentry",
				kind: "issue_created",
				severity: "high",
				service: "checkout-api",
				fingerprint: "sentry:acme:checkout:4501",
				title: "TypeError in checkout",
				summary: "Unhandled exception in handler",
				links: [],
				receivedAt: NOW_ISO,
			},
			grafana: {
				source: "grafana",
				kind: "alert_firing",
				severity: "critical",
				service: "checkout-api",
				fingerprint: "grafana:rule-1:abcdef0123456789",
				title: "Grafana high error rate",
				summary: "5xx rate above 5%",
				links: [],
				receivedAt: NOW_ISO,
			},
			pagerduty: {
				source: "pagerduty",
				kind: "incident.triggered",
				severity: "critical",
				service: "checkout-api",
				fingerprint: "pagerduty:PSVC123:PINC123",
				title: "PagerDuty high urgency",
				summary: "SLO burn alert",
				links: [],
				receivedAt: NOW_ISO,
			},
			datadog: {
				source: "datadog",
				kind: "alert_firing",
				severity: "critical",
				service: "checkout-api",
				fingerprint: "datadog:987654:abcdef0123456789",
				title: "Datadog monitor alert",
				summary: "Error rate exceeded",
				links: [],
				receivedAt: NOW_ISO,
			},
			newrelic: {
				source: "newrelic",
				kind: "alert_activated",
				severity: "critical",
				service: "checkout-api",
				fingerprint: "newrelic:0123456789abcdef0123456789abcdef",
				title: "New Relic alert activated",
				summary: "5xx rate above threshold",
				links: [],
				receivedAt: NOW_ISO,
			},
			honeycomb: {
				source: "honeycomb",
				kind: "trigger_triggered",
				severity: "high",
				service: "checkout-api",
				fingerprint: "honeycomb:checkout:trg-latency-1:triggered",
				title: "Honeycomb latency trigger",
				summary: "P95 latency > 500ms",
				links: [],
				receivedAt: NOW_ISO,
			},
			axiom: {
				source: "axiom",
				kind: "monitor_alert",
				severity: "critical",
				service: "checkout-api",
				fingerprint: "axiom:mon-ax-1:0123456789abcdef01234567",
				title: "Axiom monitor triggered",
				summary: "Error count spike",
				links: [],
				receivedAt: NOW_ISO,
			},
			signoz: {
				source: "signoz",
				kind: "alert_firing",
				severity: "critical",
				service: "checkout-api",
				fingerprint: "signoz:rule-signoz-1:0123456789abcdef",
				title: "SigNoz alert firing",
				summary: "High error rate",
				links: [],
				receivedAt: NOW_ISO,
			},
			kubernetes: {
				source: "kubernetes",
				kind: "pod_crashloop",
				severity: "critical",
				service: "checkout-api",
				fingerprint:
					"k8s:prod-us-east-1:checkout:Pod/checkout-api-7c9f:CrashLoopBackOff",
				title: "Pod CrashLoopBackOff",
				summary: "Back-off restarting container",
				links: [],
				receivedAt: NOW_ISO,
			},
		};

		for (const connectorId of INTEGRATION_CONNECTOR_IDS) {
			const h = harness();
			// Managed mode with NO subscriptions (the legacy fallback path that previously dropped provenance!)
			const { deps, store, ledger } = makeDeps(h, { subscriptions: [] });
			const res = expectCreated(
				await acceptIncident(
					deps,
					bridgeSignedDelivery(signalsByConnector[connectorId]),
				),
			);
			expect(res.deduped).toBe(false);
			expect(h.tasks.calls).toHaveLength(1);
			const task = h.tasks.calls[0];
			expect(task?.incidentSource).toBe(connectorId);
			expect(task?.incidentFingerprint).toBe(
				signalsByConnector[connectorId].fingerprint as string,
			);
			expect(store.signals).toHaveLength(1);
			expect(store.signals[0]?.source).toBe(connectorId);
			expect(ledger.rows()[0]?.status).toBe("task_created");
			if (connectorId !== "github") {
				const parsedRef = parseConnectorIncidentFingerprint(
					task?.incidentFingerprint ?? "",
				);
				expect(parsedRef?.source).toBe(connectorId);
			}
		}
	});

	test("raw vendor payloads forwarded via signed bridge normalize, create tasks with provenance, and resolve cleanly", async () => {
		const rawCases: Array<{
			vendor:
				| "datadog"
				| "newrelic"
				| "honeycomb"
				| "axiom"
				| "signoz"
				| "kubernetes";
			trigger: unknown;
			resolve: unknown;
			expectedResolveStatus: "task_updated" | "ignored";
		}> = [
			{
				vendor: "datadog",
				trigger: datadogRaw(),
				resolve: datadogRaw("Recovered"),
				expectedResolveStatus: "task_updated",
			},
			{
				vendor: "newrelic",
				trigger: newRelicRaw("ACTIVATED"),
				resolve: newRelicRaw("CLOSED"),
				expectedResolveStatus: "task_updated",
			},
			{
				vendor: "honeycomb",
				trigger: honeycombRaw("triggered"),
				resolve: honeycombRaw("resolved"),
				expectedResolveStatus: "task_updated",
			},
			{
				vendor: "axiom",
				trigger: axiomRaw("triggered", "triggered"),
				resolve: axiomRaw("resolved", "ok"),
				expectedResolveStatus: "task_updated",
			},
			{
				vendor: "signoz",
				trigger: signozRaw("firing"),
				resolve: signozRaw("resolved"),
				expectedResolveStatus: "task_updated",
			},
			{
				vendor: "kubernetes",
				trigger: kubernetesRaw("Warning"),
				resolve: kubernetesRaw("Normal"),
				// Normal/Started carries its own K8s reason, so it is ignored without opening a duplicate task.
				expectedResolveStatus: "ignored",
			},
		];

		for (const item of rawCases) {
			const h = harness();
			const { deps, ledger } = makeDeps(h, {
				subscriptions: [subscription(item.vendor)],
			});
			const created = expectCreated(
				await acceptIncident(
					deps,
					bridgeSignedDelivery(item.trigger, {
						pathname: `/api/webhooks/${item.vendor}`,
					}),
				),
			);
			const task = h.tasks.calls[0];
			expect(task?.incidentSource).toBe(item.vendor);
			const parsedRef = parseConnectorIncidentFingerprint(
				task?.incidentFingerprint ?? "",
			);
			expect(parsedRef?.source).toBe(item.vendor);

			const resolved = await acceptIncident(
				deps,
				bridgeSignedDelivery(item.resolve, {
					pathname: `/api/webhooks/${item.vendor}`,
					timestamp: NOW_SECONDS + 15,
					extraHeaders: { "x-webhook-id": `resolve-${item.vendor}` },
				}),
			);
			expect(resolved).toEqual({
				ok: true,
				accepted: false,
				deduped: false,
				throttled: false,
				ignored: true,
			});
			expect(h.tasks.calls).toHaveLength(1);
			const rows = ledger.rows();
			expect(rows[1]?.status).toBe(item.expectedResolveStatus);
			if (item.expectedResolveStatus === "task_updated") {
				expect(rows[1]?.reasonCode).toBe("LIFECYCLE_UPDATE");
				expect(rows[1]?.taskId).toBe(created.taskId);
			}
		}
	});
});

describe("direct vendor webhooks + security boundaries", () => {
	test("GitHub, Sentry, Grafana, and PagerDuty trigger via native webhooks", async () => {
		const h = harness();
		const { deps } = makeDeps(h, {
			subscriptions: [
				subscription("github"),
				subscription("sentry"),
				subscription("grafana"),
				subscription("pagerduty"),
			],
		});

		const ghBody = JSON.stringify({
			action: "completed",
			repository: {
				name: "checkout-api",
				full_name: "owner/checkout-api",
				default_branch: "main",
				html_url: "https://github.com/owner/checkout-api",
			},
			workflow_run: {
				id: 91,
				name: "CI",
				head_branch: "main",
				head_sha: HEAD_SHA,
				conclusion: "failure",
				html_url: "https://github.com/owner/checkout-api/actions/runs/91",
			},
		});
		const ghRes = expectCreated(
			await acceptIncident(deps, {
				rawBody: ghBody,
				headers: new Headers({
					"x-github-event": "workflow_run",
					"x-github-delivery": "gh-dlv-1",
					"x-hub-signature-256": `sha256=${createHmac("sha256", GITHUB_SECRET).update(ghBody).digest("hex")}`,
				}),
			}),
		);
		expect(ghRes.taskId).toBeDefined();

		const sentryBody = JSON.stringify({
			action: "created",
			issue: {
				id: "4501",
				shortId: "CHK-1",
				title: "TypeError: boom",
				level: "error",
				status: "unresolved",
				permalink: "https://sentry.io/organizations/acme/issues/4501/",
			},
			organization: { slug: "acme" },
			project: { id: "42", slug: "checkout-api" },
		});
		expectCreated(
			await acceptIncident(deps, {
				rawBody: sentryBody,
				headers: new Headers({
					"sentry-hook-resource": "issue",
					"sentry-hook-timestamp": String(NOW_SECONDS),
					"sentry-hook-signature": createHmac("sha256", SENTRY_SECRET)
						.update(sentryBody)
						.digest("hex"),
				}),
			}),
		);

		const grafanaBody = JSON.stringify({
			version: "1",
			status: "firing",
			alerts: [
				{
					status: "firing",
					labels: {
						alertname: "HighErrorRate",
						service: "checkout-api",
						environment: "production",
						severity: "critical",
						__rule_uid__: "rule-gf-1",
					},
					annotations: { summary: "5xx rate high" },
					startsAt: NOW_ISO,
				},
			],
		});
		expectCreated(
			await acceptIncident(deps, {
				rawBody: grafanaBody,
				headers: new Headers({
					[GRAFANA_DEFAULT_TIMESTAMP_HEADER]: String(NOW_SECONDS),
					"x-grafana-alerting-signature": createHmac("sha256", GRAFANA_SECRET)
						.update(`${NOW_SECONDS}:`)
						.update(grafanaBody)
						.digest("hex"),
				}),
			}),
		);

		const pdBody = JSON.stringify({
			event: {
				id: "evt-pd-1",
				event_type: "incident.triggered",
				resource_type: "incident",
				occurred_at: NOW_ISO,
				data: {
					id: "PINC777",
					status: "triggered",
					title: "Latency spike",
					urgency: "high",
					service: { id: "PSVC777", name: "checkout-api" },
					created_at: NOW_ISO,
					html_url: "https://acme.pagerduty.com/incidents/PINC777",
				},
			},
		});
		expectCreated(
			await acceptIncident(deps, {
				rawBody: pdBody,
				headers: new Headers({
					"x-pagerduty-signature": `v1=${createHmac("sha256", PAGERDUTY_SECRET).update(pdBody).digest("hex")}`,
				}),
			}),
		);

		expect(h.tasks.calls.map((c) => c.incidentSource)).toEqual([
			"github",
			"sentry",
			"grafana",
			"pagerduty",
		]);
	});

	test("Axiom, Honeycomb, SigNoz, and Uptime Kuma trigger directly via native webhooks", async () => {
		const h = harness();
		const { deps } = makeDeps(h, {
			subscriptions: [
				subscription("axiom"),
				subscription("honeycomb"),
				subscription("signoz"),
				subscription("uptime-kuma"),
			],
		});

		// Axiom direct shared header
		expectCreated(
			await acceptIncident(deps, {
				rawBody: JSON.stringify(axiomRaw()),
				headers: new Headers({
					[DEFAULT_AXIOM_WEBHOOK_HEADER]: AXIOM_SECRET,
				}),
				pathname: "/api/webhooks/axiom",
			}),
		);

		// Honeycomb direct webhook token
		expectCreated(
			await acceptIncident(deps, {
				rawBody: JSON.stringify(honeycombRaw()),
				headers: new Headers({
					[HONEYCOMB_WEBHOOK_TOKEN_HEADER]: HONEYCOMB_SECRET,
					[HONEYCOMB_DELIVERY_HEADER]: "hc-dlv-100",
				}),
				pathname: "/api/webhooks/honeycomb",
			}),
		);

		// SigNoz direct via token header AND Basic auth
		expectCreated(
			await acceptIncident(deps, {
				rawBody: JSON.stringify(signozRaw()),
				headers: new Headers({
					[SIGNOZ_WEBHOOK_TOKEN_HEADER]: SIGNOZ_TOKEN,
				}),
				pathname: "/api/webhooks/signoz",
			}),
		);
		const basicAuth = `Basic ${Buffer.from(`${SIGNOZ_USER}:${SIGNOZ_PASS}`).toString("base64")}`;
		expectCreated(
			await acceptIncident(deps, {
				rawBody: JSON.stringify({
					...signozRaw(),
					alerts: [
						{
							...signozRaw().alerts[0],
							labels: {
								...signozRaw().alerts[0].labels,
								rule_id: "rule-signoz-basic-2",
							},
						},
					],
				}),
				headers: new Headers({ authorization: basicAuth }),
				pathname: "/api/webhooks/signoz",
			}),
		);

		// Uptime Kuma direct bearer token
		expectCreated(
			await acceptIncident(deps, {
				rawBody: JSON.stringify(uptimeKumaRaw("DOWN")),
				headers: new Headers({
					authorization: `Bearer ${UPTIME_KUMA_SECRET}`,
				}),
				pathname: "/api/webhooks/uptime-kuma",
			}),
		);

		expect(h.tasks.calls.map((c) => c.incidentSource)).toEqual([
			"axiom",
			"honeycomb",
			"signoz",
			"signoz",
			"generic",
		]);
		expect(h.tasks.calls[4]?.incidentFingerprint).toBe("uptimekuma:42:down");
	});

	test("refuses unauthenticated native payloads on Datadog, New Relic, and Kubernetes", async () => {
		const h = harness();
		const { deps } = makeDeps(h);

		for (const [vendor, body] of [
			["datadog", datadogRaw()],
			["newrelic", newRelicRaw()],
			["kubernetes", kubernetesRaw()],
		] as const) {
			expect(
				await acceptIncident(deps, {
					rawBody: JSON.stringify(body),
					headers: new Headers(),
					pathname: `/api/webhooks/${vendor}`,
				}),
			).toEqual({ ok: false, code: "UNAUTHORIZED" });
		}
		expect(h.tasks.calls).toHaveLength(0);
	});

	test("fails closed (503/401) and rejects cross-source bridge spoofing", async () => {
		const h = harness();
		const { deps: unconfigured } = makeDeps(h, {
			overrides: {
				signingSecret: null,
				axiomSecret: null,
				honeycombSecret: null,
				signozCredentials: null,
				uptimeKumaSecret: null,
			},
		});

		expect(
			await acceptIncident(unconfigured, {
				rawBody: JSON.stringify(axiomRaw()),
				headers: new Headers({ [DEFAULT_AXIOM_WEBHOOK_HEADER]: AXIOM_SECRET }),
				pathname: "/api/webhooks/axiom",
			}),
		).toEqual({ ok: false, code: "UNAVAILABLE" });

		expect(
			await acceptIncident(unconfigured, {
				rawBody: JSON.stringify(honeycombRaw()),
				headers: new Headers({
					[HONEYCOMB_WEBHOOK_TOKEN_HEADER]: HONEYCOMB_SECRET,
				}),
				pathname: "/api/webhooks/honeycomb",
			}),
		).toEqual({ ok: false, code: "UNAVAILABLE" });

		expect(
			await acceptIncident(unconfigured, {
				rawBody: JSON.stringify(signozRaw()),
				headers: new Headers({ [SIGNOZ_WEBHOOK_TOKEN_HEADER]: SIGNOZ_TOKEN }),
				pathname: "/api/webhooks/signoz",
			}),
		).toEqual({ ok: false, code: "UNAVAILABLE" });

		expect(
			await acceptIncident(unconfigured, {
				rawBody: JSON.stringify(uptimeKumaRaw()),
				headers: new Headers({ authorization: `Bearer ${UPTIME_KUMA_SECRET}` }),
				pathname: "/api/webhooks/uptime-kuma",
			}),
		).toEqual({ ok: false, code: "UNAVAILABLE" });

		const { deps: configured } = makeDeps(h);
		expect(
			await acceptIncident(configured, {
				rawBody: JSON.stringify(axiomRaw()),
				headers: new Headers({
					[DEFAULT_AXIOM_WEBHOOK_HEADER]: "wrong-axiom-secret",
				}),
				pathname: "/api/webhooks/axiom",
			}),
		).toEqual({ ok: false, code: "UNAUTHORIZED" });

		// Sending a Sentry IncidentSignal to /api/webhooks/datadog must fail 400
		expect(
			await acceptIncident(
				configured,
				bridgeSignedDelivery(
					{
						source: "sentry",
						kind: "issue_created",
						severity: "high",
						service: "checkout-api",
						fingerprint: "sentry:acme:chk:1",
						title: "Spoofed source",
						summary: "Wrong vendor path",
						links: [],
						receivedAt: NOW_ISO,
					},
					{ pathname: "/api/webhooks/datadog" },
				),
			),
		).toEqual({ ok: false, code: "INVALID_INPUT" });

		expect(h.tasks.calls).toHaveLength(0);
	});

	test("direct resolved lifecycle events update prior task without duplicates", async () => {
		const h = harness();
		const { deps, ledger } = makeDeps(h, {
			subscriptions: [
				subscription("axiom"),
				subscription("honeycomb"),
				subscription("signoz"),
				subscription("uptime-kuma"),
			],
		});

		const axCreated = expectCreated(
			await acceptIncident(deps, {
				rawBody: JSON.stringify(axiomRaw("triggered", "triggered")),
				headers: new Headers({
					[DEFAULT_AXIOM_WEBHOOK_HEADER]: AXIOM_SECRET,
					"x-webhook-id": "ax-1",
				}),
				pathname: "/api/webhooks/axiom",
			}),
		);
		await acceptIncident(deps, {
			rawBody: JSON.stringify(axiomRaw("resolved", "ok")),
			headers: new Headers({
				[DEFAULT_AXIOM_WEBHOOK_HEADER]: AXIOM_SECRET,
				"x-webhook-id": "ax-2",
			}),
			pathname: "/api/webhooks/axiom",
		});

		const hcCreated = expectCreated(
			await acceptIncident(deps, {
				rawBody: JSON.stringify(honeycombRaw("triggered")),
				headers: new Headers({
					[HONEYCOMB_WEBHOOK_TOKEN_HEADER]: HONEYCOMB_SECRET,
					[HONEYCOMB_DELIVERY_HEADER]: "hc-1",
				}),
				pathname: "/api/webhooks/honeycomb",
			}),
		);
		await acceptIncident(deps, {
			rawBody: JSON.stringify(honeycombRaw("resolved")),
			headers: new Headers({
				[HONEYCOMB_WEBHOOK_TOKEN_HEADER]: HONEYCOMB_SECRET,
				[HONEYCOMB_DELIVERY_HEADER]: "hc-2",
			}),
			pathname: "/api/webhooks/honeycomb",
		});

		const szCreated = expectCreated(
			await acceptIncident(deps, {
				rawBody: JSON.stringify(signozRaw("firing")),
				headers: new Headers({
					[SIGNOZ_WEBHOOK_TOKEN_HEADER]: SIGNOZ_TOKEN,
					"x-webhook-id": "sz-1",
				}),
				pathname: "/api/webhooks/signoz",
			}),
		);
		await acceptIncident(deps, {
			rawBody: JSON.stringify(signozRaw("resolved")),
			headers: new Headers({
				[SIGNOZ_WEBHOOK_TOKEN_HEADER]: SIGNOZ_TOKEN,
				"x-webhook-id": "sz-2",
			}),
			pathname: "/api/webhooks/signoz",
		});

		const ukCreated = expectCreated(
			await acceptIncident(deps, {
				rawBody: JSON.stringify(uptimeKumaRaw("DOWN")),
				headers: new Headers({
					authorization: `Bearer ${UPTIME_KUMA_SECRET}`,
					"x-webhook-id": "uk-1",
				}),
				pathname: "/api/webhooks/uptime-kuma",
			}),
		);
		await acceptIncident(deps, {
			rawBody: JSON.stringify(uptimeKumaRaw("UP")),
			headers: new Headers({
				authorization: `Bearer ${UPTIME_KUMA_SECRET}`,
				"x-webhook-id": "uk-2",
			}),
			pathname: "/api/webhooks/uptime-kuma",
		});

		expect(h.tasks.calls).toHaveLength(4);
		const rows = ledger.rows();
		expect(
			rows.filter((r) => r.status === "task_updated").map((r) => r.taskId),
		).toEqual([
			axCreated.taskId,
			hcCreated.taskId,
			szCreated.taskId,
			ukCreated.taskId,
		]);
	});

	test("unmanaged mode also preserves provenance and enforces dedupe across extended connectors", async () => {
		const h = harness();
		const { deps } = makeDeps(h, { managed: false });
		const first = expectCreated(
			await acceptIncident(
				deps,
				bridgeSignedDelivery(datadogRaw(), {
					pathname: "/api/webhooks/datadog",
				}),
			),
		);
		const replay = await acceptIncident(
			deps,
			bridgeSignedDelivery(datadogRaw(), {
				pathname: "/api/webhooks/datadog",
				timestamp: NOW_SECONDS + 30,
			}),
		);
		expect(replay).toEqual({
			ok: true,
			taskId: first.taskId,
			jobId: first.jobId,
			deduped: true,
		});
		expect(h.tasks.calls).toHaveLength(1);
		expect(h.tasks.calls[0]?.incidentSource).toBe("datadog");
	});
});
