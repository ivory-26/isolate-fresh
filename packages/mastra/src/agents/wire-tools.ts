import type { ToolsInput } from "@mastra/core/agent";

const DISALLOWED_WIRE_CHARS = /[^a-zA-Z0-9_-]/g;

/**
 * Converts a canonical Isolate tool name (e.g. `repo.read_file`) into an
 * OpenAI/Codex wire-safe function name (`repo__read_file`, matching
 * `^[a-zA-Z0-9_-]+$`).
 */
export function sanitizeWireToolName(name: string): string {
	const replaced = name.replace(DISALLOWED_WIRE_CHARS, "__");
	return replaced.length > 0 ? replaced : "tool";
}

export type WireToolNameMaps = {
	readonly wireToCanonical: ReadonlyMap<string, string>;
	readonly canonicalToWire: ReadonlyMap<string, string>;
};

export type MappedWireTools = WireToolNameMaps & {
	readonly tools: ToolsInput;
};

/**
 * Builds deterministic canonical <-> wire name maps for a tool collection with
 * collision-safe suffixing. Maps both canonical and sanitized names back to the
 * canonical name so callers stay idempotent.
 */
export function createWireToolNameMaps(
	toolNames: Iterable<string>,
): WireToolNameMaps {
	const wireToCanonical = new Map<string, string>();
	const canonicalToWire = new Map<string, string>();
	const usedWireNames = new Set<string>();

	for (const canonical of toolNames) {
		const baseWire = sanitizeWireToolName(canonical);
		let wireName = baseWire;
		let suffix = 2;
		while (usedWireNames.has(wireName)) {
			wireName = `${baseWire}_${suffix++}`;
		}
		usedWireNames.add(wireName);
		canonicalToWire.set(canonical, wireName);
		wireToCanonical.set(wireName, canonical);
		if (!wireToCanonical.has(canonical)) {
			wireToCanonical.set(canonical, canonical);
		}
	}

	return { wireToCanonical, canonicalToWire };
}

/**
 * Re-keys a Mastra `ToolsInput` record under `^[a-zA-Z0-9_-]+$` wire names
 * while delegating execution cleanly to the underlying policy-wired tool
 * objects (so audit logs and policy checks continue using canonical names).
 */
export function mapToolsToWireNames(tools: ToolsInput): MappedWireTools {
	const entries = Object.entries(tools);
	const { wireToCanonical, canonicalToWire } = createWireToolNameMaps(
		entries.map(([name]) => name),
	);
	const mapped: Record<string, ToolsInput[string]> = {};

	for (const [canonicalName, tool] of entries) {
		if (tool === undefined) continue;
		const wireName = canonicalToWire.get(canonicalName) ?? canonicalName;
		mapped[wireName] =
			typeof tool === "object" && tool !== null && "id" in tool
				? { ...tool, id: wireName }
				: tool;
	}

	return {
		tools: mapped as ToolsInput,
		wireToCanonical,
		canonicalToWire,
	};
}
