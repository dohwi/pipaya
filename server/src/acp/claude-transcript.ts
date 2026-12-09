/** Where Claude Code saved a conversation (used once, to carry over sessions of the retired terminal mode). */
import { realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative } from "node:path";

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
