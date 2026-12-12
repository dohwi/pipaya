import type { Database } from "bun:sqlite";
import type { StoredMessage } from "./store.ts";

/**
 * "Continue in another agent": a session is bound to one agent family (see agent-family.ts), so moving to another one
 * starts a new session seeded with a short account of the old conversation. The account waits here (in the settings
 * table, so it survives a restart) until the new session's first message carries it to the agent, once.
 */

/** Longest transcript or summary handed over (characters). */
export const HANDOFF_MAX_CHARS = 24_000;
const SUMMARY_MAX_TOKENS = 2_000;
const KEY = (id: string) => `handoff_note:${id}`;

export const HANDOFF_SUMMARY_PROMPT = [
	"You summarize a conversation between a user and a coding agent for another agent that takes over the work.",
	"Write concise markdown with these sections: Goal, Decisions, Files touched, Current state, Open tasks.",
	"Keep exact paths, commands, identifiers and error messages. Leave out pleasantries and anything already undone.",
].join("\n");

export class HandoffNotes {
	/** Which sessions hold a note (null = none), so the check after every reply reads no row. */
	private known = new Map<string, string | null>();
	constructor(private db: Database) {}

	set(sessionId: string, note: string): void {
		this.known.set(sessionId, note);
		this.db.query("INSERT INTO settings (key, data) VALUES ($key, $data) ON CONFLICT(key) DO UPDATE SET data = $data")
			.run({ key: KEY(sessionId), data: JSON.stringify(note) });
	}

	peek(sessionId: string): string | undefined {
		const hit = this.known.get(sessionId);
		if (hit !== undefined) return hit ?? undefined;
		const note = this.read(sessionId);
		this.known.set(sessionId, note ?? null);
		return note;
	}

	private read(sessionId: string): string | undefined {
		const row = this.db.query("SELECT data FROM settings WHERE key = $key").get({ key: KEY(sessionId) }) as { data: string } | null;
		if (!row) return undefined;
		try {
			const v = JSON.parse(row.data);
			return typeof v === "string" ? v : undefined;
		} catch {
			return undefined;
		}
	}

	/** The session is deleted: its note goes, and so does what is known about it. */
	forget(sessionId: string): void {
		this.clear(sessionId);
		this.known.delete(sessionId);
	}

	/** Delivered: the agent answered the prompt that carried it. Until then every new prompt carries it again. */
	clear(sessionId: string): void {
		if (this.known.get(sessionId) === null) return;
		this.known.set(sessionId, null);
		this.db.query("DELETE FROM settings WHERE key = $key").run({ key: KEY(sessionId) });
	}
}

type Block = { type?: string; text?: string; name?: string; thinking?: string; arguments?: unknown };

/** What a tool call was asked to do, in one short line: its command, path or query, else its arguments as JSON. */
function callGist(args: unknown, max = 160): string {
	if (!args || typeof args !== "object") return "";
	const a = args as Record<string, unknown>;
	const key = ["command", "path", "file_path", "pattern", "query", "url", "task"].find((k) => typeof a[k] === "string" && (a[k] as string).trim());
	let s = key ? String(a[key]) : "";
	if (!s) try { s = JSON.stringify(a); } catch { s = ""; }
	s = s.replace(/\s+/g, " ").trim();
	return s === "{}" ? "" : s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/**
 * One message as plain lines: text only, a tool call as `tool: name` (with `calls`, also what it was asked to do),
 * hidden `<pipaya-…>` blocks and thinking left out.
 */
export function messageLines(m: StoredMessage["message"], calls = false): string | null {
	const role = (m as { role?: string }).role;
	const content = (m as { content?: unknown }).content;
	const blocks: Block[] = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? (content as Block[]) : [];
	if (role === "toolResult") return null;
	const parts: string[] = [];
	for (const b of blocks) {
		if (b?.type === "text" && typeof b.text === "string") {
			const text = b.text.trim();
			if (text && !text.startsWith("<pipaya-")) parts.push(text);
		} else if (b?.type === "toolCall" && typeof b.name === "string") {
			const gist = calls ? callGist(b.arguments) : "";
			parts.push(gist ? `tool: ${b.name} — ${gist}` : `tool: ${b.name}`);
		}
	}
	if (!parts.length) return null;
	const who = role === "user" ? "User" : role === "assistant" ? "Agent" : role ?? "message";
	return `${who}: ${parts.join("\n")}`;
}

/**
 * The newest messages as a plain transcript, at most `max` characters: whole messages from the end backwards, the
 * oldest kept one cut at its start when it alone would not fit. Deterministic, so it needs no model.
 */
export function handoffTranscript(messages: StoredMessage[], max = HANDOFF_MAX_CHARS, calls = false): string {
	const out: string[] = [];
	let used = 0;
	for (let i = messages.length - 1; i >= 0; i--) {
		const line = messageLines(messages[i]!.message, calls);
		if (!line) continue;
		const cost = line.length + 2;
		if (used + cost > max) {
			const room = max - used - 2;
			if (room > 200) out.push(`…${line.slice(line.length - room + 1)}`);
			break;
		}
		out.push(line);
		used += cost;
	}
	return out.reverse().join("\n\n");
}

/**
 * The newest messages of a conversation, read backwards a page at a time until they hold `budget` characters of
 * transcript (or `maxPages` pages), oldest first. A long conversation is never loaded whole.
 */
export function recentMessages(
	page: (before: number) => StoredMessage[],
	budget: number,
	pageSize = 50,
	maxPages = 40,
): StoredMessage[] {
	const out: StoredMessage[] = [];
	let before = Number.MAX_SAFE_INTEGER;
	let chars = 0;
	for (let n = 0; n < maxPages && chars < budget; n++) {
		const rows = page(before);
		if (!rows.length) break;
		out.unshift(...rows);
		for (const r of rows) chars += (messageLines(r.message)?.length ?? 0) + 2;
		if (rows.length < pageSize) break;
		before = rows[0]!.seq;
	}
	return out;
}

/**
 * Earlier context (a compaction summary) and the newest messages within `max` characters. The newest exchange comes
 * first: the summary gets what the transcript leaves, at least a quarter when it has that much.
 */
export function handoffContext(summary: string | null, messages: StoredMessage[], max = HANDOFF_MAX_CHARS): string {
	const head = "Summary of the earlier conversation:\n";
	const reserve = summary ? Math.min(summary.length + head.length + 2, Math.floor(max / 4)) : 0;
	const recent = handoffTranscript(messages, max - reserve);
	const room = max - recent.length - head.length - 2;
	if (!summary || room < 200) return recent;
	const earlier = summary.length > room ? `${summary.slice(0, room - 1)}…` : summary;
	return recent ? `${head}${earlier}\n\n${recent}` : `${head}${earlier}`;
}

/** The note the new session's first message carries. */
export function handoffNote(source: { title: string; id: string }, body: string, summarized: boolean): string {
	return [
		`[pipaya] This session continues the work of another session: handed off from "${source.title}" (${source.id}).`,
		summarized ? "A summary of that conversation:" : "The end of that conversation (older messages left out):",
		body.slice(0, HANDOFF_MAX_CHARS),
	].join("\n\n");
}

/** A summary by the system model when one is set (null when it is off or fails), for `handoffNote`. */
/** How long the summary may take before the transcript goes over instead. */
export const SUMMARY_DEADLINE_MS = 60_000;

/** A summary by the system model when one is set; null when it is off, fails or misses the deadline. */
export async function summarizeForHandoff(
	complete: ((system: string, user: string, maxTokens: number, signal: AbortSignal) => Promise<string | null>) | undefined,
	transcript: string,
	deadlineMs = SUMMARY_DEADLINE_MS,
): Promise<string | null> {
	if (!complete || !transcript.trim()) return null;
	const ctl = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<null>((r) => {
		timer = setTimeout(() => {
			ctl.abort();
			r(null);
		}, deadlineMs);
	});
	try {
		const reply = await Promise.race([complete(HANDOFF_SUMMARY_PROMPT, transcript, SUMMARY_MAX_TOKENS, ctl.signal).catch(() => null), late]);
		return reply?.trim() ? reply.trim() : null;
	} finally {
		clearTimeout(timer);
	}
}
