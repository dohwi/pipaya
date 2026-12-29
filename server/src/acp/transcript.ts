import type { AssistantMessage, ImageContent, TextContent, ToolCall, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import { agyMcpInput, bridgeToolName, codexMcpInput } from "./bridge.ts";
import { agyCommand, CodexOutcomes, mergeTool, nativeTask, parentCall } from "./native-tools.ts";
import type { Wire } from "./rpc.ts";

const str = (value: unknown): string | undefined => typeof value === "string" ? value : undefined;
const num = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) ? value : undefined;
const object = (value: unknown): Wire => value && typeof value === "object" && !Array.isArray(value) ? value as Wire : {};

export function contentText(value: Wire | undefined): string {
	if (value?.type === "resource_link" && typeof value.uri === "string") return `[${str(value.name) ?? value.uri}](${value.uri})`;
	return value?.type === "text" ? str(value.text) ?? "" : `[${str(value?.type) ?? "content"}]`;
}

function outputText(value: unknown): string {
	if (value == null) return "";
	if (typeof value === "string") return value;
	if (Array.isArray(value)) return value.map(v => v?.type === "text" ? str(v.text) ?? "" : `[${str(v?.type) ?? "structured tool output"}]`).join("\n");
	if (typeof value === "object") {
		const raw = object(value);
		if (typeof raw.text === "string") return raw.text;
		if (typeof raw.message === "string") return raw.message;
		if (typeof raw.content === "string" || Array.isArray(raw.content)) return outputText(raw.content);
		// Never dump an opaque SDK envelope (it may contain auth metadata or base64 data).
		return "[structured tool output]";
	}
	return String(value);
}

// agy reports a finished shell invocation as ACP "completed" even when the command failed.
// Only its report header counts; command stdout may itself quote another command's status.
const agyExitHeader = /^(?:The tool's output was truncated due to being too long\. You can find the full output in a file at [^\r\n]+\r?\n\r?\nHere is a preview with the middle of the output truncated:\r?\n)?(?:Duration: [^\r\n]+\r?\n)?Command exited with code (\d{1,10})\.(?=\r?\n|$)/;

export function commandFailed(details: { acp: { exitCode?: number } }): boolean {
	return details.acp.exitCode !== undefined && details.acp.exitCode !== 0;
}

export function mapTool(id: string, u: Wire, provider = "", codexBridgeName?: string, storedContent?: (TextContent | ImageContent)[]) {
	const mcp = provider === "acp-codex" ? codexMcpInput(u) : provider === "acp-agy" ? agyMcpInput(u) : undefined;
	const kind = str(u.kind) ?? "other", title = str(u.title) ?? str(u.name) ?? "";
	const raw = object(u.rawInput ?? (provider === "acp-agy" ? u.args : undefined));
	const locations = Array.isArray(u.locations) ? u.locations.flatMap((l: Wire) => {
		if (typeof l?.path !== "string") return [];
		const line = num(l.line);
		return [{ path: l.path as string, ...(line !== undefined ? { line } : {}) }];
	}) : undefined;
	const path = str(raw.file_path) ?? str(raw.path) ?? locations?.[0]?.path;
	const blocks: Wire[] = Array.isArray(u.content) ? u.content : [];
	const diffs = blocks.filter(b => b?.type === "diff" && typeof b.path === "string");
	let name: string, args: ToolCall["arguments"];
	const native = nativeTask(provider, u);
	const bridge = bridgeToolName(provider, u, codexBridgeName);
	if (bridge) {
		name = bridge;
		args = { ...(mcp ? object(mcp.arguments) : raw) };
		delete args.toolSummary;
	} else if (native) {
		name = "subagent";
		args = Object.fromEntries(Object.entries(native).filter((v): v is [string, string] => typeof v[1] === "string"));
	} else switch (mcp ? "other" : kind) {
		case "execute": {
			const cmd = raw.command ?? raw.cmd ?? raw.args;
			name = "bash"; args = { command: str(cmd) ?? (Array.isArray(cmd) ? cmd.filter((x: unknown) => typeof x === "string").join(" ") : title) }; break;
		}
		case "read": {
			const offset = num(raw.offset), limit = num(raw.limit);
			name = "read"; args = { path: path ?? "", ...(offset !== undefined ? { offset } : {}), ...(limit !== undefined ? { limit } : {}) }; break;
		}
		case "edit": {
			const [first, ...rest] = diffs;
			const texts = (d: Wire) => ({ oldText: str(d.oldText) ?? "", newText: str(d.newText) ?? "" });
			name = first ? "edit" : "write";
			const multiFile = first && rest.some(d => d.path !== first.path);
			args = multiFile ? { edits: diffs.map(d => ({ path: d.path, ...texts(d) })) }
				: first ? { path: first.path, ...texts(first), ...(rest.length ? { edits: rest.map(texts) } : {}) } : { path: path ?? "" }; break;
		}
		case "delete": case "move": name = "edit"; args = { path: path ?? "" }; break;
		case "search": name = "grep"; args = { pattern: str(raw.pattern) ?? str(raw.query) ?? title, ...(path !== undefined ? { path } : {}) }; break;
		case "fetch": name = "fetch"; args = { url: str(raw.url) ?? title }; break;
		// A reserved heading travels with the call from its first live update; raw title is an ordinary argument.
		default: name = "acp_tool"; args = { ...(mcp ? object(mcp.arguments) : raw), acpTitle: title };
	}
	// Parentage is transport metadata, never inferred from a raw tool argument.
	delete args.acpParentId;
	const parent = parentCall(u) ?? (provider === "acp-codex" ? str(u.codexParentId) : undefined);
	if (parent && parent !== id) args.acpParentId = parent;
	const call: ToolCall = { type: "toolCall", id, name, arguments: args };
	const content: (TextContent | ImageContent)[] = [];
	let text = "", remaining = native ? Infinity : 20000;
	const flush = () => { if (text) content.push({ type: "text", text }); text = ""; };
	for (const b of blocks) {
		const c = b?.content;
		if (b?.type === "content" && c?.type === "image" && typeof c.data === "string" && typeof c.mimeType === "string") {
			flush(); content.push({ type: "image", data: c.data, mimeType: c.mimeType }); continue;
		}
		const line = b?.type === "content" ? contentText(c) : b?.type === "diff" ? `diff ${str(b.path) ?? ""}\n${(str(b.newText) ?? "").slice(0, 4000)}`
			: b?.type === "terminal" ? `[terminal ${str(b.terminalId) ?? ""}]` : "";
		const add = (text && line ? `\n${line}` : line).slice(0, remaining);
		remaining -= add.length; text += add;
	}
	flush();
	if (!content.some(b => b.type === "text" && b.text.trim())) {
		const raw = outputText(u.rawOutput ?? (native ? u._meta?.claudeCode?.toolResponse?.content : undefined));
		// Images are part of the report, but cannot supply the CLI's textual explanation.
		const fallback = raw.trim() ? (native || raw.length <= 20000 ? raw : `${raw.slice(0, 20000)}\n[…]`) : u.status === "failed" ? "interrupted" : "";
		if (fallback) {
			const images = content.filter(b => b.type === "image");
			content.splice(0, content.length, ...images, { type: "text", text: fallback });
		}
	}
	const effectiveContent = storedContent ?? content;
	const report = effectiveContent.find(b => b.type === "text" && b.text.trim());
	const code = agyCommand(provider, u) && name === "bash" && u.status === "completed" && report?.type === "text"
		? agyExitHeader.exec(report.text)?.[1] : undefined;
	// Preserve structured MCP identity for display only; never infer it from a title or raw tool arguments.
	const server = mcp?.server ?? (provider === "acp-claude" ? u._meta?.claudeCode?.mcpServer?.name : undefined);
	const mcpServer = name === "acp_tool" && typeof server === "string" && /^[\w-]{1,32}$/.test(server) ? server : undefined;
	const details = { acp: { kind, title, ...(mcpServer ? { mcpServer } : {}), status: str(u.status) ?? "pending", ...(code !== undefined ? { exitCode: Number(code) } : {}), ...(locations ? { locations } : {}) } };
	return { call, details, content: effectiveContent.length ? effectiveContent : [{ type: "text" as const, text: "" }] };
}

const emptyUsage = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });

/** The two synthetic user messages Claude writes when an active response/tool is interrupted. */
export const claudeInterruptMarker = (text: unknown): boolean => text === "[Request interrupted by user]" || text === "[Request interrupted by user for tool use]";

/** One user prompt of a replayed conversation and the answer that followed it, as pi messages. */
export interface ReplayedTurn { text: string; messages: (UserMessage | AssistantMessage | ToolResultMessage)[] }

export interface AcpCallEntry { wire: Wire; call: ToolCall; message: AssistantMessage; result?: ToolResultMessage; keepStoredReport?: boolean; pipayaDetails?: Record<string, unknown>; turn?: number }

/**
 * Rebuilds the conversation an agent CLI replays on `session/load` (its `session/update`s, oldest first) as pi messages,
 * one entry per user prompt. Tool calls become `toolCall` blocks with their results after the message that made them,
 * as a live turn records them. Updates before the first prompt (and plan, mode or usage updates) are left out.
 */
export function replayTurns(updates: Wire[], meta: ReplayMeta, now = Date.now()): ReplayedTurn[] {
	const replay = createReplay(meta);
	for (const u of updates) replay.push(u);
	return replay.finish(now);
}

interface ReplayMeta { provider: string; model: string; codexBridgeName?: string; calls?: Map<string, AcpCallEntry>; codex?: CodexOutcomes }

/** A merge preserves the previous fields; only changed values can alter their JSON byte counts.
 * Avoid rescanning a large, unchanged diff for each status notification. Small calls use a
 * single serialization. Incoming Wire values are immutable JSON; mergeTool never deletes keys. */
function mergedBytes(wire: Wire, previous?: Wire, bytes = 0) {
	if (previous && bytes >= 4096) {
		let delta = 0;
		for (const key of Object.keys(wire)) {
			const next = wire[key], before = previous[key];
			if (next === before && Object.hasOwn(previous, key)) continue;
			// Every tool has a serialized toolCallId, so each other field also accounts for one comma.
			const wasPresent = Object.hasOwn(previous, key) && before !== undefined;
			if (wasPresent !== (next !== undefined)) {
				const field = Buffer.byteLength(JSON.stringify(key)) + 2;
				delta += wasPresent ? -field : field;
			}
			if (next !== undefined) delta += Buffer.byteLength(JSON.stringify(next));
			if (wasPresent) delta -= Buffer.byteLength(JSON.stringify(before));
		}
		return bytes + delta;
	}
	return Buffer.byteLength(JSON.stringify(wire));
}

/** Fold the stream as it arrives instead of buffering one JSON envelope per token until session/load returns. */
export function createReplay(meta: ReplayMeta) {
	const turns: ReplayedTurn[] = [];
	let turn: ReplayedTurn | undefined;
	let user: UserMessage | undefined;
	let reply: AssistantMessage | undefined;
	let userMessageId: string | undefined;
	const calls = meta.calls ?? new Map<string, AcpCallEntry>();
	const codex = meta.codex ?? new CodexOutcomes();
	let pending: string[] = [];
	let at = 0, blocks = 0, retainedBytes = 0;
	const toolSizes = new Map<string, number>();
	const charge = (id: string, wire: Wire, previous?: Wire) => {
		const old = toolSizes.get(id) ?? 0;
		const size = mergedBytes(wire, previous, old);
		retainedBytes += size - old;
		toolSizes.set(id, size);
	};
	const revise = (id: string, patch: Wire) => {
		const entry = calls.get(id);
		if (!entry) return;
		const previous = entry.wire;
		entry.wire = mergeTool(meta.provider, previous, patch);
		if (meta.provider === "acp-codex") entry.wire = codex.withParent(entry.wire);
		charge(id, entry.wire, previous);
		// Pending calls are projected once at the end of the batch. Late handbacks must still
		// repair an already-emitted call and its result together.
		if (!entry.result) return;
		const { call, details, content } = mapTool(id, entry.wire, meta.provider, meta.codexBridgeName);
		Object.assign(entry.call, call);
		Object.assign(entry.result, { toolName: call.name, details, content, isError: entry.wire.status === "failed" || commandFailed(details) });
	};
	const closeReply = (stop: "stop" | "toolUse" | "aborted") => {
		if (!reply || !turn) return;
		reply.stopReason = stop === "aborted" ? stop : pending.length ? "toolUse" : stop;
		turn.messages.push(reply);
		for (const id of pending) {
			const entry = calls.get(id)!;
			const status = str(entry.wire.status);
			const interrupted = stop === "aborted" && status !== "completed" && status !== "failed";
			if (interrupted) {
				const previous = entry.wire;
				entry.wire = { ...previous, status: "failed" };
				charge(id, entry.wire, previous);
			}
			const { call, content, details } = mapTool(id, entry.wire, meta.provider, meta.codexBridgeName);
			Object.assign(entry.call, call);
			turn.messages.push(entry.result = { role: "toolResult", toolCallId: id, toolName: entry.call.name, content, details, isError: interrupted || status === "failed" || commandFailed(details), timestamp: at++ });
		}
		reply = undefined; pending = [];
	};
	const answer = (): AssistantMessage | undefined => {
		if (!turn) return undefined;
		if (user) { turn.messages.push(user); user = undefined; }
		return reply ??= { role: "assistant" as const, api: "acp", provider: meta.provider, model: meta.model, content: [], timestamp: at++, usage: emptyUsage(), stopReason: "stop" };
	};
	const abortTurn = () => {
		const m = answer();
		if (!m) return;
		m.errorMessage = "aborted";
		closeReply("aborted");
		turn = undefined;
	};
	const push = (u: Wire) => {
		// Child text/inner prompts are not words said by the parent or by the person.
		if (u && parentCall(u) && ["agent_thought_chunk", "agent_message_chunk", "user_message_chunk"].includes(u.sessionUpdate)) return;
		switch (u?.sessionUpdate) {
			case "user_message_chunk": {
				const c = object(u.content);
				if (c.type === "text" && claudeInterruptMarker(c.text)) { abortTurn(); break; }
				const messageId = str(u.messageId);
				if (!user || (messageId !== undefined && userMessageId !== undefined && messageId !== userMessageId)) {
					if (user && turn) turn.messages.push(user);
					closeReply("stop");
					user = { role: "user", content: [], timestamp: at++ };
					turn = { text: "", messages: [] };
					turns.push(turn);
				}
				userMessageId = messageId;
				const parts = user.content as (TextContent | ImageContent)[];
				if (c.type === "image" && typeof c.data === "string" && c.data && typeof c.mimeType === "string") {
					retainedBytes += Buffer.byteLength(c.data) + Buffer.byteLength(c.mimeType);
					blocks++;
					parts.push({ type: "image", data: c.data, mimeType: c.mimeType });
				} else {
					const text = contentText(c);
					retainedBytes += Buffer.byteLength(text);
					if (!text) break;
					const last = parts.at(-1);
					if (last?.type === "text") last.text += text;
					else { blocks++; parts.push({ type: "text", text }); }
					if (!turn!.text) turn!.text = text;
				}
				break;
			}
			case "agent_message_chunk": case "agent_thought_chunk": {
				if (!turn) break;
				// words after tool calls start the next message, after the calls' results
				if (pending.length) closeReply("toolUse");
				const m = answer()!;
				const text = contentText(object(u.content));
				retainedBytes += Buffer.byteLength(text);
				if (!text) break;
				const last = m.content.at(-1);
				if (last?.type !== (u.sessionUpdate === "agent_message_chunk" ? "text" : "thinking")) blocks++;
				if (u.sessionUpdate === "agent_message_chunk") {
					if (last?.type === "text") last.text += text; else m.content.push({ type: "text", text });
				} else if (last?.type === "thinking") last.thinking += text; else m.content.push({ type: "thinking", thinking: text });
				break;
			}
			case "tool_call": case "tool_call_update": {
				const id = u.toolCallId;
				if (typeof id !== "string") break;
				if (calls.has(id)) revise(id, u);
				else {
					if (!turn) break;
					const m = answer()!;
					const patch = meta.provider === "acp-codex" ? codex.withParent(u) : u;
					const wire = mergeTool(meta.provider, {}, patch);
					// Reserve the block's position without pinning a superseded diff or preview.
					const call: ToolCall = { type: "toolCall", id, name: "acp_tool", arguments: {} };
					calls.set(id, { wire, call, message: m });
					charge(id, wire);
					m.content.push(call); pending.push(id);
				}
				if (meta.provider === "acp-codex") codex.observe(calls.get(id)!.wire, revise);
				break;
			}
		}
	};
	const finish = (now = Date.now()) => {
		if (user && turn) turn.messages.push(user);
		closeReply("stop");
		for (const t of turns) for (const m of t.messages) m.timestamp += now - at;
		// A prompt the CLI shows nothing for (an empty or local command) is not a turn.
		return turns.filter(t => t.text.trim() || t.messages.some(m => m.role !== "user"));
	};
	return { push, finish, get blockCount() { return blocks; }, get messageCount() { return at; }, get retainedBytes() { return retainedBytes; } };
}

/** The text a person typed for a stored user message: its first text part. */
export function promptText(message: { role: string; content?: unknown }): string {
	if (message.role !== "user") return "";
	if (typeof message.content === "string") return message.content;
	const first = Array.isArray(message.content) ? message.content.find((b: Wire) => b?.type === "text") : undefined;
	return typeof first?.text === "string" ? first.text : "";
}

const samePrompt = (a: string, b: string) => !!a && !!b && (a === b || a.startsWith(b) || b.startsWith(a));

/** Two texts match when either is a prefix of the other. Index distinct replay
 * strings in lexical order: extensions are contiguous, shorter prefixes follow
 * parent links. Only actual matches enter the result, even if one prompt is "a". */
function promptIndex(replay: string[]) {
	const positions = new Map<string, number[]>();
	for (let i = replay.length - 1; i >= 0; i--) {
		const text = replay[i]!;
		if (!text) continue;
		const bucket = positions.get(text);
		if (bucket) bucket.push(i); else positions.set(text, [i]);
	}
	const texts = [...positions.keys()].sort();
	const groups = texts.map(text => positions.get(text)!);
	const parent: number[] = [], counts = [0];
	for (let i = 0; i < texts.length; i++) {
		let j = i - 1;
		while (j >= 0 && !texts[i]!.startsWith(texts[j]!)) j = parent[j]!;
		parent.push(j);
		counts.push(counts[i]! + groups[i]!.length);
	}
	return (prompt: string) => {
		let lo = 0, hi = texts.length;
		while (lo < hi) {
			const mid = (lo + hi) >>> 1;
			if (texts[mid]! < prompt) lo = mid + 1;
			else hi = mid;
		}
		// Represent all extensions as one range, not an array per occurrence of "y".
		let end = lo;
		hi = texts.length;
		while (end < hi) {
			const mid = (end + hi) >>> 1;
			if (texts[mid]!.startsWith(prompt)) end = mid + 1;
			else hi = mid;
		}
		const shorter: number[][] = [];
		let size = counts[end]! - counts[lo]!;
		// Any strict prefix must be the immediate predecessor or one of its ancestors.
		for (let i = lo - 1; i >= 0; i = parent[i]!) {
			if (prompt.startsWith(texts[i]!)) {
				shorter.push(groups[i]!);
				size += groups[i]!.length;
			}
		}
		return {
			size,
			*groups() {
				for (let i = lo; i < end; i++) yield groups[i]!;
				yield* shorter;
			},
		};
	};
}

/**
 * The replayed turns the transcript does not hold yet: those after the replayed copy of a stored prompt. The newest
 * stored prompt is looked for first, then older ones (the newest never reached the CLI, its send failed); each matches
 * only where the prompt before it lines up too, so a repeated "continue" cannot match the wrong turn. When none matches, the turns
 * after the first `unmatched` are new: 0 for a conversation the transcript never held (started in the terminal), the
 * number of stored prompts for one the chat began (the CLI wrote its prompts differently), so the chat's own turns are
 * never added a second time.
 */
export function newTurns(turns: ReplayedTurn[], storedPrompts: string[], unmatched = 0): ReplayedTurn[] {
	const prompts = storedPrompts.map(p => p.trim()).filter(Boolean);
	if (!prompts.length || !turns.length) return turns.slice(Math.min(unmatched, turns.length));
	const replay = turns.map(t => t.text.trim());
	const matches = (i: number, s: number) => samePrompt(replay[i]!, prompts[s]!) &&
		(s === 0 || (i > 0 && samePrompt(replay[i - 1]!, prompts[s - 1]!)));
	// Usually the newest prompt is present. Don't build an index for that case.
	const last = prompts.length - 1;
	for (let i = replay.length - 1; i >= 0; i--) if (matches(i, last)) return turns.slice(i + 1);
	if (last > 1) {
		// If the CLI rewrote all the prompts (e.g. prepended a label), there cannot
		// be a prefix match when the two sets have no first character in common.
		const initials = new Set(replay.map(text => text.charCodeAt(0)));
		if (!prompts.some(text => initials.has(text.charCodeAt(0)))) return turns.slice(Math.min(unmatched, turns.length));
		const candidates = promptIndex(replay);
		const checked = new Map<string, Set<string>>();
		// Adjacent queries share a prompt. Probe the rarer half of each pair, so even
		// thousands of repetitions of "continue" only need the distinct prior question.
		let prev = candidates(prompts[last - 1]!);
		for (let s = last - 1; s > 0; s--) {
			const text = prompts[s]!, before = prompts[s - 1]!;
			const recent = prev;
			prev = candidates(before);
			if (!recent.size || !prev.size) continue;
			// A pair that failed once cannot succeed elsewhere in the stored history.
			const seen = checked.get(text);
			if (seen?.has(before)) continue;
			if (seen) seen.add(before); else checked.set(text, new Set([before]));
			const shift = prev.size < recent.size ? 1 : 0;
			let best = -1;
			for (const group of (shift ? prev : recent).groups()) {
				for (const pos of group) {
					const i = pos + shift;
					if (i <= best) break;
					if (i < replay.length && matches(i, s)) { best = i; break; }
				}
			}
			if (best >= 0) return turns.slice(best + 1);
		}
	}
	// Only the first stored prompt may match without a predecessor.
	if (last > 0) for (let i = replay.length - 1; i >= 0; i--) if (matches(i, 0)) return turns.slice(i + 1);
	return turns.slice(Math.min(unmatched, turns.length));
}
