import { HttpError } from "./errors.ts";
import { buildChildEnv } from "./child-env.ts";

export type HunkAction = "stage" | "unstage" | "revert";

export const MAX_HUNK_PATCH_BYTES = 256 * 1024;
const MAX_STDIO_BYTES = 4096;
const GIT_APPLY_TIMEOUT_MS = 10_000;
const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * Quote a path in Git's C-style format whenever it contains characters that could break
 * unified diff headers (quotes, backslashes, control chars, tabs, or non-ASCII bytes).
 */
export function quoteGitPath(path: string): string {
	let needsQuote = false;
	for (let i = 0; i < path.length; i++) {
		const code = path.charCodeAt(i);
		if (code < 0x20 || code === 0x7f || code >= 0x80 || path[i] === '"' || path[i] === "\\") {
			needsQuote = true;
			break;
		}
	}
	if (!needsQuote) return path;

	const bytes = Buffer.from(path, "utf-8");
	let out = '"';
	for (const b of bytes) {
		if (b === 0x22) out += '\\"';
		else if (b === 0x5c) out += "\\\\";
		else if (b === 0x09) out += "\\t";
		else if (b === 0x0a) out += "\\n";
		else if (b === 0x0d) out += "\\r";
		else if (b < 0x20 || b === 0x7f || b >= 0x80) out += `\\${b.toString(8).padStart(3, "0")}`;
		else out += String.fromCharCode(b);
	}
	out += '"';
	return out;
}

/**
 * Validate a client-supplied single-hunk unified diff and rebuild its file headers from the
 * server-verified repository-relative path so `git apply` can never touch any other file.
 */
export function buildCanonicalHunkPatch(
	repoRel: string,
	rawPatch: string,
): { ok: true; patch: string } | { ok: false; error: string } {
	if (!repoRel || repoRel.includes("\0") || repoRel.includes("\n") || repoRel.includes("\r")) {
		return { ok: false, error: "invalid target path" };
	}
	if (!rawPatch || rawPatch.includes("\0")) {
		return { ok: false, error: "invalid patch content" };
	}
	if (Buffer.byteLength(rawPatch, "utf-8") > MAX_HUNK_PATCH_BYTES) {
		return { ok: false, error: "patch exceeds size limit" };
	}

	const lines = rawPatch.split("\n");
	if (lines.length > 0 && lines[lines.length - 1] === "") {
		lines.pop();
	}

	let hunkStart = -1;
	let headerMatch: RegExpExecArray | null = null;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
		if (
			clean.startsWith("Binary files ") ||
			clean === "GIT binary patch" ||
			clean.startsWith("rename from ") ||
			clean.startsWith("rename to ") ||
			clean.startsWith("copy from ") ||
			clean.startsWith("copy to ") ||
			clean.startsWith("new file mode ") ||
			clean.startsWith("deleted file mode ") ||
			clean === "--- /dev/null" ||
			clean === "+++ /dev/null"
		) {
			return { ok: false, error: "binary or structural file patches are not supported" };
		}
		const hm = HUNK_HEADER_RE.exec(clean);
		if (hm) {
			hunkStart = i;
			headerMatch = hm;
			break;
		}
		if (
			clean.startsWith("diff --git ") ||
			clean.startsWith("index ") ||
			clean.startsWith("old mode ") ||
			clean.startsWith("new mode ") ||
			clean.startsWith("--- ") ||
			clean.startsWith("+++ ")
		) {
			continue;
		}
		return { ok: false, error: "unexpected header line in patch" };
	}

	if (hunkStart < 0 || !headerMatch) {
		return { ok: false, error: "patch is missing a hunk header" };
	}

	const expectedOld = headerMatch[2] !== undefined ? Number(headerMatch[2]) : 1;
	const expectedNew = headerMatch[4] !== undefined ? Number(headerMatch[4]) : 1;
	const hunkHeader = lines[hunkStart]!;
	const bodyLines = lines.slice(hunkStart + 1);
	let hasChange = false;
	let actualOld = 0;
	let actualNew = 0;

	for (const line of bodyLines) {
		const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
		if (clean === "\\ No newline at end of file") {
			continue;
		}
		if (line.startsWith("+")) {
			hasChange = true;
			actualNew++;
			continue;
		}
		if (line.startsWith("-")) {
			hasChange = true;
			actualOld++;
			continue;
		}
		if (line.startsWith(" ")) {
			actualOld++;
			actualNew++;
			continue;
		}
		return { ok: false, error: "patch must contain exactly one valid hunk" };
	}

	if (!hasChange) {
		return { ok: false, error: "hunk contains no additions or deletions" };
	}
	if (actualOld !== expectedOld || actualNew !== expectedNew) {
		return { ok: false, error: "hunk line counts do not match header" };
	}

	const aPath = quoteGitPath(`a/${repoRel}`);
	const bPath = quoteGitPath(`b/${repoRel}`);
	const canonical = [
		`diff --git ${aPath} ${bPath}`,
		`--- ${aPath}`,
		`+++ ${bPath}`,
		hunkHeader,
		...bodyLines,
		"",
	].join("\n");

	return { ok: true, patch: canonical };
}

async function readBoundedText(stream: ReadableStream<Uint8Array>, maxBytes = MAX_STDIO_BYTES): Promise<string> {
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (total < maxBytes) {
				const take = Math.min(value.byteLength, maxBytes - total);
				chunks.push(take === value.byteLength ? value : value.subarray(0, take));
				total += take;
			}
		}
	} finally {
		reader.releaseLock();
	}
	const merged = new Uint8Array(total);
	let off = 0;
	for (const c of chunks) {
		merged.set(c, off);
		off += c.byteLength;
	}
	return new TextDecoder().decode(merged);
}

async function runGitWithStdin(
	cwd: string,
	args: string[],
	stdinText?: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
	let proc: ReturnType<typeof Bun.spawn>;
	try {
		proc = Bun.spawn(["git", "-c", "core.fsmonitor=", "-c", "core.hooksPath=/dev/null", ...args], {
			windowsHide: true,
			cwd,
			stdin: stdinText !== undefined ? new Blob([stdinText]) : "ignore",
			stdout: "pipe",
			stderr: "pipe",
			env: { ...buildChildEnv(), GIT_TERMINAL_PROMPT: "0", GIT_LITERAL_PATHSPECS: "1", LC_ALL: "C" },
		});
	} catch {
		throw new HttpError(500, "git_unavailable", "git command is not available");
	}
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		try {
			proc.kill();
		} catch {
			// already exited
		}
	}, GIT_APPLY_TIMEOUT_MS);

	const [stdout, stderr, code] = await Promise.all([
		readBoundedText(proc.stdout as ReadableStream<Uint8Array>),
		readBoundedText(proc.stderr as ReadableStream<Uint8Array>),
		proc.exited,
	]);
	clearTimeout(timer);
	return { code: timedOut ? 124 : code, stdout, stderr };
}

function classifyGitApplyError(stderr: string): { status: 409 | 422; code: string; message: string } {
	const lower = stderr.toLowerCase();
	if (
		lower.includes("patch does not apply") ||
		lower.includes("patch failed") ||
		lower.includes("does not match index") ||
		lower.includes("already exists in working directory") ||
		lower.includes("index.lock")
	) {
		return {
			status: 409,
			code: "hunk_conflict",
			message: "hunk no longer matches the current file state",
		};
	}
	return {
		status: 422,
		code: "hunk_apply_failed",
		message: "failed to apply hunk patch",
	};
}

/**
 * Apply a single unified diff hunk to a tracked file in `repoRoot`:
 * - `stage`:   `git apply --cached --unidiff-zero --whitespace=nowarn -`
 * - `unstage`: `git apply --cached -R --unidiff-zero --whitespace=nowarn -`
 * - `revert`:  `git apply -R --unidiff-zero --whitespace=nowarn -`
 */
export async function applyGitHunk(
	repoRoot: string,
	repoRel: string,
	action: HunkAction,
	rawPatch: string,
): Promise<void> {
	const built = buildCanonicalHunkPatch(repoRel, rawPatch);
	if (!built.ok) {
		throw new HttpError(400, "invalid_patch", built.error);
	}

	// Verify the target is tracked in the git index (rejects both untracked and .gitignored files).
	const trackedRes = await runGitWithStdin(repoRoot, ["ls-files", "--error-unmatch", "--", repoRel]);
	if (trackedRes.code !== 0) {
		throw new HttpError(422, "untracked_file", "untracked or ignored files do not support hunk actions");
	}

	// Reject structural file changes (additions, deletions, renames, copies, conflicts) that cannot be safely applied as single-file content hunks.
	const statusRes = await runGitWithStdin(repoRoot, ["status", "--porcelain=v1", "-z", "--", repoRel]);
	if (statusRes.code === 0 && statusRes.stdout) {
		const entry = statusRes.stdout.split("\0")[0] ?? "";
		if (entry.length >= 2) {
			const x = entry[0]!;
			const y = entry[1]!;
			if (x === "?" && y === "?") {
				throw new HttpError(422, "untracked_file", "untracked or ignored files do not support hunk actions");
			}
			const isStructural =
				action === "unstage"
					? x === "A" || x === "D" || x === "R" || x === "C" || x === "U"
					: y === "D" || y === "U" || x === "D" || x === "U";
			if (isStructural) {
				throw new HttpError(422, "structural_change", "file additions, deletions, renames, and conflicts do not support hunk actions");
			}
		}
	}

	const args =
		action === "stage"
			? ["apply", "--cached", "--unidiff-zero", "--whitespace=nowarn", "-"]
			: action === "unstage"
				? ["apply", "--cached", "-R", "--unidiff-zero", "--whitespace=nowarn", "-"]
				: ["apply", "-R", "--unidiff-zero", "--whitespace=nowarn", "-"];

	const res = await runGitWithStdin(repoRoot, args, built.patch);
	if (res.code !== 0) {
		const err = classifyGitApplyError(res.stderr);
		throw new HttpError(err.status, err.code, err.message);
	}
}
