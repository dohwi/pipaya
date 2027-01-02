import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import Type from "typebox";
import { stringEnum } from "./string-enum.ts";
import type { ToolPlanEntry } from "./tool-plan.ts";
import { TOOL_DEFS, type ToolDef } from "./tools.ts";

export const BUILTIN_LOAD = "builtin_load";

// Keep coding, coordination, active goals and approval tools one call away. Only the
// original definitions qualify: an extension can give the same name another meaning.
const management = new Map([
	["schedule", "scheduled prompts"],
	["sidebar", "projects, folders, icons, tab pins"],
	["app_settings", "device preferences and shortcuts"],
	["server_settings", "models and server configuration"],
	["mcp", "manage MCP servers, not their tools"],
]);

/** Receipts, not model-generated arguments. Replaying only the active prefix also
 * handles partial forks, rewind, idle eviction and compaction without a second cache. */
export function loadedBuiltins(messages: readonly AgentMessage[]): Set<string> {
	const active = new Set<string>();
	for (const m of messages) {
		if (m.role !== "toolResult" || m.toolName !== BUILTIN_LOAD || m.isError) continue;
		const loaded = (m.details as { loaded?: unknown } | undefined)?.loaded;
		if (Array.isArray(loaded)) for (const name of loaded) if (management.has(name)) active.add(name);
	}
	return active;
}

export function canLoadBuiltin(tools: AgentTool<any>[], name: string): boolean {
	const names = tools.find(t => t.name === BUILTIN_LOAD)?.parameters?.properties?.names?.items?.enum;
	return Array.isArray(names) && names.includes(name);
}

function loader(names: string[]): ToolDef {
	const description = `Load Pipaya tools for the next step, then call them separately. Only as requested; never send secrets. ${names.map(n => `${n}: ${management.get(n)}`).join("; ")}.`;
	const parameters = Type.Object({ names: Type.Array(stringEnum(names), { minItems: 1, maxItems: management.size }) }, { additionalProperties: false });
	return {
		name: BUILTIN_LOAD, description,
		create: (): AgentTool<typeof parameters> => ({
			name: BUILTIN_LOAD, label: "Load built-in tools", description, parameters,
			async execute(_id, args) {
				const loaded = [...new Set(args.names)];
				return { content: [{ type: "text", text: `Requested for next step: ${loaded.join(", ")}. No action taken.` }], details: { loaded } };
			},
		}),
	};
}

/** Apply only after tool switches. Loading changes visibility, never a permission or a handler. */
export function nativeLoadout(plan: ToolPlanEntry[], defs: Record<string, ToolDef>, active: ReadonlySet<string>) {
	if (defs[BUILTIN_LOAD] || plan.some(t => t.name === BUILTIN_LOAD)) return { plan, defs }; // Respect a pre-existing extension name.
	const available = [...management.keys()].filter(name => defs[name] && defs[name] === TOOL_DEFS[name] && plan.some(t => t.name === name && !t.off));
	const deferred = new Set(available.filter(name => !active.has(name)));
	if (!deferred.size) return { plan, defs };
	// Keep the loader schema stable across additions so incremental providers can append just the new tools.
	const next = plan.filter(t => !deferred.has(t.name));
	next.push({ name: BUILTIN_LOAD, source: "always", off: false });
	return { plan: next, defs: { ...defs, [BUILTIN_LOAD]: loader(available) } };
}
