import "@tanstack/react-start/server-only";
import {
	normalizeUptimeKumaBridgeAlert,
	UPTIME_KUMA_WEBHOOK_MAX_BODY_BYTES,
	uptimeKumaBridgePayloadSchema,
	verifyUptimeKumaBridgeSecret,
} from "@isolate/integrations";
import { incidentSignalSchema } from "@isolate/shared";
import { normalizeDeliveryId } from "./incident-delivery.server";
import {
	type ConnectorAdapterResult,
	intakeBodyByteLength,
	parseIntakeJsonBody,
	readIntakeHeader,
} from "./incident-intake-connectors.server";
import {
	verifyWebhookSignature,
	WEBHOOK_SIGNATURE_HEADER,
	WEBHOOK_TIMESTAMP_HEADER,
} from "./webhook-signature.server";

export type UptimeKumaIngestInput = {
	readonly rawBody: string | Uint8Array;
	readonly headers:
		| Headers
		| Readonly<Record<string, string | null | undefined>>;
	readonly bridgeSecret?: string | null;
	readonly signingSecret?: string | null;
	readonly allowlistedMonitorIds?: readonly string[];
	readonly nowMs: number;
};

export function ingestUptimeKumaDelivery(
	input: UptimeKumaIngestInput,
): ConnectorAdapterResult {
	if (
		intakeBodyByteLength(input.rawBody) > UPTIME_KUMA_WEBHOOK_MAX_BODY_BYTES
	) {
		return {
			ok: false,
			code: "PAYLOAD_TOO_LARGE",
			verification: "bridge_identity",
			reasonCode: null,
		};
	}

	const deliveryId =
		normalizeDeliveryId(
			readIntakeHeader(input.headers, "x-webhook-id") ??
				readIntakeHeader(input.headers, "x-delivery-id"),
		) ?? null;

	const hasHmac =
		readIntakeHeader(input.headers, WEBHOOK_TIMESTAMP_HEADER) !== null ||
		readIntakeHeader(input.headers, WEBHOOK_SIGNATURE_HEADER) !== null;

	let verification: "shared_hmac" | "bridge_identity" = "bridge_identity";
	if (hasHmac) {
		verification = "shared_hmac";
		const hmac = verifyWebhookSignature({
			rawBody: input.rawBody,
			timestamp: readIntakeHeader(input.headers, WEBHOOK_TIMESTAMP_HEADER),
			signature: readIntakeHeader(input.headers, WEBHOOK_SIGNATURE_HEADER),
			secret: input.signingSecret,
			now: input.nowMs,
		});
		if (!hmac.ok) {
			return {
				ok: false,
				code:
					hmac.reason === "not_configured"
						? "UNAVAILABLE"
						: hmac.reason === "body_too_large"
							? "PAYLOAD_TOO_LARGE"
							: "UNAUTHORIZED",
				verification: "shared_hmac",
				reasonCode:
					hmac.reason === "not_configured" ? null : "SIGNATURE_REJECTED",
			};
		}
	} else {
		const verified = verifyUptimeKumaBridgeSecret({
			rawBody: input.rawBody,
			headers: input.headers,
			secret: input.bridgeSecret,
		});
		if (!verified.ok) {
			return {
				ok: false,
				code:
					verified.reason === "not_configured"
						? "UNAVAILABLE"
						: verified.reason === "body_too_large"
							? "PAYLOAD_TOO_LARGE"
							: "UNAUTHORIZED",
				verification: "bridge_identity",
				reasonCode:
					verified.reason === "unauthorized" ? "SIGNATURE_REJECTED" : null,
			};
		}
	}

	const parsedBody = parseIntakeJsonBody(input.rawBody);
	if (parsedBody === undefined) {
		return {
			ok: false,
			code: "INVALID_INPUT",
			verification,
			reasonCode: "INVALID_PAYLOAD",
		};
	}

	if (hasHmac) {
		const preNormalized = incidentSignalSchema.safeParse(parsedBody);
		if (preNormalized.success) {
			if (preNormalized.data.source !== "generic") {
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
				signal: preNormalized.data,
				verification: "shared_hmac",
				eventHints: {
					environment: "production",
					production: true,
					branch: null,
					baseBranch: null,
					lifecycle: "open",
					fingerprint: preNormalized.data.fingerprint,
					severity: preNormalized.data.severity,
				},
				deliveryId,
				parsedBody,
			};
		}
	}

	const normalized = normalizeUptimeKumaBridgeAlert(parsedBody, {
		allowlistedMonitorIds: input.allowlistedMonitorIds ?? [],
		nowMs: input.nowMs,
	});
	if (!normalized.ok) {
		return {
			ok: false,
			code: "INVALID_INPUT",
			verification,
			reasonCode: "INVALID_PAYLOAD",
			parsedBody,
		};
	}

	if (normalized.signal !== null) {
		const envParsed = uptimeKumaBridgePayloadSchema.safeParse(parsedBody);
		const envName =
			envParsed.success && typeof envParsed.data.environment === "string"
				? envParsed.data.environment.trim().toLowerCase().slice(0, 64)
				: "production";
		return {
			ok: true,
			kind: "signal",
			signal: normalized.signal,
			verification,
			eventHints: {
				environment: envName,
				production: envName === "production" || envName === "prod",
				branch: null,
				baseBranch: null,
				lifecycle: "open",
				fingerprint: normalized.signal.fingerprint,
				severity: normalized.signal.severity,
			},
			deliveryId,
			parsedBody,
		};
	}

	const raw = uptimeKumaBridgePayloadSchema.safeParse(parsedBody);
	const rawEnv =
		raw.success && typeof raw.data.environment === "string"
			? raw.data.environment.trim().toLowerCase().slice(0, 64)
			: null;
	const isUp =
		raw.success &&
		(raw.data.status === 1 ||
			(typeof raw.data.status === "string" &&
				raw.data.status.trim().toUpperCase() === "UP"));
	return {
		ok: true,
		kind: "ignored",
		verification,
		eventHints: {
			environment: rawEnv,
			production:
				rawEnv === null || rawEnv === "production" || rawEnv === "prod",
			branch: null,
			baseBranch: null,
			lifecycle: isUp ? "resolved" : "open",
			fingerprint: raw.success ? `uptimekuma:${raw.data.monitorId}:down` : null,
			severity: "high",
		},
		deliveryId,
		parsedBody,
	};
}
