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
	constructor(private db: Database) {}

	set(sessionId: string, note: string): void {
		this.db.query("INSERT INTO settings (key, data) VALUES ($key, $data) ON CONFLICT(key) DO UPDATE SET data = $data")
			.run({ key: KEY(sessionId), data: JSON.stringify(note) });
	}

	peek(sessionId: string): string | undefined {
		const row = this.db.query("SELECT data FROM settings WHERE key = $key").get({ key: KEY(sessionId) }) as { data: string } | null;
		if (!row) return undefined;
		try {
			const v = JSON.parse(row.data);
			return typeof v === "string" ? v : undefined;
		} catch {
			return undefined;
		}
	}

	/** The pending note, removed so it is delivered only once. */
	take(sessionId: string): string | undefined {
		const note = this.peek(sessionId);
		if (note !== undefined) this.clear(sessionId);
		return note;
	}

	clear(sessionId: string): void {
		this.db.query("DELETE FROM settings WHERE key = $key").run({ key: KEY(sessionId) });
	}
}

type Block = { type?: string; text?: string; name?: string; thinking?: string };

/** One message as plain lines: text only, a tool call as `tool: name`, hidden `<pipaya-…>` blocks and thinking left out. */
function messageLines(m: StoredMessage["message"]): string | null {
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
			parts.push(`tool: ${b.name}`);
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
export function handoffTranscript(messages: StoredMessage[], max = HANDOFF_MAX_CHARS): string {
	const out: string[] = [];
	let used = 0;
	for (let i = messages.length - 1; i >= 0; i--) {
		const line = messageLines(messages[i]!.message);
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

/** The note the new session's first message carries. */
export function handoffNote(source: { title: string; id: string }, body: string, summarized: boolean): string {
	return [
		`[pipaya] This session continues the work of another session: handed off from "${source.title}" (${source.id}).`,
		summarized ? "A summary of that conversation:" : "The end of that conversation (older messages left out):",
		body.slice(0, HANDOFF_MAX_CHARS),
	].join("\n\n");
}

/** A summary by the system model when one is set (null when it is off or fails), for `handoffNote`. */
export async function summarizeForHandoff(
	complete: ((system: string, user: string, maxTokens: number) => Promise<string | null>) | undefined,
	transcript: string,
): Promise<string | null> {
	if (!complete || !transcript.trim()) return null;
	const reply = await complete(HANDOFF_SUMMARY_PROMPT, transcript, SUMMARY_MAX_TOKENS);
	return reply?.trim() ? reply.trim() : null;
}
