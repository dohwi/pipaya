import type { Wire } from "./rpc.ts";

const string = (s: unknown) => typeof s === "string" ? s : undefined;
export const finalStatus = (s: unknown) => s === "completed" || s === "failed";
export const parentCall = (u: Wire) => string(u._meta?.claudeCode?.parentToolUseId);

/** Old Antigravity adapters omitted the name; only an unnamed execute or a known shell tool can carry a command report. */
export const agyCommand = (provider: string, u: Wire) => provider === "acp-agy" && u.kind === "execute" && (u.name == null || u.name === "run_command" || u.name === "command_status");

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

// Keep the origin of buffered content, not just the latest patch's type/args. A tool may
// acquire its native name or prompt several patches after the CLI showed its input preview.
const inputDisplay = Symbol("possible input display");
type BufferedTool = Wire & { [inputDisplay]?: boolean };
export const explicitOutput = (u: Wire) => u.rawOutput != null || u._meta?.claudeCode?.toolResponse?.content != null;

export function mergeTool(provider: string, previous: BufferedTool, u: Wire): BufferedTool {
	const next = { ...previous, ...u };
	if (previous._meta || u._meta) next._meta = { ...previous._meta, ...u._meta, claudeCode: { ...previous._meta?.claudeCode, ...u._meta?.claudeCode } };
	if (finalStatus(previous.status) && !finalStatus(u.status)) next.status = previous.status;
	const output = explicitOutput(u);
	if (u.content?.length) next[inputDisplay] = !output && !finalStatus(u.status) && (u.sessionUpdate === "tool_call" || u.rawInput != null || u.args != null);
	// A final run_command report can arrive as rawOutput after a streamed preview (or as
	// a correction to an earlier report). Do not let old display blocks hide the new output.
	if (agyCommand(provider, next) && u.rawOutput != null && !u.content?.length) next.content = undefined;
	const native = nativeTask(provider, next);
	if (native) {
		const matchesTask = (content: Wire[] | undefined) => content?.length === 1 && content[0]?.content?.text === native.task;
		const buffered = previous[inputDisplay] && matchesTask(previous.content) ? undefined : previous.content;
		const preview = next[inputDisplay] && matchesTask(u.content);
		const accepted = u.content?.length && !preview;
		next.content = accepted ? u.content : output ? undefined : buffered;
		if (!accepted) next[inputDisplay] = !!next.content && previous[inputDisplay];
		if (u.rawOutput == null) next.rawOutput = previous.rawOutput;
	}
	return next;
}

/** A Codex wait reports outcomes keyed by receiver thread, not by the id of the original spawn tool. */
export class CodexOutcomes {
	private readonly calls = new Map<string, { id: string; outcomeSeen: boolean }>();
	// id -> thread, oldest first. Unknown receiver activity must not pin every historical call.
	private readonly unmatched = new Map<string, string>();
	unmatchedActivity(id: string) { return this.unmatched.has(id); }
	withParent(u: Wire): Wire {
		const thread = u.rawInput?.agentThreadId;
		if (typeof thread !== "string" || !thread) return u;
		const parent = this.calls.get(thread);
		if (!parent) {
			this.unmatched.set(u.toolCallId, thread);
			if (this.unmatched.size > 256) this.unmatched.delete(this.unmatched.keys().next().value!);
		}
		return parent ? { ...u, codexParentId: parent.id } : u;
	}
	observe(u: Wire, revise: (id: string, patch: Wire) => void) {
		const raw = u.rawInput;
		if (!raw || typeof raw.senderThreadId !== "string" || !Array.isArray(raw.receiverThreadIds)) return;
		if (u.title === "spawnAgent") for (const thread of raw.receiverThreadIds) {
			if (typeof thread !== "string" || !thread || this.calls.get(thread)?.id === u.toolCallId) continue;
			this.calls.set(thread, { id: u.toolCallId, outcomeSeen: false });
			for (const [id, receiver] of this.unmatched) if (receiver === thread) {
				this.unmatched.delete(id);
				revise(id, { codexParentId: u.toolCallId });
			}
		}
		for (const [thread, s] of Object.entries(raw.agentsStates ?? {})) {
			const call = this.calls.get(thread), state = s as Wire | null;
			if (!call || !state) continue;
			// Disappearance without a task report is a fallback failure. It cannot supersede
			// an outcome, but a real report arriving after it still wins.
			const disappeared = state.status === "shutdown" || state.status === "notFound";
			if (disappeared ? call.outcomeSeen : !["completed", "errored", "interrupted"].includes(state.status)) continue;
			call.outcomeSeen = true;
			revise(call.id, { status: state.status === "completed" ? "completed" : "failed", rawOutput: string(state.message) || state.status });
		}
	}
}
