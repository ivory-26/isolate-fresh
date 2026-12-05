import { describe, expect, test } from "bun:test";
import { processUptimeKumaBridgeDelivery } from "@isolate/integrations";
import { localDemo } from "./caller-scope.server";
import {
	acceptIncident,
	createInMemoryIncidentDedupeStore,
	type IncidentIntakeDependencies,
	type IncidentRepositoryRoute,
} from "./incident-intake.server";
import { harness, scope, workflowPin } from "./test-fixtures";

/**
 * Uptime Kuma bridge-backed trigger → generic signed intake tests (Issue #3).
 *
 * Proves:
 * - 1 task created for a valid synthetic DOWN event on an allowlisted monitor
 * - 0 additional tasks created for replay/dedupe, UP, PENDING, and invalid bridge input.
 */

const NOW_MS = 1_800_000_000_000;
const BRIDGE_SECRET = "fabricated-uptime-kuma-bridge-secret-0123456789";
const GENERIC_SECRET = "fabricated-generic-secret-0123456789abcdef";
const ALLOWLIST = ["42"] as const;

const ROUTE: IncidentRepositoryRoute = {
	organizationId: scope.organizationId,
	repositoryId: localDemo.repositoryId,
	branch: "isolate/incident",
	workflowDefinitionId: workflowPin.workflowDefinitionId,
	workflowVersion: workflowPin.workflowVersion,
	fileOwnership: [],
};

function makeIntakeDeps(
	h: ReturnType<typeof harness>,
): IncidentIntakeDependencies {
	return {
		signingSecret: GENERIC_SECRET,
		binding: {
			organizationId: scope.organizationId,
			userId: scope.userId,
			role: "member",
		},
		resolveRepository: async () => ROUTE,
		dedupe: createInMemoryIncidentDedupeStore(),
		submitTask: (input) => h.service.submit(input),
		now: () => new Date(NOW_MS),
	};
}

describe("Uptime Kuma bridge-backed intake", () => {
	test("creates 1 task for valid synthetic DOWN and 0 extra tasks for replay", async () => {
		const h = harness();
		const intake = makeIntakeDeps(h);

		const forwarded = processUptimeKumaBridgeDelivery({
			rawBody: JSON.stringify({
				monitorId: "42",
				status: "DOWN",
				monitorName: "checkout-uptime",
			}),
			headers: new Headers({ authorization: `Bearer ${BRIDGE_SECRET}` }),
			bridgeSecret: BRIDGE_SECRET,
			signingSecret: GENERIC_SECRET,
			allowlistedMonitorIds: ALLOWLIST,
			nowMs: NOW_MS,
		});
		expect(forwarded.ok).toBe(true);
		if (!forwarded.ok || forwarded.action !== "forward") {
			throw new Error("expected forwarded delivery");
		}

		const first = await acceptIncident(intake, {
			rawBody: forwarded.rawBody,
			headers: forwarded.headers,
		});
		expect(first.ok).toBe(true);
		if (!first.ok || !("taskId" in first)) {
			throw new Error("expected created task");
		}
		expect(first.deduped).toBe(false);
		expect(h.tasks.calls).toHaveLength(1);
		expect(h.queue.calls).toHaveLength(1);

		// Replay within 30-minute dedupe window creates 0 extra tasks.
		const replay = await acceptIncident(intake, {
			rawBody: forwarded.rawBody,
			headers: forwarded.headers,
		});
		expect(replay).toEqual({
			ok: true,
			taskId: first.taskId,
			jobId: first.jobId,
			deduped: true,
		});
		expect(h.tasks.calls).toHaveLength(1);
		expect(h.queue.calls).toHaveLength(1);
	});

	test("creates 0 tasks for UP, PENDING, non-allowlisted monitor, and invalid bridge input", async () => {
		const h = harness();
		const intake = makeIntakeDeps(h);

		const ignoredCases: unknown[] = [
			{ monitorId: "42", status: "UP" },
			{ monitorId: "42", status: "PENDING" },
			{ monitorId: "42", status: 1 },
			{ monitorId: "42", status: 2 },
			{ monitorId: "99", status: "DOWN" },
		];

		for (const payload of ignoredCases) {
			const res = processUptimeKumaBridgeDelivery({
				rawBody: JSON.stringify(payload),
				headers: new Headers({ authorization: `Bearer ${BRIDGE_SECRET}` }),
				bridgeSecret: BRIDGE_SECRET,
				signingSecret: GENERIC_SECRET,
				allowlistedMonitorIds: ALLOWLIST,
				nowMs: NOW_MS,
			});
			expect(res.ok).toBe(true);
			if (res.ok) expect(res.action).toBe("ignore");
		}

		// Invalid bridge inputs (bad secret, malformed JSON, unknown fields)
		const badSecret = processUptimeKumaBridgeDelivery({
			rawBody: JSON.stringify({ monitorId: "42", status: "DOWN" }),
			headers: new Headers({ authorization: "Bearer wrong-secret-0123456789" }),
			bridgeSecret: BRIDGE_SECRET,
			signingSecret: GENERIC_SECRET,
			allowlistedMonitorIds: ALLOWLIST,
			nowMs: NOW_MS,
		});
		expect(badSecret).toEqual({ ok: false, reason: "unauthorized" });

		const badJson = processUptimeKumaBridgeDelivery({
			rawBody: "{not-json",
			headers: new Headers({ authorization: `Bearer ${BRIDGE_SECRET}` }),
			bridgeSecret: BRIDGE_SECRET,
			signingSecret: GENERIC_SECRET,
			allowlistedMonitorIds: ALLOWLIST,
			nowMs: NOW_MS,
		});
		expect(badJson).toEqual({ ok: false, reason: "invalid_input" });

		const extraField = processUptimeKumaBridgeDelivery({
			rawBody: JSON.stringify({
				monitorId: "42",
				status: "DOWN",
				unexpected: true,
			}),
			headers: new Headers({ authorization: `Bearer ${BRIDGE_SECRET}` }),
			bridgeSecret: BRIDGE_SECRET,
			signingSecret: GENERIC_SECRET,
			allowlistedMonitorIds: ALLOWLIST,
			nowMs: NOW_MS,
		});
		expect(extraField).toEqual({ ok: false, reason: "invalid_input" });

		// Even if an attacker sends an invalid generic payload directly to intake:
		const badIntake = await acceptIncident(intake, {
			rawBody: JSON.stringify({ monitorId: "42", status: "DOWN" }),
			headers: new Headers({
				"x-isolate-timestamp": String(Math.floor(NOW_MS / 1000)),
				"x-isolate-signature": `sha256=${"0".repeat(64)}`,
			}),
		});
		expect(badIntake).toEqual({ ok: false, code: "UNAUTHORIZED" });

		expect(h.tasks.calls).toHaveLength(0);
		expect(h.queue.calls).toHaveLength(0);
	});
});
