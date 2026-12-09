import type { Wire } from "./rpc.ts";

const string = (s: unknown) => typeof s === "string" ? s : undefined;
export const finalStatus = (s: unknown) => s === "completed" || s === "failed";
export const parentCall = (u: Wire) => string(u._meta?.claudeCode?.parentToolUseId);

/** ACP v1: identify the actual tool, not a word such as 'agent' in a command or description. */
export function nativeTask(provider: string, u: Wire) {
	const raw = u.rawInput ?? (provider === "acp-agy" ? u.args : undefined) ?? {};
	const tool = u._meta?.claudeCode?.toolName ?? u.name;
	if (provider === "acp-claude" && (tool === "Task" || tool === "Agent")) {
		return { task: string(raw.prompt) || string(raw.description) || string(u.title) || "", role: string(raw.subagent_type), model: string(raw.model) };
	}
	// agy 1.5.25's ToolCallSessionUpdate carries `name`, `args` and `rawInput`. Older reports
	// may only have a title. Never classify a different named tool from its argument shape.
	if (provider === "acp-agy" && (tool ?? u.title) === "invoke_subagent") {
		const specs: Wire[] = Array.isArray(raw.Subagents) ? raw.Subagents.filter((s: Wire) => s && typeof s === "object") : [];
		const field = (key: string) => [...new Set(specs.map(s => string(s[key])).filter(Boolean))].join(", ") || undefined;
		return { task: specs.map(s => string(s.Prompt)).filter(Boolean).join("\n\n") || string(u.title) || "", role: field("TypeName"), model: field("Model") };
	}
	if (provider === "acp-codex" && u.title === "spawnAgent" && typeof raw.senderThreadId === "string") {
		return { task: string(raw.prompt) || "", model: string(raw.model) };
	}
	return undefined;
}

/** Updates are patches. Claude can send the prompt as start content and then only rawOutput on completion. */
export function mergeTool(provider: string, previous: Wire, u: Wire): Wire {
	const next = { ...previous, ...u };
	if (previous._meta || u._meta) next._meta = { ...previous._meta, ...u._meta, claudeCode: { ...previous._meta?.claudeCode, ...u._meta?.claudeCode } };
	if (finalStatus(previous.status) && !finalStatus(u.status)) next.status = previous.status;
	const native = nativeTask(provider, next);
	if (native) {
		const firstEnd = finalStatus(u.status) && !finalStatus(previous.status);
		const hookOutput = u._meta?.claudeCode?.toolResponse?.content;
		// Drop the input preview when the report comes, but not an earlier output-only update.
		if (u.rawOutput != null || (firstEnd && previous.rawOutput == null) || (hookOutput && !u.content?.length && previous.rawOutput == null)) next.content = u.content;
		if (finalStatus(previous.status) && u.rawOutput == null && !hookOutput && (!u.content?.length || (u.rawInput && !finalStatus(u.status)))) next.content = previous.content;
	}
	return next;
}

/** A Codex wait reports outcomes keyed by receiver thread, not by the id of the original spawn tool. */
export class CodexOutcomes {
	private readonly calls = new Map<string, string>();
	parentOfActivity(u: Wire) { return this.calls.get(u.rawInput?.agentThreadId); }
	observe(u: Wire, revise: (id: string, patch: Wire) => void) {
		const raw = u.rawInput;
		if (!raw || typeof raw.senderThreadId !== "string" || !Array.isArray(raw.receiverThreadIds)) return;
		if (u.title === "spawnAgent") for (const id of raw.receiverThreadIds) if (typeof id === "string" && id) this.calls.set(id, u.toolCallId);
		for (const [thread, s] of Object.entries(raw.agentsStates ?? {})) {
			const call = this.calls.get(thread), state = s as Wire | null;
			if (!call || !state || !["completed", "errored", "interrupted", "shutdown", "notFound"].includes(state.status)) continue;
			revise(call, { status: state.status === "completed" ? "completed" : "failed", rawOutput: string(state.message) || state.status });
		}
	}
}
