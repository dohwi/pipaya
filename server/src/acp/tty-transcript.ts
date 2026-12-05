import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative } from "node:path";
import { claudeInterruptMarker } from "./transcript.ts";
import type { Wire } from "./rpc.ts";

const MAX_READ = 256 * 1024;

/** Claude's hook path also handles long cwd names (where the CLI adds a hash) and relocated sessions. */
export function claudeTranscript(config: string, cwd: string, conversation: string, reported?: string): string | undefined {
	const file = `${conversation}.jsonl`;
	const projects = join(config, "projects");
	const directory = realpath(cwd) ?? cwd;
	const path = reported ?? join(projects, directory.replace(/[^A-Za-z0-9]/g, "-"), file);
	if (!isAbsolute(path) || basename(path) !== file) return;
	if (!inside(projects, path)) return;
	const actual = realpath(path);
	if (actual && !inside(realpath(projects) ?? projects, actual)) return;
	return actual ?? path;
}

function realpath(path: string): string | undefined {
	try { return realpathSync(path); } catch { return undefined; }
}
function inside(root: string, path: string): boolean {
	const rel = relative(root, path);
	return !!rel && !isAbsolute(rel) && !rel.split(/[\\/]/).includes("..");
}

export function transcriptSize(path: string | undefined): number {
	if (!path) return 0;
	try {
		const stat = statSync(path);
		return stat.isFile() ? stat.size : 0;
	} catch { return 0; }
}

/** A Codex lifecycle hook supplies the exact rollout; don't look up a "latest" conversation. */
export function codexTranscript(config: string, conversation: string, path: string): string | undefined {
	if (!/^[0-9a-f-]{36}$/i.test(conversation) || !isAbsolute(path) || !basename(path).startsWith("rollout-")) return;
	const file = basename(path);
	if (!file.endsWith(".jsonl") || (!file.endsWith(`-${conversation}.jsonl`) && !file.includes(`-${conversation}_`))) return;
	const root = join(config, "sessions");
	if (!inside(root, path)) return;
	const actual = realpath(path);
	if (actual && !inside(realpath(root) ?? root, actual)) return;
	// The writer may not have materialized the file or its dated parent directories yet.
	return path;
}

type Outcome = "ok" | "error" | "aborted";
type Effect = Outcome | "active";
type Source = { agent: "claude"; conversation: string } | { agent: "codex"; turn: string };

/** Scan in order, not from the tail: the first part of a burst may contain the only cancellation record.
 * Limit both the read allocation and work per poll. A long record is ignored, not mistaken for a turn end. */
export function readTtyTranscript(path: string, offset: number, source: Source, dropping = false, effect?: Effect): { offset: number; dropping: boolean; effect?: Effect; outcome?: Outcome } {
	let fd: number | undefined;
	try {
		fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
		const file = fstatSync(fd);
		if (!file.isFile() || file.size < offset) return { offset, dropping };
		const buf = Buffer.alloc(Math.min(MAX_READ, file.size - offset));
		for (let reads = 0; reads < 8 && offset < file.size; reads++) {
			const n = readSync(fd, buf, 0, Math.min(buf.length, file.size - offset), offset);
			if (!n) break;
			const end = buf.lastIndexOf(10, n - 1);
			if (end < 0) {
				if (!dropping && n < MAX_READ) break; // wait for a partially written record
				offset += n; dropping = true; effect = "active"; continue;
			}
			for (const line of buf.toString("utf8", 0, end).split("\n")) {
				if (dropping) { dropping = false; continue; }
				try {
					const next = turnEffect(JSON.parse(line) as Wire, source);
					if (next && !(source.agent === "codex" && effect === "aborted")) effect = next;
				} catch { /* malformed record */ }
			}
			offset += end + 1;
		}
		return { offset, dropping, effect, outcome: effect !== "active" && (source.agent === "codex" || offset === file.size) ? effect : undefined };
	} catch { return { offset, dropping }; }
	finally { if (fd !== undefined) closeSync(fd); }
}

function turnEffect(row: Wire, source: Source): Effect | undefined {
	if (source.agent === "codex") {
		const e = row.payload;
		if (row.type !== "event_msg" || e?.turn_id !== source.turn || (e.root_turn_id && e.root_turn_id !== source.turn)) return;
		if (e.type === "turn_aborted") return "aborted";
		if (e.type === "task_complete" || e.type === "turn_complete") return e.error ? "error" : "ok";
		return;
	}
	if (row.sessionId !== source.conversation || row.isSidechain === true || row.isMeta === true) return;
	if (row.type === "assistant") {
		if (row.isApiErrorMessage === true) return "error";
		const content = row.message?.content;
		return row.message?.stop_reason === "end_turn" && (!Array.isArray(content) || !content.some((c) => c?.type === "tool_use")) ? "ok" : "active";
	}
	if (row.type !== "user") return;
	const content = row.message?.content;
	const text = typeof content === "string" ? content : content?.[0]?.type === "text" ? content[0].text : undefined;
	return claudeInterruptMarker(text) ? "aborted" : "active";
}
