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

/** Read only new complete records. No transcript text goes into logs, hooks or terminal metadata. */
export function readClaudeInterrupt(path: string, offset: number, conversation: string): { offset: number; interrupted: boolean } {
	let fd: number | undefined;
	try {
		fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
		const file = fstatSync(fd);
		if (!file.isFile()) return { offset, interrupted: false };
		if (file.size < offset) offset = file.size;
		if (file.size === offset) return { offset, interrupted: false };
		const start = Math.max(offset, file.size - MAX_READ);
		const buf = Buffer.alloc(file.size - start);
		const n = readSync(fd, buf, 0, buf.length, start);
		const end = buf.lastIndexOf(10, n - 1);
		if (end < 0 || n === 0) return { offset, interrupted: false };
		let interrupted = false;
		for (const line of buf.toString("utf8", 0, end).split("\n")) {
			if (!line.includes("[Request interrupted by user")) continue;
			try {
				const row = JSON.parse(line) as Wire;
				const content = row.message?.content;
				const text = typeof content === "string" ? content : content?.[0]?.type === "text" ? content[0].text : undefined;
				if (row.type === "user" && row.sessionId === conversation && row.isSidechain !== true && row.isMeta !== true && claudeInterruptMarker(text)) interrupted = true;
			} catch { /* not a complete transcript record */ }
		}
		return { offset: start + end + 1, interrupted };
	} catch { return { offset, interrupted: false }; }
	finally { if (fd !== undefined) closeSync(fd); }
}
