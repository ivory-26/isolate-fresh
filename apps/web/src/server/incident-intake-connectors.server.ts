import "@tanstack/react-start/server-only";
import {
	AXIOM_WEBHOOK_HEADER_PATTERN,
	AXIOM_WEBHOOK_MAX_BODY_BYTES,
	axiomIncidentFingerprint,
	axiomSeverityOf,
	DATADOG_WEBHOOK_MAX_BODY_BYTES,
	datadogIncidentFingerprint,
	datadogSeverityOf,
	HONEYCOMB_ALERT_MAX_AGE_MS,
	HONEYCOMB_ALERT_MAX_FUTURE_MS,
	HONEYCOMB_WEBHOOK_MAX_BODY_BYTES,
	HONEYCOMB_WEBHOOK_MIN_TOKEN_LENGTH,
	HONEYCOMB_WEBHOOK_TOKEN_HEADER,
	honeycombIncidentFingerprint,
	honeycombIncidentSeverity,
	isAxiomAlertFresh,
	isNewRelicPayloadFresh,
	KUBERNETES_CLUSTER_ID_PATTERN,
	kubernetesEventSchema,
	kubernetesIncidentFingerprint,
	kubernetesReasonRule,
	kubernetesSeverityForReason,
	NEWRELIC_ACCOUNT_ID_PATTERN,
	NEWRELIC_WEBHOOK_MAX_BODY_BYTES,
	newRelicIncidentFingerprint,
	newRelicSeverityOf,
	normalizeAxiomIncident,
	normalizeDatadogIncident,
	normalizeHoneycombIncident,
	normalizeKubernetesEvent,
	normalizeNewRelicIncident,
	normalizeSignozIncident,
	parseAxiomWebhookPayload,
	parseDatadogWebhookAlert,
	parseNewRelicVerifiedPayload,
	parseSignozWebhookPayload,
	readHoneycombHeader,
	SIGNOZ_WEBHOOK_MAX_BODY_BYTES,
	SIGNOZ_WEBHOOK_TOKEN_HEADER,
	type SignozAlert,
	signozIncidentFingerprint,
	signozRuleIdOf,
	signozSeverityOf,
	verifyAxiomWebhook,
	verifyDatadogWebhook,
	verifyHoneycombDelivery,
	verifyHoneycombWebhookToken,
	verifyNewRelicWebhook,
	verifySignozDelivery,
} from "@isolate/integrations";
import {
	type IncidentSeverity,
	type IncidentSignal,
	incidentSignalSchema,
} from "@isolate/shared";
import { z } from "zod";
import {
	type ConnectorEventHints,
	type EventDeliveryVerification,
	normalizeDeliveryId,
} from "./incident-delivery.server";
import {
	readWebhookHeader,
	verifyWebhookSignature,
	WEBHOOK_SIGNATURE_HEADER,
	WEBHOOK_TIMESTAMP_HEADER,
} from "./webhook-signature.server";

export const BRIDGE_CONNECTOR_MODES = [
	"datadog",
	"newrelic",
	"honeycomb",
	"axiom",
	"signoz",
	"kubernetes",
] as const;

export type BridgeConnectorMode = (typeof BRIDGE_CONNECTOR_MODES)[number];

export type ConnectorHeaderReader = (name: string) => string | null | undefined;

export type SignozCredentialsConfig = {
	readonly basicUser?: string | null;
	readonly basicPassword?: string | null;
	readonly token?: string | null;
	readonly tokenHeader?: string | null;
};

export type ConnectorAdapterConfig = {
	readonly signingSecret?: string | null;
	readonly axiomHeaderName?: string | null;
	readonly axiomSecret?: string | null;
	readonly honeycombTokenHeader?: string | null;
	readonly honeycombSecret?: string | null;
	readonly signozCredentials?: SignozCredentialsConfig | null;
	readonly datadogSite?: string | null;
	readonly newrelicAccountId?: string | null;
	readonly signozRuleId?: string | null;
	readonly kubernetesCluster?: string | null;
	readonly kubernetesNamespace?: string | null;
	readonly kubernetesProduction?: boolean;
};

export type ConnectorIngestInput = {
	readonly mode: BridgeConnectorMode;
	readonly rawBody: string | Uint8Array;
	readonly headers:
		| Headers
		| Readonly<Record<string, string | null | undefined>>;
	readonly nowMs: number;
	readonly config: ConnectorAdapterConfig;
};

export type ConnectorAdapterResult =
	| {
			readonly ok: true;
			readonly kind: "signal";
			readonly signal: IncidentSignal;
			readonly verification: EventDeliveryVerification;
			readonly eventHints: ConnectorEventHints;
			readonly deliveryId: string | null;
			readonly parsedBody: unknown;
	  }
	| {
			readonly ok: true;
			readonly kind: "ignored";
			readonly verification: EventDeliveryVerification;
			readonly eventHints: ConnectorEventHints;
			readonly deliveryId: string | null;
			readonly parsedBody: unknown;
	  }
	| {
			readonly ok: false;
			readonly code:
				| "UNAUTHORIZED"
				| "PAYLOAD_TOO_LARGE"
				| "INVALID_INPUT"
				| "UNAVAILABLE";
			readonly verification: EventDeliveryVerification;
			readonly reasonCode: "SIGNATURE_REJECTED" | "INVALID_PAYLOAD" | null;
			readonly parsedBody?: unknown;
	  };

export const DEFAULT_AXIOM_WEBHOOK_HEADER = "x-axiom-webhook-token";
const DEFAULT_NEWRELIC_ACCOUNT_ID = "1";
const SIGNOZ_MAX_ALERT_AGE_MS = 15 * 60 * 1000;
const SIGNOZ_MAX_ALERT_FUTURE_MS = 5 * 60 * 1000;

const honeycombAlertStateSchema = z.enum([
	"triggered",
	"firing",
	"critical",
	"warning",
	"ok",
	"resolved",
	"recovered",
]);

const honeycombWebhookEnvelopeSchema = z
	.strictObject({
		dataset: z
			.string()
			.trim()
			.min(1)
			.max(64)
			.regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
		service: z.strictObject({
			name: z
				.string()
				.trim()
				.min(1)
				.max(128)
				.regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/),
		}),
		environment: z
			.string()
			.trim()
			.min(1)
			.max(64)
			.regex(/^[A-Za-z0-9._-]+$/)
			.optional(),
		trigger: z.strictObject({
			id: z
				.string()
				.trim()
				.min(1)
				.max(64)
				.regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
			name: z.string().trim().min(1).max(200),
			description: z.string().max(2000).optional(),
			url: z.string().max(512).optional(),
			threshold: z
				.strictObject({
					op: z.enum([">", ">=", "<", "<="]),
					value: z.number().finite(),
				})
				.optional(),
			state: honeycombAlertStateSchema,
		}),
		alert: z
			.strictObject({
				id: z.string().trim().min(1).max(128).optional(),
				state: honeycombAlertStateSchema.optional(),
				timestamp: z.iso.datetime({ offset: true }).optional(),
				url: z.string().max(512).optional(),
			})
			.optional(),
		timestamp: z.iso.datetime({ offset: true }).optional(),
		result: z
			.strictObject({ value: z.number().finite().optional() })
			.optional(),
	})
	.superRefine((value, ctx) => {
		if ((value.alert?.timestamp ?? value.timestamp) === undefined) {
			ctx.addIssue({
				code: "custom",
				message: "honeycomb alert timestamp is required",
				path: ["timestamp"],
			});
		}
	});

const AXIOM_RESOLVED_ACTIONS = new Set([
	"resolved",
	"resolve",
	"recovered",
	"recovery",
	"ok",
	"normal",
]);

export function readIntakeHeader(
	headers: ConnectorIngestInput["headers"],
	name: string,
): string | null {
	const value = readWebhookHeader(headers, name);
	return typeof value === "string" && value.trim().length > 0
		? value.trim()
		: null;
}

export function intakeBodyByteLength(rawBody: string | Uint8Array): number {
	return typeof rawBody === "string"
		? new TextEncoder().encode(rawBody).byteLength
		: rawBody.byteLength;
}

export function parseIntakeJsonBody(
	rawBody: string | Uint8Array,
): unknown | undefined {
	try {
		const text =
			typeof rawBody === "string" ? rawBody : new TextDecoder().decode(rawBody);
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

function environmentInfo(rawEnv: string | null | undefined): {
	environment: string | null;
	production: boolean;
} {
	if (typeof rawEnv !== "string" || rawEnv.trim().length === 0) {
		return { environment: null, production: true };
	}
	const normalized = rawEnv.trim().toLowerCase().slice(0, 64);
	return {
		environment: normalized,
		production: normalized === "production" || normalized === "prod",
	};
}

function defaultDeliveryId(
	headers: ConnectorIngestInput["headers"],
): string | null {
	return (
		normalizeDeliveryId(
			readIntakeHeader(headers, "x-webhook-id") ??
				readIntakeHeader(headers, "x-delivery-id") ??
				readIntakeHeader(headers, "x-isolate-delivery-id"),
		) ?? null
	);
}

export function isBridgeConnectorMode(
	value: string,
): value is BridgeConnectorMode {
	return (BRIDGE_CONNECTOR_MODES as readonly string[]).includes(value);
}

function verifyBridgeHmac(
	input: ConnectorIngestInput,
):
	| { ok: true }
	| { ok: false; code: "UNAUTHORIZED" | "PAYLOAD_TOO_LARGE" | "UNAVAILABLE" } {
	const check = verifyWebhookSignature({
		rawBody: input.rawBody,
		timestamp: readIntakeHeader(input.headers, WEBHOOK_TIMESTAMP_HEADER),
		signature: readIntakeHeader(input.headers, WEBHOOK_SIGNATURE_HEADER),
		secret: input.config.signingSecret,
		now: input.nowMs,
	});
	if (check.ok) return { ok: true };
	switch (check.reason) {
		case "not_configured":
			return { ok: false, code: "UNAVAILABLE" };
		case "body_too_large":
			return { ok: false, code: "PAYLOAD_TOO_LARGE" };
		default:
			return { ok: false, code: "UNAUTHORIZED" };
	}
}

function hasBridgeHmacHeaders(
	headers: ConnectorIngestInput["headers"],
): boolean {
	return (
		readIntakeHeader(headers, WEBHOOK_TIMESTAMP_HEADER) !== null ||
		readIntakeHeader(headers, WEBHOOK_SIGNATURE_HEADER) !== null
	);
}

function signalHintsFromNormalized(
	signal: IncidentSignal,
	environment: string | null = null,
): ConnectorEventHints {
	const env = environmentInfo(environment);
	return {
		environment: env.environment,
		production: env.production,
		branch: null,
		baseBranch: null,
		lifecycle: "open",
		fingerprint: signal.fingerprint,
		severity: signal.severity,
	};
}

function tryAcceptPreNormalizedBridgeSignal(
	mode: BridgeConnectorMode,
	parsedBody: unknown,
	deliveryId: string | null,
): ConnectorAdapterResult | null {
	if (
		typeof parsedBody !== "object" ||
		parsedBody === null ||
		Array.isArray(parsedBody)
	) {
		return null;
	}
	const record = parsedBody as Record<string, unknown>;
	if (record.source === undefined) return null;
	const parsed = incidentSignalSchema.safeParse(parsedBody);
	if (!parsed.success) return null;
	if (parsed.data.source !== mode) {
		return {
			ok: false,
			code: "INVALID_INPUT",
			verification: "shared_hmac",
			reasonCode: "INVALID_PAYLOAD",
			parsedBody,
		};
	}
	return {
		ok: true,
		kind: "signal",
		signal: parsed.data,
		verification: "shared_hmac",
		eventHints: signalHintsFromNormalized(parsed.data),
		deliveryId,
		parsedBody,
	};
}

function datadogEnvironmentFromTags(tags: readonly string[]): string | null {
	for (const tag of tags) {
		const sep = tag.indexOf(":");
		if (sep <= 0) continue;
		const key = tag.slice(0, sep).trim().toLowerCase();
		if (key === "env" || key === "environment") {
			const val = tag.slice(sep + 1).trim();
			if (val.length > 0) return val;
		}
	}
	return null;
}

function handleDatadogPayload(
	input: ConnectorIngestInput,
	parsedBody: unknown,
	verification: EventDeliveryVerification,
	deliveryId: string | null,
): ConnectorAdapterResult {
	const check = verifyDatadogWebhook({
		rawBody: input.rawBody,
		bridgeVerified: verification === "shared_hmac",
		maxBodyBytes: DATADOG_WEBHOOK_MAX_BODY_BYTES,
	});
	if (!check.ok) {
		return {
			ok: false,
			code:
				check.reason === "body_too_large"
					? "PAYLOAD_TOO_LARGE"
					: "UNAUTHORIZED",
			verification,
			reasonCode: "SIGNATURE_REJECTED",
			parsedBody,
		};
	}
	if (check.status !== "bridge_verified") {
		return {
			ok: false,
			code: "UNAUTHORIZED",
			verification,
			reasonCode: "SIGNATURE_REJECTED",
			parsedBody,
		};
	}
	const alert = parseDatadogWebhookAlert(parsedBody);
	if (alert === null) {
		return {
			ok: false,
			code: "INVALID_INPUT",
			verification,
			reasonCode: "INVALID_PAYLOAD",
			parsedBody,
		};
	}
	const env = environmentInfo(datadogEnvironmentFromTags(alert.tags));
	const monitorId = alert.monitorId ?? alert.incidentId ?? alert.id;
	const fingerprint = datadogIncidentFingerprint({
		monitorId,
		tags: alert.tags,
	});
	const severity = datadogSeverityOf(alert.priority);
	if (alert.alertTransition?.trim().toLowerCase() === "recovered") {
		return {
			ok: true,
			kind: "ignored",
			verification,
			eventHints: {
				environment: env.environment,
				production: env.production,
				branch: null,
				baseBranch: null,
				lifecycle: "resolved",
				fingerprint,
				severity,
			},
			deliveryId,
			parsedBody,
		};
	}
	const receivedAt = new Date(input.nowMs).toISOString();
	const signal = normalizeDatadogIncident(parsedBody, {
		site: input.config.datadogSite ?? undefined,
		receivedAt,
	});
	if (signal === null) {
		return {
			ok: false,
			code: "INVALID_INPUT",
			verification,
			reasonCode: "INVALID_PAYLOAD",
			parsedBody,
		};
	}
	return {
		ok: true,
		kind: "signal",
		signal,
		verification,
		eventHints: {
			environment: env.environment,
			production: env.production,
			branch: null,
			baseBranch: null,
			lifecycle: "open",
			fingerprint: signal.fingerprint,
			severity: signal.severity,
		},
		deliveryId,
		parsedBody,
	};
}

function handleNewRelicPayload(
	input: ConnectorIngestInput,
	parsedBody: unknown,
	verification: EventDeliveryVerification,
	deliveryId: string | null,
): ConnectorAdapterResult {
	const check = verifyNewRelicWebhook({
		rawBody: input.rawBody,
		headers: input.headers,
		bridgeVerified: verification === "shared_hmac",
		maxBodyBytes: NEWRELIC_WEBHOOK_MAX_BODY_BYTES,
	});
	if (!check.ok) {
		return {
			ok: false,
			code:
				check.reason === "body_too_large"
					? "PAYLOAD_TOO_LARGE"
					: "UNAUTHORIZED",
			verification,
			reasonCode: "SIGNATURE_REJECTED",
			parsedBody,
		};
	}
	if (check.status !== "bridge_verified") {
		return {
			ok: false,
			code: "UNAUTHORIZED",
			verification,
			reasonCode: "SIGNATURE_REJECTED",
			parsedBody,
		};
	}
	const rawText =
		typeof input.rawBody === "string"
			? input.rawBody
			: new TextDecoder().decode(input.rawBody);
	const payload = parseNewRelicVerifiedPayload(rawText);
	if (payload === null) {
		return {
			ok: false,
			code: "INVALID_INPUT",
			verification,
			reasonCode: "INVALID_PAYLOAD",
			parsedBody,
		};
	}
	if (!isNewRelicPayloadFresh(payload.createdAt, input.nowMs)) {
		return {
			ok: false,
			code: "UNAUTHORIZED",
			verification,
			reasonCode: "SIGNATURE_REJECTED",
			parsedBody,
		};
	}
	const rawAccountId = input.config.newrelicAccountId?.trim();
	const accountId =
		rawAccountId && NEWRELIC_ACCOUNT_ID_PATTERN.test(rawAccountId)
			? rawAccountId
			: DEFAULT_NEWRELIC_ACCOUNT_ID;
	const entity = payload.impactedEntities[0];
	const entityIdentity =
		entity === undefined ? "entity" : (entity.guid ?? entity.id ?? entity.name);
	const fingerprint = newRelicIncidentFingerprint({
		accountId,
		policyName: payload.policyName,
		conditionName: payload.conditionName,
		entityIdentity,
	});
	const severity = newRelicSeverityOf(payload.priority);
	if (payload.state === "CLOSED" || payload.state === "ACKNOWLEDGED") {
		return {
			ok: true,
			kind: "ignored",
			verification,
			eventHints: {
				environment: null,
				production: true,
				branch: null,
				baseBranch: null,
				lifecycle: payload.state === "CLOSED" ? "resolved" : "acknowledged",
				fingerprint,
				severity,
			},
			deliveryId,
			parsedBody,
		};
	}
	const signal = normalizeNewRelicIncident(payload, {
		accountId,
		receivedAt: new Date(input.nowMs).toISOString(),
		nowMs: input.nowMs,
	});
	if (signal === null) {
		return {
			ok: false,
			code: "INVALID_INPUT",
			verification,
			reasonCode: "INVALID_PAYLOAD",
			parsedBody,
		};
	}
	return {
		ok: true,
		kind: "signal",
		signal: { ...signal, source: "newrelic" },
		verification,
		eventHints: {
			environment: null,
			production: true,
			branch: null,
			baseBranch: null,
			lifecycle: "open",
			fingerprint: signal.fingerprint,
			severity: signal.severity,
		},
		deliveryId,
		parsedBody,
	};
}

function handleHoneycombPayload(
	input: ConnectorIngestInput,
	parsedBody: unknown,
	verification: EventDeliveryVerification,
): ConnectorAdapterResult {
	const deliveryCheck = verifyHoneycombDelivery({
		rawBody: input.rawBody,
		headers: input.headers,
		bridgeVerified: true,
		maxBodyBytes: HONEYCOMB_WEBHOOK_MAX_BODY_BYTES,
	});
	if (!deliveryCheck.ok) {
		return {
			ok: false,
			code:
				deliveryCheck.reason === "body_too_large"
					? "PAYLOAD_TOO_LARGE"
					: deliveryCheck.reason === "malformed_headers"
						? "INVALID_INPUT"
						: "UNAUTHORIZED",
			verification,
			reasonCode:
				deliveryCheck.reason === "malformed_headers"
					? "INVALID_PAYLOAD"
					: "SIGNATURE_REJECTED",
			parsedBody,
		};
	}
	const deliveryId =
		normalizeDeliveryId(deliveryCheck.deliveryId) ??
		defaultDeliveryId(input.headers);
	const parsed = honeycombWebhookEnvelopeSchema.safeParse(parsedBody);
	if (!parsed.success) {
		return {
			ok: false,
			code: "INVALID_INPUT",
			verification,
			reasonCode: "INVALID_PAYLOAD",
			parsedBody,
		};
	}
	const data = parsed.data;
	const timestamp = data.alert?.timestamp ?? data.timestamp;
	if (timestamp === undefined) {
		return {
			ok: false,
			code: "INVALID_INPUT",
			verification,
			reasonCode: "INVALID_PAYLOAD",
			parsedBody,
		};
	}
	const timestampMs = Date.parse(timestamp);
	if (
		!Number.isFinite(timestampMs) ||
		input.nowMs - timestampMs > HONEYCOMB_ALERT_MAX_AGE_MS ||
		timestampMs - input.nowMs > HONEYCOMB_ALERT_MAX_FUTURE_MS
	) {
		return {
			ok: false,
			code: "UNAUTHORIZED",
			verification,
			reasonCode: "SIGNATURE_REJECTED",
			parsedBody,
		};
	}
	const env = environmentInfo(data.environment);
	const state = data.alert?.state ?? data.trigger.state;
	const severity =
		honeycombIncidentSeverity({
			state,
			threshold: data.trigger.threshold,
			observed: data.result?.value,
		}) ?? "info";
	if (state === "ok" || state === "resolved" || state === "recovered") {
		return {
			ok: true,
			kind: "ignored",
			verification,
			eventHints: {
				environment: env.environment,
				production: env.production,
				branch: null,
				baseBranch: null,
				lifecycle: "resolved",
				fingerprint: honeycombIncidentFingerprint({
					dataset: data.dataset,
					triggerId: data.trigger.id,
					state: "triggered",
				}),
				severity,
			},
			deliveryId,
			parsedBody,
		};
	}
	const signal = normalizeHoneycombIncident(data, {
		receivedAt: new Date(input.nowMs).toISOString(),
		nowMs: input.nowMs,
		deliveryId: deliveryId ?? undefined,
	});
	if (signal === null) {
		return {
			ok: false,
			code: "INVALID_INPUT",
			verification,
			reasonCode: "INVALID_PAYLOAD",
			parsedBody,
		};
	}
	return {
		ok: true,
		kind: "signal",
		signal,
		verification,
		eventHints: {
			environment: env.environment,
			production: env.production,
			branch: null,
			baseBranch: null,
			lifecycle: "open",
			fingerprint: signal.fingerprint,
			severity: signal.severity,
		},
		deliveryId,
		parsedBody,
	};
}

function handleAxiomPayload(
	input: ConnectorIngestInput,
	parsedBody: unknown,
	verification: EventDeliveryVerification,
	deliveryId: string | null,
): ConnectorAdapterResult {
	const parsed = parseAxiomWebhookPayload(parsedBody);
	if (parsed === null) {
		return {
			ok: false,
			code: "INVALID_INPUT",
			verification,
			reasonCode: "INVALID_PAYLOAD",
			parsedBody,
		};
	}
	if (!isAxiomAlertFresh(parsed.timestamp, input.nowMs)) {
		return {
			ok: false,
			code: "UNAUTHORIZED",
			verification,
			reasonCode: "SIGNATURE_REJECTED",
			parsedBody,
		};
	}
	const env = environmentInfo(parsed.environment);
	const actionLower = parsed.action.trim().toLowerCase();
	const stateLower = parsed.state?.trim().toLowerCase() ?? null;
	if (
		AXIOM_RESOLVED_ACTIONS.has(actionLower) ||
		(stateLower !== null && AXIOM_RESOLVED_ACTIONS.has(stateLower))
	) {
		return {
			ok: true,
			kind: "ignored",
			verification,
			eventHints: {
				environment: env.environment,
				production: env.production,
				branch: null,
				baseBranch: null,
				lifecycle: "resolved",
				fingerprint: axiomIncidentFingerprint({
					monitorId: parsed.monitor_id,
					dataset: parsed.dataset,
					groupKey: parsed.group,
					state: "triggered",
				}),
				severity: axiomSeverityOf(parsed.severity),
			},
			deliveryId,
			parsedBody,
		};
	}
	const signal = normalizeAxiomIncident(parsed, {
		receivedAt: new Date(input.nowMs).toISOString(),
		nowMs: input.nowMs,
	});
	if (signal === null) {
		return {
			ok: false,
			code: "INVALID_INPUT",
			verification,
			reasonCode: "INVALID_PAYLOAD",
			parsedBody,
		};
	}
	return {
		ok: true,
		kind: "signal",
		signal,
		verification,
		eventHints: {
			environment: env.environment,
			production: env.production,
			branch: null,
			baseBranch: null,
			lifecycle: "open",
			fingerprint: signal.fingerprint,
			severity: signal.severity,
		},
		deliveryId,
		parsedBody,
	};
}

function signozEnvFromLabels(labels: Record<string, string>): {
	environment: string | null;
	production: boolean;
} {
	for (const [key, value] of Object.entries(labels)) {
		if (
			[
				"environment",
				"env",
				"deployment_environment",
				"deployment.environment",
			].includes(key.toLowerCase())
		) {
			return environmentInfo(value);
		}
	}
	return { environment: null, production: true };
}

function signozAlertNameOf(alert: SignozAlert): string {
	for (const [k, v] of Object.entries(alert.labels)) {
		if (
			["alertname", "alert_name", "alertName"].includes(k.toLowerCase()) &&
			v.trim()
		) {
			return v.trim();
		}
	}
	return "unnamed alert";
}

function signozServiceOf(alert: SignozAlert): string {
	for (const candidate of [
		"service.name",
		"service_name",
		"servicename",
		"service",
		"job",
		"app",
		"k8s.deployment.name",
		"alertname",
	]) {
		for (const [k, v] of Object.entries(alert.labels)) {
			if (k.toLowerCase() === candidate && v.trim().length > 0) {
				return v.trim();
			}
		}
	}
	return "signoz";
}

function signozSeverityLabelOf(alert: SignozAlert): IncidentSeverity {
	for (const key of ["severity", "priority"]) {
		for (const [k, v] of Object.entries(alert.labels)) {
			if (k.toLowerCase() === key && v.trim().length > 0) {
				return signozSeverityOf(v);
			}
		}
	}
	return "medium";
}

function handleSignozParsedPayload(
	input: ConnectorIngestInput,
	parsedBody: unknown,
	verification: EventDeliveryVerification,
	deliveryId: string | null,
): ConnectorAdapterResult {
	const parsed = parseSignozWebhookPayload(parsedBody);
	if (parsed === null) {
		return {
			ok: false,
			code: "INVALID_INPUT",
			verification,
			reasonCode: "INVALID_PAYLOAD",
			parsedBody,
		};
	}
	const signal = normalizeSignozIncident(parsed, {
		ruleId: input.config.signozRuleId ?? undefined,
		receivedAt: new Date(input.nowMs).toISOString(),
	});
	const firstAlert = parsed.alerts[0];
	const env =
		firstAlert === undefined
			? { environment: null, production: true }
			: signozEnvFromLabels(firstAlert.labels);
	if (signal === null) {
		const isResolved =
			firstAlert !== undefined &&
			(firstAlert.status === "resolved" || parsed.status === "resolved");
		if (!isResolved || firstAlert === undefined) {
			return {
				ok: false,
				code: "INVALID_INPUT",
				verification,
				reasonCode: "INVALID_PAYLOAD",
				parsedBody,
			};
		}
		const ruleId = signozRuleIdOf(firstAlert, input.config.signozRuleId);
		return {
			ok: true,
			kind: "ignored",
			verification,
			eventHints: {
				environment: env.environment,
				production: env.production,
				branch: null,
				baseBranch: null,
				lifecycle: "resolved",
				fingerprint: signozIncidentFingerprint({
					ruleId,
					alertName: signozAlertNameOf(firstAlert),
					service: signozServiceOf(firstAlert),
					state: "firing",
					labels: firstAlert.labels,
				}),
				severity: signozSeverityLabelOf(firstAlert),
			},
			deliveryId,
			parsedBody,
		};
	}
	return {
		ok: true,
		kind: "signal",
		signal,
		verification,
		eventHints: {
			environment: env.environment,
			production: env.production,
			branch: null,
			baseBranch: null,
			lifecycle: "open",
			fingerprint: signal.fingerprint,
			severity: signal.severity,
		},
		deliveryId,
		parsedBody,
	};
}

function validateSignozStartsAt(
	parsed: ReturnType<typeof parseSignozWebhookPayload>,
	nowMs: number,
): "ok" | "stale" | "malformed" {
	if (parsed === null) return "malformed";
	for (const alert of parsed.alerts) {
		if (!alert.startsAt) return "malformed";
		const startsMs = Date.parse(alert.startsAt);
		if (!Number.isFinite(startsMs)) return "malformed";
		if (startsMs - nowMs > SIGNOZ_MAX_ALERT_FUTURE_MS) return "malformed";
		if (nowMs - startsMs > SIGNOZ_MAX_ALERT_AGE_MS) return "stale";
	}
	return "ok";
}

function handleKubernetesPayload(
	input: ConnectorIngestInput,
	parsedBody: unknown,
	verification: EventDeliveryVerification,
	deliveryId: string | null,
): ConnectorAdapterResult {
	const parsed = kubernetesEventSchema.safeParse(parsedBody);
	if (!parsed.success) {
		return {
			ok: false,
			code: "INVALID_INPUT",
			verification,
			reasonCode: "INVALID_PAYLOAD",
			parsedBody,
		};
	}
	const event = parsed.data;
	const namespace =
		event.involvedObject.namespace?.trim() ||
		input.config.kubernetesNamespace?.trim() ||
		"";
	if (namespace.length === 0) {
		return {
			ok: false,
			code: "INVALID_INPUT",
			verification,
			reasonCode: "INVALID_PAYLOAD",
			parsedBody,
		};
	}
	const rawCluster = input.config.kubernetesCluster?.trim();
	const cluster =
		rawCluster && KUBERNETES_CLUSTER_ID_PATTERN.test(rawCluster)
			? rawCluster
			: "cluster";
	const labels = event.metadata.labels;
	const env = environmentInfo(
		labels?.environment ??
			labels?.env ??
			(input.config.kubernetesProduction === false ? "staging" : undefined),
	);
	const reason = event.reason?.trim() || "Unknown";
	const rule = kubernetesReasonRule(reason);
	const fingerprint = kubernetesIncidentFingerprint({
		cluster,
		namespace,
		kind: event.involvedObject.kind,
		name: event.involvedObject.name,
		reason: rule.fingerprintReason ?? reason,
	});
	const severity = kubernetesSeverityForReason(reason, {
		production: env.production,
	});
	const eventType = event.type?.trim().toLowerCase();
	if (eventType !== undefined && eventType !== "" && eventType !== "warning") {
		return {
			ok: true,
			kind: "ignored",
			verification,
			eventHints: {
				environment: env.environment,
				production: env.production,
				branch: null,
				baseBranch: null,
				lifecycle: eventType === "normal" ? "resolved" : "open",
				fingerprint,
				severity,
			},
			deliveryId,
			parsedBody,
		};
	}
	const signal = normalizeKubernetesEvent(event, {
		cluster,
		namespace,
		production: env.production,
		labels,
		receivedAt: new Date(input.nowMs).toISOString(),
		nowMs: input.nowMs,
	});
	if (signal === null) {
		return {
			ok: false,
			code: "INVALID_INPUT",
			verification,
			reasonCode: "INVALID_PAYLOAD",
			parsedBody,
		};
	}
	return {
		ok: true,
		kind: "signal",
		signal,
		verification,
		eventHints: {
			environment: env.environment,
			production: env.production,
			branch: null,
			baseBranch: null,
			lifecycle: "open",
			fingerprint: signal.fingerprint,
			severity: signal.severity,
		},
		deliveryId,
		parsedBody,
	};
}

function hasSignozCredentials(
	creds: SignozCredentialsConfig | null | undefined,
): creds is SignozCredentialsConfig {
	if (!creds) return false;
	const hasBasic =
		typeof creds.basicUser === "string" &&
		creds.basicUser.trim().length > 0 &&
		typeof creds.basicPassword === "string" &&
		creds.basicPassword.length >= 16;
	const hasToken = typeof creds.token === "string" && creds.token.length >= 16;
	return hasBasic || hasToken;
}

export function ingestConnectorDelivery(
	input: ConnectorIngestInput,
): ConnectorAdapterResult {
	const deliveryId = defaultDeliveryId(input.headers);
	const useBridgeHmac =
		hasBridgeHmacHeaders(input.headers) ||
		input.mode === "datadog" ||
		input.mode === "newrelic" ||
		input.mode === "kubernetes";

	if (useBridgeHmac) {
		const hmac = verifyBridgeHmac(input);
		if (!hmac.ok) {
			return {
				ok: false,
				code: hmac.code,
				verification: "shared_hmac",
				reasonCode: hmac.code === "UNAUTHORIZED" ? "SIGNATURE_REJECTED" : null,
			};
		}
		const parsedBody = parseIntakeJsonBody(input.rawBody);
		if (parsedBody === undefined) {
			return {
				ok: false,
				code: "INVALID_INPUT",
				verification: "shared_hmac",
				reasonCode: "INVALID_PAYLOAD",
			};
		}
		const preNormalized = tryAcceptPreNormalizedBridgeSignal(
			input.mode,
			parsedBody,
			deliveryId,
		);
		if (preNormalized !== null) return preNormalized;

		switch (input.mode) {
			case "datadog":
				return handleDatadogPayload(
					input,
					parsedBody,
					"shared_hmac",
					deliveryId,
				);
			case "newrelic":
				return handleNewRelicPayload(
					input,
					parsedBody,
					"shared_hmac",
					deliveryId,
				);
			case "honeycomb":
				return handleHoneycombPayload(input, parsedBody, "shared_hmac");
			case "axiom":
				return handleAxiomPayload(input, parsedBody, "shared_hmac", deliveryId);
			case "signoz":
				return handleSignozParsedPayload(
					input,
					parsedBody,
					"shared_hmac",
					deliveryId,
				);
			case "kubernetes":
				return handleKubernetesPayload(
					input,
					parsedBody,
					"shared_hmac",
					deliveryId,
				);
		}
	}

	// Direct authenticated vendor webhook paths (axiom, signoz, honeycomb)
	switch (input.mode) {
		case "axiom": {
			const headerName =
				input.config.axiomHeaderName ?? DEFAULT_AXIOM_WEBHOOK_HEADER;
			const secret = input.config.axiomSecret ?? null;
			if (
				typeof secret !== "string" ||
				secret.length === 0 ||
				!AXIOM_WEBHOOK_HEADER_PATTERN.test(headerName)
			) {
				return {
					ok: false,
					code: "UNAVAILABLE",
					verification: "bridge_identity",
					reasonCode: null,
				};
			}
			const check = verifyAxiomWebhook({
				rawBody: input.rawBody,
				headers: input.headers,
				headerName,
				secret,
				maxBodyBytes: AXIOM_WEBHOOK_MAX_BODY_BYTES,
			});
			if (!check.ok) {
				if (check.reason === "not_configured") {
					return {
						ok: false,
						code: "UNAVAILABLE",
						verification: "bridge_identity",
						reasonCode: null,
					};
				}
				if (check.reason === "body_too_large") {
					return {
						ok: false,
						code: "PAYLOAD_TOO_LARGE",
						verification: "bridge_identity",
						reasonCode: null,
					};
				}
				return {
					ok: false,
					code: "UNAUTHORIZED",
					verification: "bridge_identity",
					reasonCode: "SIGNATURE_REJECTED",
				};
			}
			const parsedBody = parseIntakeJsonBody(input.rawBody);
			if (parsedBody === undefined) {
				return {
					ok: false,
					code: "INVALID_INPUT",
					verification: "bridge_identity",
					reasonCode: "INVALID_PAYLOAD",
				};
			}
			return handleAxiomPayload(
				input,
				parsedBody,
				"bridge_identity",
				deliveryId,
			);
		}

		case "honeycomb": {
			if (
				intakeBodyByteLength(input.rawBody) > HONEYCOMB_WEBHOOK_MAX_BODY_BYTES
			) {
				return {
					ok: false,
					code: "PAYLOAD_TOO_LARGE",
					verification: "bridge_identity",
					reasonCode: null,
				};
			}
			const secret = input.config.honeycombSecret ?? null;
			if (
				typeof secret !== "string" ||
				secret.length < HONEYCOMB_WEBHOOK_MIN_TOKEN_LENGTH
			) {
				return {
					ok: false,
					code: "UNAVAILABLE",
					verification: "bridge_identity",
					reasonCode: null,
				};
			}
			const tokenHeader =
				input.config.honeycombTokenHeader ?? HONEYCOMB_WEBHOOK_TOKEN_HEADER;
			const provided = readHoneycombHeader(input.headers, tokenHeader);
			if (!verifyHoneycombWebhookToken(provided, secret)) {
				return {
					ok: false,
					code: "UNAUTHORIZED",
					verification: "bridge_identity",
					reasonCode: "SIGNATURE_REJECTED",
				};
			}
			const parsedBody = parseIntakeJsonBody(input.rawBody);
			if (parsedBody === undefined) {
				return {
					ok: false,
					code: "INVALID_INPUT",
					verification: "bridge_identity",
					reasonCode: "INVALID_PAYLOAD",
				};
			}
			return handleHoneycombPayload(input, parsedBody, "bridge_identity");
		}

		case "signoz": {
			const creds = input.config.signozCredentials;
			if (!hasSignozCredentials(creds)) {
				return {
					ok: false,
					code: "UNAVAILABLE",
					verification: "bridge_identity",
					reasonCode: null,
				};
			}
			const signozResult = verifySignozDelivery({
				rawBody: input.rawBody,
				headers: input.headers,
				credentials: {
					basicUser: creds.basicUser ?? undefined,
					basicPassword: creds.basicPassword ?? undefined,
					token: creds.token ?? undefined,
					tokenHeader: creds.tokenHeader ?? SIGNOZ_WEBHOOK_TOKEN_HEADER,
				},
				nowMs: input.nowMs,
				maxBodyBytes: SIGNOZ_WEBHOOK_MAX_BODY_BYTES,
			});
			const parsedBody = parseIntakeJsonBody(input.rawBody);
			if (!signozResult.ok) {
				switch (signozResult.reason) {
					case "not_configured":
						return {
							ok: false,
							code: "UNAVAILABLE",
							verification: "bridge_identity",
							reasonCode: null,
						};
					case "body_too_large":
						return {
							ok: false,
							code: "PAYLOAD_TOO_LARGE",
							verification: "bridge_identity",
							reasonCode: null,
						};
					case "missing_headers":
					case "malformed_headers":
					case "invalid_credentials":
					case "stale_alert":
						return {
							ok: false,
							code: "UNAUTHORIZED",
							verification: "bridge_identity",
							reasonCode: "SIGNATURE_REJECTED",
							parsedBody,
						};
					case "no_firing_alert": {
						if (parsedBody === undefined) {
							return {
								ok: false,
								code: "INVALID_INPUT",
								verification: "bridge_identity",
								reasonCode: "INVALID_PAYLOAD",
							};
						}
						const startsCheck = validateSignozStartsAt(
							parseSignozWebhookPayload(parsedBody),
							input.nowMs,
						);
						if (startsCheck === "stale") {
							return {
								ok: false,
								code: "UNAUTHORIZED",
								verification: "bridge_identity",
								reasonCode: "SIGNATURE_REJECTED",
								parsedBody,
							};
						}
						return handleSignozParsedPayload(
							input,
							parsedBody,
							"bridge_identity",
							deliveryId,
						);
					}
					default:
						return {
							ok: false,
							code: "INVALID_INPUT",
							verification: "bridge_identity",
							reasonCode: "INVALID_PAYLOAD",
							parsedBody,
						};
				}
			}
			return handleSignozParsedPayload(
				input,
				signozResult.payload,
				"bridge_identity",
				deliveryId,
			);
		}
	}
}
