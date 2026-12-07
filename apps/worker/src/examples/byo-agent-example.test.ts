import { describe, expect, test } from "bun:test";
import { runByoAgentExample } from "./byo-agent-example";

describe("runByoAgentExample", () => {
	test("runs a benign sample task through bootstrapWorkers with platform tool gating and usage reporting", async () => {
		const result = await runByoAgentExample();
		expect(result.finalStatus).toBe("review_ready");
		expect(result.readOutput).toMatchObject({
			state: "executed",
			audited: true,
		});
		expect(result.pushOutput).toMatchObject({
			state: "denied",
			reason: "APPROVAL_REQUIRED",
		});
		expect(
			result.toolInvocations.map((d) => [
				d.toolName,
				d.outcome,
				d.denialReason,
			]),
		).toEqual([
			["repo.read_file", "executed", null],
			["git.push_branch", "denied", "APPROVAL_REQUIRED"],
		]);
		expect(result.usageRecords).toHaveLength(2);
		const modelUsage = result.usageRecords.find((u) => u.provider === "custom");
		expect(modelUsage).toMatchObject({
			provider: "custom",
			modelId: "sample-byo-v1",
			promptTokens: 48,
			completionTokens: 16,
			costUsd: null,
		});
	});

	test("fails the task cleanly when the injected transport returns a provider error", async () => {
		const result = await runByoAgentExample({
			transport: async () => {
				throw Object.assign(new Error("unauthorized"), { status: 401 });
			},
		});
		expect(result.finalStatus).toBe("failed");
		expect(
			result.events.some((event) => event.type === "agent.turn_started"),
		).toBe(true);
		expect(
			result.events.some((event) => event.type === "agent.turn_finished"),
		).toBe(false);
		expect(result.usageRecords.some((u) => u.provider === "custom")).toBe(
			false,
		);
	});
});
