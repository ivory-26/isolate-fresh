import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import {
	normalizeUptimeKumaBridgeAlert,
	processUptimeKumaBridgeDelivery,
	UPTIME_KUMA_INCIDENT_KIND,
	UPTIME_KUMA_TOKEN_HEADER,
	UPTIME_KUMA_WEBHOOK_MAX_BODY_BYTES,
	verifyUptimeKumaBridgeSecret,
} from "./bridge";

const BRIDGE_SECRET = "fabricated-uptime-kuma-bridge-secret-0123456789";
const GENERIC_SECRET = "fabricated-generic-signing-secret-0123456789";
const NOW_MS = 1_800_000_000_000;
const ALLOWLIST = ["42", "api-health"] as const;

function bridgeRequest(
	body: unknown,
	headers: Record<string, string> = {
		authorization: `Bearer ${BRIDGE_SECRET}`,
	},
): { rawBody: string; headers: Headers } {
	return {
		rawBody: typeof body === "string" ? body : JSON.stringify(body),
		headers: new Headers(headers),
	};
}

describe("verifyUptimeKumaBridgeSecret", () => {
	test("accepts Bearer or X-Uptime-Kuma-Token secret", () => {
		const bearer = verifyUptimeKumaBridgeSecret({
			...bridgeRequest({ monitorId: "42", status: "DOWN" }),
			secret: BRIDGE_SECRET,
		});
		expect(bearer).toEqual({ ok: true });

		const header = verifyUptimeKumaBridgeSecret({
			...bridgeRequest(
				{ monitorId: "42", status: "DOWN" },
				{ [UPTIME_KUMA_TOKEN_HEADER]: BRIDGE_SECRET },
			),
			secret: BRIDGE_SECRET,
		});
		expect(header).toEqual({ ok: true });
	});

	test("rejects missing, short, or wrong bridge secrets and oversize bodies", () => {
		expect(
			verifyUptimeKumaBridgeSecret({
				...bridgeRequest({ monitorId: "42", status: "DOWN" }),
				secret: "too-short",
			}),
		).toEqual({ ok: false, reason: "not_configured" });

		expect(
			verifyUptimeKumaBridgeSecret({
				...bridgeRequest(
					{ monitorId: "42", status: "DOWN" },
					{ authorization: "Bearer wrong-secret-0123456789abcdef012345" },
				),
				secret: BRIDGE_SECRET,
			}),
		).toEqual({ ok: false, reason: "unauthorized" });

		expect(
			verifyUptimeKumaBridgeSecret({
				rawBody: "x".repeat(UPTIME_KUMA_WEBHOOK_MAX_BODY_BYTES + 1),
				headers: new Headers({ authorization: `Bearer ${BRIDGE_SECRET}` }),
				secret: BRIDGE_SECRET,
			}),
		).toEqual({ ok: false, reason: "body_too_large" });
	});
});

describe("normalizeUptimeKumaBridgeAlert", () => {
	test("emits bounded generic IncidentSignal only for allowlisted production DOWN", () => {
		const res = normalizeUptimeKumaBridgeAlert(
			{
				monitorId: "42",
				status: 0,
				monitorName: "checkout-health",
				environment: "production",
			},
			{ allowlistedMonitorIds: ALLOWLIST, nowMs: NOW_MS },
		);
		expect(res.ok).toBe(true);
		if (!res.ok || res.signal === null) {
			throw new Error("expected normalized signal");
		}
		expect(res.signal.source).toBe("generic");
		expect(res.signal.kind).toBe(UPTIME_KUMA_INCIDENT_KIND);
		expect(res.signal.severity).toBe("high");
		expect(res.signal.service).toBe("checkout-health");
		expect(res.signal.fingerprint).toBe("uptimekuma:42:down");
	});

	test("ignores UP, PENDING, non-production, and non-allowlisted monitors", () => {
		expect(
			normalizeUptimeKumaBridgeAlert(
				{ monitorId: "42", status: "UP" },
				{ allowlistedMonitorIds: ALLOWLIST, nowMs: NOW_MS },
			),
		).toEqual({ ok: true, signal: null, reason: "non_down_status" });

		expect(
			normalizeUptimeKumaBridgeAlert(
				{ monitorId: "42", status: 2 },
				{ allowlistedMonitorIds: ALLOWLIST, nowMs: NOW_MS },
			),
		).toEqual({ ok: true, signal: null, reason: "non_down_status" });

		expect(
			normalizeUptimeKumaBridgeAlert(
				{ monitorId: "42", status: "DOWN", environment: "staging" },
				{ allowlistedMonitorIds: ALLOWLIST, nowMs: NOW_MS },
			),
		).toEqual({ ok: true, signal: null, reason: "non_production" });

		expect(
			normalizeUptimeKumaBridgeAlert(
				{ monitorId: "999", status: "DOWN" },
				{ allowlistedMonitorIds: ALLOWLIST, nowMs: NOW_MS },
			),
		).toEqual({ ok: true, signal: null, reason: "not_allowlisted" });
	});

	test("rejects unknown fields or invalid status values", () => {
		expect(
			normalizeUptimeKumaBridgeAlert(
				{ monitorId: "42", status: "DOWN", extraField: "nope" },
				{ allowlistedMonitorIds: ALLOWLIST, nowMs: NOW_MS },
			),
		).toEqual({ ok: false, reason: "invalid_input" });

		expect(
			normalizeUptimeKumaBridgeAlert(
				{ monitorId: "42", status: 99 },
				{ allowlistedMonitorIds: ALLOWLIST, nowMs: NOW_MS },
			),
		).toEqual({ ok: false, reason: "invalid_input" });
	});
});

describe("processUptimeKumaBridgeDelivery", () => {
	test("signs a valid DOWN event with the generic HMAC contract", () => {
		const req = bridgeRequest({
			monitorId: "api-health",
			status: "DOWN",
			monitorName: "public-api",
		});
		const out = processUptimeKumaBridgeDelivery({
			...req,
			bridgeSecret: BRIDGE_SECRET,
			signingSecret: GENERIC_SECRET,
			allowlistedMonitorIds: ALLOWLIST,
			nowMs: NOW_MS,
		});
		expect(out.ok).toBe(true);
		if (!out.ok || out.action !== "forward") {
			throw new Error("expected forward action");
		}
		const ts = String(Math.floor(NOW_MS / 1000));
		const expectedSig = `sha256=${createHmac("sha256", GENERIC_SECRET)
			.update(`${ts}.`)
			.update(out.rawBody)
			.digest("hex")}`;
		expect(out.headers["x-isolate-timestamp"]).toBe(ts);
		expect(out.headers["x-isolate-signature"]).toBe(expectedSig);
		expect(out.signal.fingerprint).toBe("uptimekuma:api-health:down");
	});
});
