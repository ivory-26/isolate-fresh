import { createHmac, timingSafeEqual } from "node:crypto";
import {
	type IncidentSignal,
	incidentSignalSchema,
	MAX_INCIDENT_FINGERPRINT_CHARS,
	MAX_INCIDENT_SERVICE_CHARS,
	MAX_INCIDENT_TITLE_CHARS,
} from "@isolate/shared";
import { z } from "zod";

/**
 * Uptime Kuma operator-controlled bridge (`docs/connectors/uptime-kuma.md` §4–§6).
 *
 * Uptime Kuma's built-in Webhook notification is unsigned, so the operator
 * bridge sits in front of `POST /api/webhooks/uptime-kuma`:
 * 1. Verifies the 32+ char bridge secret (`Authorization: Bearer <token>` or
 *    `X-Uptime-Kuma-Token`) with a 64 KiB body cap.
 * 2. Strictly parses the bridge payload and enforces the operator's monitor
 *    allowlist (at most 5 monitors).
 * 3. Emits a bounded `IncidentSignal` (`source: "generic"`,
 *    `kind: "uptime_kuma_down"`, `fingerprint: "uptimekuma:<monitorId>:down"`)
 *    only for a `DOWN` (`0` / `"DOWN"`) transition in production; `UP`,
 *    `PENDING`, and non-production monitors emit `null` (0 tasks).
 * 4. Signs the normalized `IncidentSignal` with `WEBHOOK_SIGNING_SECRET` using
 *    the generic `x-isolate-timestamp` + `x-isolate-signature` HMAC format.
 *
 * Metrics enrichment (`/metrics` re-scrape) and live vendor validation remain
 * explicit follow-ups outside this trigger-only slice.
 */

export const UPTIME_KUMA_WEBHOOK_MAX_BODY_BYTES = 64 * 1024;
export const UPTIME_KUMA_MIN_SECRET_LENGTH = 32;
export const UPTIME_KUMA_MAX_ALLOWLIST_MONITORS = 5;
export const UPTIME_KUMA_INCIDENT_KIND = "uptime_kuma_down";
export const UPTIME_KUMA_TOKEN_HEADER = "x-uptime-kuma-token";

const MONITOR_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

export type UptimeKumaBridgeHeaders =
	| Headers
	| Readonly<Record<string, string | null | undefined>>;

export const uptimeKumaStatusSchema = z.union([
	z.literal(0),
	z.literal(1),
	z.literal(2),
	z.enum(["DOWN", "UP", "PENDING", "down", "up", "pending"]),
]);

export const uptimeKumaBridgePayloadSchema = z
	.strictObject({
		monitorId: z.string().trim().regex(MONITOR_ID_PATTERN),
		status: uptimeKumaStatusSchema,
		monitorName: z.string().trim().min(1).max(120).optional(),
		environment: z.string().trim().min(1).max(32).optional(),
	})
	.strict();

export type UptimeKumaBridgePayload = z.infer<
	typeof uptimeKumaBridgePayloadSchema
>;

export type UptimeKumaBridgeVerificationFailure =
	| "body_too_large"
	| "not_configured"
	| "unauthorized";

export type UptimeKumaBridgeVerification =
	| { ok: true }
	| { ok: false; reason: UptimeKumaBridgeVerificationFailure };

export type UptimeKumaNormalizeResult =
	| { ok: true; signal: IncidentSignal }
	| {
			ok: true;
			signal: null;
			reason: "non_down_status" | "non_production" | "not_allowlisted";
	  }
	| { ok: false; reason: "invalid_input" };

export type UptimeKumaBridgeForwardResult =
	| {
			ok: true;
			action: "forward";
			signal: IncidentSignal;
			rawBody: string;
			headers: Record<string, string>;
	  }
	| {
			ok: true;
			action: "ignore";
			reason: "non_down_status" | "non_production" | "not_allowlisted";
	  }
	| {
			ok: false;
			reason:
				| "body_too_large"
				| "not_configured"
				| "unauthorized"
				| "invalid_input";
	  };

function readHeader(
	headers: UptimeKumaBridgeHeaders,
	name: string,
): string | null {
	if (headers instanceof Headers) return headers.get(name);
	const wanted = name.toLowerCase();
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === wanted) {
			return typeof value === "string" ? value : null;
		}
	}
	return null;
}

function toBytes(body: string | Uint8Array): Uint8Array {
	return typeof body === "string" ? new TextEncoder().encode(body) : body;
}

function constantTimeEquals(left: string, right: string): boolean {
	const a = Buffer.from(left, "utf8");
	const b = Buffer.from(right, "utf8");
	return a.length === b.length && timingSafeEqual(a, b);
}

function extractBridgeToken(headers: UptimeKumaBridgeHeaders): string | null {
	const auth = readHeader(headers, "authorization");
	if (auth !== null) {
		const match = /^Bearer\s+(\S+)$/i.exec(auth.trim());
		if (match?.[1] !== undefined) return match[1];
	}
	const tokenHeader = readHeader(headers, UPTIME_KUMA_TOKEN_HEADER);
	if (tokenHeader !== null && tokenHeader.trim().length > 0) {
		return tokenHeader.trim();
	}
	return null;
}

/**
 * Verifies the operator-configured bridge secret (`UPTIME_KUMA_WEBHOOK_TOKEN`)
 * and enforces the 64 KiB body cap before any JSON parsing.
 */
export function verifyUptimeKumaBridgeSecret(input: {
	rawBody: string | Uint8Array;
	headers: UptimeKumaBridgeHeaders;
	secret?: string | null;
	maxBodyBytes?: number;
}): UptimeKumaBridgeVerification {
	const bytes = toBytes(input.rawBody);
	const cap = input.maxBodyBytes ?? UPTIME_KUMA_WEBHOOK_MAX_BODY_BYTES;
	if (bytes.byteLength > cap) {
		return { ok: false, reason: "body_too_large" };
	}
	const secret = typeof input.secret === "string" ? input.secret : "";
	if (secret.length < UPTIME_KUMA_MIN_SECRET_LENGTH) {
		return { ok: false, reason: "not_configured" };
	}
	const provided = extractBridgeToken(input.headers);
	if (provided === null || !constantTimeEquals(provided, secret)) {
		return { ok: false, reason: "unauthorized" };
	}
	return { ok: true };
}

function isDownStatus(status: UptimeKumaBridgePayload["status"]): boolean {
	if (status === 0) return true;
	if (typeof status === "string" && status.toLowerCase() === "down") {
		return true;
	}
	return false;
}

function boundText(value: string, maxChars: number): string {
	const clean = value.replace(/\s+/g, " ").trim();
	return clean.length <= maxChars
		? clean
		: `${clean.slice(0, Math.max(0, maxChars - 1))}…`;
}

/**
 * Normalizes a parsed Uptime Kuma bridge payload into a bounded `IncidentSignal`
 * (`source: "generic"`) for `DOWN` transitions on allowlisted production
 * monitors. `UP`, `PENDING`, non-production, and non-allowlisted monitors
 * produce `signal: null`.
 */
export function normalizeUptimeKumaBridgeAlert(
	payload: unknown,
	options: {
		allowlistedMonitorIds: readonly string[];
		nowMs?: number;
	},
): UptimeKumaNormalizeResult {
	const parsed = uptimeKumaBridgePayloadSchema.safeParse(payload);
	if (!parsed.success) {
		return { ok: false, reason: "invalid_input" };
	}
	const data = parsed.data;
	const allowlist = new Set(
		options.allowlistedMonitorIds
			.map((id) => id.trim())
			.filter((id) => MONITOR_ID_PATTERN.test(id))
			.slice(0, UPTIME_KUMA_MAX_ALLOWLIST_MONITORS),
	);
	if (!allowlist.has(data.monitorId)) {
		return { ok: true, signal: null, reason: "not_allowlisted" };
	}
	if (!isDownStatus(data.status)) {
		return { ok: true, signal: null, reason: "non_down_status" };
	}
	const environment = (data.environment ?? "production").toLowerCase();
	if (environment !== "production") {
		return { ok: true, signal: null, reason: "non_production" };
	}

	const fingerprint = boundText(
		`uptimekuma:${data.monitorId}:down`,
		MAX_INCIDENT_FINGERPRINT_CHARS,
	);
	const service = boundText(
		data.monitorName ?? `monitor-${data.monitorId}`,
		MAX_INCIDENT_SERVICE_CHARS,
	);
	const title = boundText(
		`Uptime Kuma monitor ${data.monitorId} is DOWN`,
		MAX_INCIDENT_TITLE_CHARS,
	);
	const receivedAt = new Date(options.nowMs ?? Date.now()).toISOString();

	const signal = incidentSignalSchema.parse({
		source: "generic",
		kind: UPTIME_KUMA_INCIDENT_KIND,
		severity: "high",
		service,
		fingerprint,
		title,
		summary: `Synthetic or bridge-verified DOWN transition for allowlisted monitor ${data.monitorId}.`,
		links: [],
		receivedAt,
	});
	return { ok: true, signal };
}

/**
 * Signs a normalized `IncidentSignal` for delivery to the generic signed
 * webhook transport (`POST /api/webhooks/uptime-kuma`).
 */
export function signGenericBridgeDelivery(input: {
	signal: IncidentSignal;
	signingSecret: string;
	timestampSeconds?: number;
}): { rawBody: string; headers: Record<string, string> } {
	if (input.signingSecret.length < UPTIME_KUMA_MIN_SECRET_LENGTH) {
		throw new Error("generic signing secret must be at least 32 characters");
	}
	const rawBody = JSON.stringify(input.signal);
	const timestamp = String(
		input.timestampSeconds ?? Math.floor(Date.now() / 1000),
	);
	const signature = `sha256=${createHmac("sha256", input.signingSecret)
		.update(`${timestamp}.`)
		.update(rawBody)
		.digest("hex")}`;
	return {
		rawBody,
		headers: {
			"content-type": "application/json",
			"x-isolate-timestamp": timestamp,
			"x-isolate-signature": signature,
		},
	};
}

/**
 * End-to-end operator bridge handler: verifies bridge secret, parses JSON,
 * enforces allowlist + `DOWN` filter, and signs the `IncidentSignal` for the
 * generic transport.
 */
export function processUptimeKumaBridgeDelivery(input: {
	rawBody: string | Uint8Array;
	headers: UptimeKumaBridgeHeaders;
	bridgeSecret?: string | null;
	signingSecret?: string | null;
	allowlistedMonitorIds: readonly string[];
	nowMs?: number;
}): UptimeKumaBridgeForwardResult {
	const auth = verifyUptimeKumaBridgeSecret({
		rawBody: input.rawBody,
		headers: input.headers,
		secret: input.bridgeSecret,
	});
	if (!auth.ok) {
		return { ok: false, reason: auth.reason };
	}
	const signingSecret =
		typeof input.signingSecret === "string" ? input.signingSecret : "";
	if (signingSecret.length < UPTIME_KUMA_MIN_SECRET_LENGTH) {
		return { ok: false, reason: "not_configured" };
	}
	let parsedBody: unknown;
	try {
		const text =
			typeof input.rawBody === "string"
				? input.rawBody
				: new TextDecoder("utf-8", { fatal: true }).decode(input.rawBody);
		parsedBody = JSON.parse(text);
	} catch {
		return { ok: false, reason: "invalid_input" };
	}

	const normalized = normalizeUptimeKumaBridgeAlert(parsedBody, {
		allowlistedMonitorIds: input.allowlistedMonitorIds,
		nowMs: input.nowMs,
	});
	if (!normalized.ok) {
		return { ok: false, reason: normalized.reason };
	}
	if (normalized.signal === null) {
		return { ok: true, action: "ignore", reason: normalized.reason };
	}

	const nowMs = input.nowMs ?? Date.now();
	const signed = signGenericBridgeDelivery({
		signal: normalized.signal,
		signingSecret,
		timestampSeconds: Math.floor(nowMs / 1000),
	});
	return {
		ok: true,
		action: "forward",
		signal: normalized.signal,
		rawBody: signed.rawBody,
		headers: signed.headers,
	};
}
