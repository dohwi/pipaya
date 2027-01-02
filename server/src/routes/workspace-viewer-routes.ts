import { registerWorkspaceEntry } from "./workspace-entry.ts";
import { decodeUtf16Preview } from "../shared/preview-text.ts";
import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { closeSync, constants as fsConstants, existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, writeSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { FastifyInstance } from "fastify";
import Type from "typebox";
import { badRequest, conflict, notFound } from "../errors.ts";
import { applyGitHunk, type HunkAction } from "../git-hunk.ts";
import type { SessionStore } from "../store.ts";
import { buildChildEnv } from "../child-env.ts";
import { withPathLock } from "../tools.ts";
import { workDirOf } from "../work-tree.ts";

export interface DiffLine {
	type: "context" | "add" | "del" | "meta";
	oldLine: number | null;
	newLine: number | null;
	text: string;
}

export interface DiffHunk {
	header: string;
	oldStart: number;
	newStart: number;
	lines: DiffLine[];
	/** Exact raw unified hunk (`@@ ... @@\n...`) preserving CRLF and `\ No newline at end of file` for `git apply`. */
	patch?: string;
}

export interface WorkspaceEntry {
	name: string;
	path: string;
	dir: boolean;
}

export interface WorkspaceChange {
	path: string;
	oldPath?: string;
	status: "M" | "A" | "D" | "R" | "?" | "U";
	additions: number;
	deletions: number;
}

const SKIP_DIRS = new Set([
	".git",
	"node_modules",
	".next",
	".svelte-kit",
	".cache",
	"__pycache__",
	".venv",
	"target",
]);

const MAX_DIR_ENTRIES = 500;
const MAX_SEARCH_RESULTS = 200;
const MAX_SEARCH_SCAN = 15_000;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_DIFF_BYTES = 200 * 1024;
const GIT_TIMEOUT_MS = 10_000;

function realpathSafe(p: string): string | null {
	try {
		return realpathSync(p);
	} catch {
		return null;
	}
}

/** Resolve the deepest existing ancestor of `p` via `realpathSync` and re-append any non-existent tail segments. */
function realWithTail(p: string): string {
	const direct = realpathSafe(p);
	if (direct) return direct;
	const tail: string[] = [];
	let cur = resolve(p);
	while (true) {
		const parent = dirname(cur);
		if (parent === cur) return resolve(p);
		tail.push(basename(cur));
		cur = parent;
		const real = realpathSafe(cur);
		if (real) return join(real, ...tail.reverse());
	}
}

/** What a save compares, to not overwrite a file that changed since it was read. */
const versionOf = (buf: Uint8Array): string => createHash("sha256").update(buf).digest("hex");

/** Write UTF-8 text without following a final symlink component (mitigates TOCTOU symlink swaps). */
function writeFileNoFollow(absPath: string, content: string): void {
	const flags =
		fsConstants.O_WRONLY |
		fsConstants.O_CREAT |
		fsConstants.O_TRUNC |
		(typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0);
	const fd = openSync(absPath, flags, 0o666);
	try {
		const buf = Buffer.from(content, "utf-8");
		let written = 0;
		while (written < buf.length) {
			written += writeSync(fd, buf, written, buf.length - written);
		}
	} finally {
		closeSync(fd);
	}
}

/** True when any path segment is `.git` (case-insensitive, stripping Windows trailing dots/spaces and ADS suffixes). */
export function hasGitSegment(relPath: string): boolean {
	return relPath
		.replace(/\\/g, "/")
		.split("/")
		.some((seg) => seg.split(":")[0]!.replace(/[. ]+$/, "").toLowerCase() === ".git");
}

function lstatSafe(p: string) {
	try {
		return lstatSync(p);
	} catch {
		return null;
	}
}

/** Ensure a relative path stays strictly inside `root` (blocks `..`, null bytes, absolute paths, symlink escapes, and symlinked ancestors). */
export function safeInsideRoot(root: string, relPath: string): string | null {
	if (relPath.includes("\0") || isAbsolute(relPath)) return null;
	const realRoot = realpathSafe(root);
	if (!realRoot) return null;
	const normalized = relPath.replace(/^\/+|\/+$/g, "");
	if (!normalized) return realRoot;
	const candidate = resolve(realRoot, normalized);
	const rel = relative(realRoot, candidate);
	if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;

	// Check existing target (including dangling symlinks where existsSync is false).
	const st = lstatSafe(candidate);
	if (st) {
		const realTarget = realpathSafe(candidate);
		if (!realTarget) return null; // dangling symlink
		const realRel = relative(realRoot, realTarget);
		if (realRel.startsWith("..") || isAbsolute(realRel)) return null;
		return candidate;
	}

	// Target does not exist yet: verify its nearest existing ancestor resolves inside realRoot.
	let cur = dirname(candidate);
	while (cur && cur !== realRoot) {
		const anc = lstatSafe(cur);
		if (anc) {
			const realAnc = realpathSafe(cur);
			if (!realAnc) return null;
			const ancRel = relative(realRoot, realAnc);
			if (ancRel.startsWith("..") || isAbsolute(ancRel)) return null;
			break;
		}
		const parent = dirname(cur);
		if (parent === cur) return null;
		cur = parent;
	}
	return candidate;
}

function readHeadBytes(absPath: string, maxBytes: number): { buf: Buffer; truncated: boolean; size: number } {
	const st = lstatSync(absPath);
	const truncated = st.size > maxBytes;
	const toRead = Math.min(st.size, maxBytes);
	const buf = Buffer.alloc(toRead);
	if (toRead === 0) return { buf, truncated: false, size: 0 };
	const fd = openSync(absPath, "r");
	try {
		const n = readSync(fd, buf, 0, toRead, 0);
		return { buf: buf.subarray(0, n), truncated, size: st.size };
	} finally {
		closeSync(fd);
	}
}

async function runGit(cwd: string, args: string[], maxBytes = MAX_DIFF_BYTES): Promise<{ code: number; stdout: string; truncated: boolean }> {
	let proc: ReturnType<typeof Bun.spawn>;
	try {
		proc = Bun.spawn(["git", "-c", "core.fsmonitor=", "-c", "core.hooksPath=/dev/null", ...args], {
			windowsHide: true,
			cwd,
			env: { ...buildChildEnv(), GIT_TERMINAL_PROMPT: "0", GIT_LITERAL_PATHSPECS: "1", LC_ALL: "C" },
			stdout: "pipe",
			stderr: "ignore",
		});
	} catch {
		return { code: -1, stdout: "", truncated: false };
	}
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		try { proc.kill(); } catch { /* exited */ }
	}, GIT_TIMEOUT_MS);
	timer.unref?.();

	const stream = proc.stdout as ReadableStream<Uint8Array> | null;
	const chunks: Uint8Array[] = [];
	let total = 0;
	let truncated = false;
	if (stream) {
		const reader = stream.getReader();
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				if (!value) continue;
				if (total + value.byteLength <= maxBytes) {
					chunks.push(value);
					total += value.byteLength;
				} else {
					const rem = Math.max(0, maxBytes - total);
					if (rem > 0) {
						chunks.push(value.subarray(0, rem));
						total += rem;
					}
					truncated = true;
				}
			}
		} catch { /* closed */ } finally {
			reader.releaseLock();
		}
	}
	const code = await proc.exited;
	clearTimeout(timer);
	const merged = new Uint8Array(total);
	let offset = 0;
	for (const c of chunks) {
		merged.set(c, offset);
		offset += c.byteLength;
	}
	return { code: timedOut ? 124 : code, stdout: new TextDecoder().decode(merged), truncated };
}

export function parseUnifiedDiff(raw: string): { hunks: DiffHunk[]; additions: number; deletions: number; binary: boolean; structural: boolean } {
	if (!raw) return { hunks: [], additions: 0, deletions: 0, binary: false, structural: false };
	const rawLines = raw.split("\n");
	if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
		rawLines.pop();
	}
	const hunks: DiffHunk[] = [];
	let current: DiffHunk | null = null;
	let currentRaw: string[] = [];
	let oldLine = 0;
	let newLine = 0;
	let additions = 0;
	let deletions = 0;
	let binary = false;
	let structural = false;

	const finalizeCurrent = () => {
		if (current && currentRaw.length > 0 && !structural) {
			current.patch = `${currentRaw.join("\n")}\n`;
		}
		current = null;
		currentRaw = [];
	};

	for (const rawLine of rawLines) {
		const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
		if (line.startsWith("diff --git ")) {
			finalizeCurrent();
			continue;
		}
		if (line.startsWith("Binary files ") || line === "GIT binary patch") {
			binary = true;
			continue;
		}
		if (
			!current &&
			(line.startsWith("new file mode ") ||
				line.startsWith("deleted file mode ") ||
				line.startsWith("rename from ") ||
				line.startsWith("rename to ") ||
				line.startsWith("copy from ") ||
				line.startsWith("copy to ") ||
				line === "--- /dev/null" ||
				line === "+++ /dev/null")
		) {
			structural = true;
			continue;
		}
		const hm = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line);
		if (hm) {
			finalizeCurrent();
			oldLine = Number(hm[1]);
			newLine = Number(hm[2]);
			current = { header: line, oldStart: oldLine, newStart: newLine, lines: [] };
			currentRaw = [rawLine];
			hunks.push(current);
			continue;
		}
		if (!current) continue;
		if (line.startsWith("+")) {
			additions++;
			currentRaw.push(rawLine);
			current.lines.push({ type: "add", oldLine: null, newLine: newLine++, text: line.slice(1) });
		} else if (line.startsWith("-")) {
			deletions++;
			currentRaw.push(rawLine);
			current.lines.push({ type: "del", oldLine: oldLine++, newLine: null, text: line.slice(1) });
		} else if (line.startsWith("\\")) {
			currentRaw.push(rawLine);
			current.lines.push({ type: "meta", oldLine: null, newLine: null, text: line });
		} else if (line.startsWith(" ")) {
			currentRaw.push(rawLine);
			current.lines.push({ type: "context", oldLine: oldLine++, newLine: newLine++, text: line.slice(1) });
		}
	}
	finalizeCurrent();
	return { hunks, additions, deletions, binary, structural };
}

function mapStatus(x: string, y: string): WorkspaceChange["status"] {
	if (x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D")) return "U";
	if (x === "?" && y === "?") return "?";
	if (x === "R" || y === "R") return "R";
	if (x === "A" || y === "A") return "A";
	if (x === "D" || y === "D") return "D";
	return "M";
}

/** Distinct names that collate equally still need a stable order across pages. */
const cmpName = (a: string, b: string) => a.localeCompare(b) || (a < b ? -1 : a > b ? 1 : 0);

type Listing = { entries: WorkspaceEntry[]; truncated: boolean; nextOffset?: number };
function listDirEntries(root: string, relDir: string, offset: number): Listing | null {
	const absDir = safeInsideRoot(root, relDir);
	if (!absDir || !existsSync(absDir)) return null;
	const st = lstatSync(absDir);
	if (!st.isDirectory()) return null;
	const prefix = relDir.replace(/^\/+|\/+$/g, "");
	const dirents = readdirSync(absDir, { withFileTypes: true });
	const entries: WorkspaceEntry[] = [];
	for (const d of dirents) {
		// List only ordinary entries supported by the workspace tree, without traversing links.
		if (d.name === ".git" || (!d.isFile() && !d.isDirectory())) continue;
		entries.push({ name: d.name, path: prefix ? `${prefix}/${d.name}` : d.name, dir: d.isDirectory() });
	}
	entries.sort((a, b) => Number(b.dir) - Number(a.dir) || cmpName(a.name, b.name));
	const page = entries.slice(offset, offset + MAX_DIR_ENTRIES);
	const truncated = entries.length > offset + MAX_DIR_ENTRIES;
	return { entries: page, truncated, nextOffset: truncated ? offset + MAX_DIR_ENTRIES : undefined };
}

/** `truncated`: a match was left out, or the scan gave up before it had seen every folder. */
function searchFiles(root: string, query: string): Listing {
	const needle = query.trim().toLowerCase();
	if (!needle) return { entries: [], truncated: false };
	const results: WorkspaceEntry[] = [];
	const queue: string[] = [""];
	let scanned = 0;
	let truncated = false;

	for (let cursor = 0; cursor < queue.length && !truncated; cursor++) {
		if (scanned >= MAX_SEARCH_SCAN) {
			truncated = true;
			break;
		}
		const relDir = queue[cursor]!;
		const absDir = relDir ? join(root, relDir) : root;
		let dirents;
		try {
			dirents = readdirSync(absDir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const d of dirents) {
			scanned++;
			if (scanned > MAX_SEARCH_SCAN) {
				truncated = true;
				break;
			}
			const isDir = d.isDirectory();
			if (d.name === ".git" || (isDir ? SKIP_DIRS.has(d.name) : !d.isFile())) continue;
			const relPath = relDir ? `${relDir}/${d.name}` : d.name;
			if (relPath.toLowerCase().includes(needle)) {
				// Only one match too many tells a cut list from one that just fits.
				if (results.length >= MAX_SEARCH_RESULTS) {
					truncated = true;
					break;
				}
				results.push({ name: d.name, path: relPath, dir: isDir });
			}
			if (isDir) queue.push(relPath);
		}
	}
	results.sort((a, b) => Number(a.dir) - Number(b.dir) || a.path.length - b.path.length || cmpName(a.path, b.path));
	return { entries: results, truncated };
}

async function resolveRepoTop(workDir: string): Promise<{ repoRoot: string; realRoot: string } | null> {
	const top = await runGit(workDir, ["rev-parse", "--show-toplevel"]);
	if (top.code !== 0 || !top.stdout.trim()) return null;
	const repoRoot = top.stdout.trim();
	return { repoRoot, realRoot: realpathSafe(repoRoot) ?? resolve(repoRoot) };
}

async function inspectGitHead(workDir: string): Promise<{ isRepo: boolean; repoRoot: string | null; branch: string | null; head: string | null }> {
	const top = await resolveRepoTop(workDir);
	if (!top) return { isRepo: false, repoRoot: null, branch: null, head: null };
	const [branchRes, headRes] = await Promise.all([
		runGit(top.repoRoot, ["symbolic-ref", "--short", "HEAD"]),
		runGit(top.repoRoot, ["rev-parse", "--short", "--verify", "HEAD"]),
	]);
	const branch = branchRes.code === 0 ? branchRes.stdout.trim() || null : null;
	const head = headRes.code === 0 ? headRes.stdout.trim() || null : null;
	return { isRepo: true, repoRoot: top.realRoot, branch, head };
}

async function inspectGitChanges(workDir: string): Promise<{ isRepo: boolean; repoRoot: string | null; branch: string | null; head: string | null; changes: WorkspaceChange[] }> {
	const top = await resolveRepoTop(workDir);
	if (!top) return { isRepo: false, repoRoot: null, branch: null, head: null, changes: [] };
	const { repoRoot, realRoot } = top;
	const realWork = realpathSafe(workDir) ?? resolve(workDir);
	const subPrefix = relative(realRoot, realWork).replace(/\\/g, "/");

	const [branchRes, statusRes, headRes] = await Promise.all([
		runGit(repoRoot, ["symbolic-ref", "--short", "HEAD"]),
		runGit(repoRoot, ["status", "--porcelain=v1", "-z", "-uall"]),
		runGit(repoRoot, ["rev-parse", "--short", "--verify", "HEAD"]),
	]);
	const branch = branchRes.code === 0 ? branchRes.stdout.trim() || null : null;
	const head = headRes.code === 0 ? headRes.stdout.trim() || null : null;
	const hasHead = head !== null;

	const numstatMap = new Map<string, { additions: number; deletions: number }>();
	const numRes = await runGit(
		repoRoot,
		hasHead
			? ["diff", "HEAD", "--numstat", "-z", "--no-ext-diff", "--no-textconv"]
			: ["diff", "--cached", "--numstat", "-z", "--no-ext-diff", "--no-textconv"],
	);
	if (numRes.code === 0 && numRes.stdout) {
		const parts = numRes.stdout.split("\0");
		for (let i = 0; i < parts.length; i++) {
			const row = parts[i];
			if (!row) continue;
			const tab = row.split("\t");
			if (tab.length < 3) continue;
			const add = tab[0] === "-" ? 0 : Number(tab[0]) || 0;
			const del = tab[1] === "-" ? 0 : Number(tab[1]) || 0;
			const filePath = tab[2] === "" && i + 2 < parts.length ? parts[(i += 2)]! : tab[2]!;
			numstatMap.set(filePath, { additions: add, deletions: del });
		}
	}

	const changes: WorkspaceChange[] = [];
	const parts = statusRes.stdout.split("\0");
	for (let i = 0; i < parts.length; i++) {
		const entry = parts[i];
		if (!entry || entry.length < 4) continue;
		const x = entry[0]!;
		const y = entry[1]!;
		const repoRel = entry.slice(3);
		let oldPath: string | undefined;
		if ((x === "R" || x === "C" || y === "R" || y === "C") && i + 1 < parts.length) {
			oldPath = parts[++i];
		}
		// Convert path relative to `workDir` if `workDir` is a subdirectory of `repoRoot`.
		let displayPath = repoRel;
		if (subPrefix && !subPrefix.startsWith("..")) {
			if (repoRel === subPrefix || !repoRel.startsWith(`${subPrefix}/`)) continue;
			displayPath = repoRel.slice(subPrefix.length + 1);
		}
		const status = mapStatus(x, y);
		let additions = numstatMap.get(repoRel)?.additions ?? 0;
		const deletions = numstatMap.get(repoRel)?.deletions ?? 0;
		if (status === "?") {
			const abs = safeInsideRoot(realWork, displayPath);
			if (abs && existsSync(abs)) {
				try {
					const st = lstatSync(abs);
					if (st.isFile() && st.size <= 64 * 1024) {
						const { buf } = readHeadBytes(abs, 64 * 1024);
						if (!buf.includes(0)) {
							const txt = buf.toString("utf-8");
							additions = txt ? txt.replace(/\r?\n$/, "").split(/\r?\n/).length : 0;
						}
					}
				} catch { /* ignore */ }
			}
		}
		changes.push({
			path: displayPath,
			...(oldPath ? { oldPath } : {}),
			status,
			additions,
			deletions,
		});
	}

	return { isRepo: true, repoRoot: realRoot, branch, head, changes };
}

function shareReads<T>(read: (root: string, query: string) => Promise<T>) {
	const pending = new Map<string, Promise<T>>();
	return (root: string, query = "") => {
		const key = JSON.stringify([root, query]);
		const existing = pending.get(key);
		if (existing) return existing;
		const result = Promise.resolve().then(() => read(root, query)).finally(() => pending.delete(key));
		pending.set(key, result);
		return result;
	};
}

export function registerWorkspaceViewerRoutes(
	server: FastifyInstance,
	deps: { dataDir: string; store: SessionStore; isRewinding?: (sessionId: string) => boolean },
): void {
	const { store, isRewinding } = deps;
	// Collapse simultaneous reads only. Never reuse a completed snapshot or share
	// a mutable file/diff operation. Each request still resolves its own session.
	const heads = shareReads(inspectGitHead);
	const changes = shareReads(inspectGitChanges);
	const searches = shareReads(async (root, query) => {
		// Yield once before a synchronous traversal so sibling requests in the
		// same event-loop turn can join without retaining results after the read.
		await new Promise<void>(resolve => setImmediate(resolve));
		return searchFiles(root, query);
	});

	const workDirFor = (sessionId: string): string => {
		const rec = store.get(sessionId);
		if (!rec) throw notFound("session not found");
		const dir = workDirOf(rec);
		if (!dir || !existsSync(dir)) throw notFound("working directory not found");
		return dir;
	};

	server.get("/sessions/:id/workspace/tree", {
		schema: {
			params: Type.Object({ id: Type.String() }),
			querystring: Type.Object({
				dir: Type.Optional(Type.String()),
				q: Type.Optional(Type.String()),
				includeChanges: Type.Optional(Type.Boolean()),
				offset: Type.Optional(Type.Integer({ minimum: 0, maximum: 2147483647 })),
			}),
		},
	}, async (req) => {
		const { id } = req.params as { id: string };
		const { dir, q, includeChanges, offset } = req.query as { dir?: string; q?: string; includeChanges?: boolean; offset?: number };
		const root = workDirFor(id);
		const normalizedDir = (dir ?? "").replace(/^\/+|\/+$/g, "");
		const query = q?.trim() ?? "";
		// Older clients expect dirty paths on the root. New viewers track edits from the transcript
		// and can skip status, numstat and the per-file line counts of untracked files.
		const needChanges = !normalizedDir && !query && includeChanges !== false;

		const [git, listing] = await Promise.all([
			needChanges
				? changes(root)
				: heads(root).then((meta) => ({ ...meta, changes: [] as WorkspaceChange[] })),
			query ? searches(root, query) : listDirEntries(root, normalizedDir, offset ?? 0),
		]);

		return {
			entryActions: true,
			folderCopy: true,
			workDir: root,
			dir: normalizedDir,
			isRepo: git.isRepo,
			branch: git.branch,
			head: git.head,
			dirExists: listing !== null,
			entries: listing?.entries ?? [],
			truncated: listing?.truncated ?? false,
			nextOffset: listing?.nextOffset,
			changes: git.changes,
		};
	});

	server.get("/sessions/:id/workspace/file", {
		schema: {
			params: Type.Object({ id: Type.String() }),
			querystring: Type.Object({ path: Type.String({ minLength: 1 }) }),
		},
	}, async (req) => {
		const { id } = req.params as { id: string };
		const { path } = req.query as { path: string };
		const root = workDirFor(id);
		const abs = safeInsideRoot(root, path);
		if (!abs) throw badRequest("invalid path");
		if (!existsSync(abs)) throw notFound("file not found");
		const st = lstatSync(abs);
		if (!st.isFile()) throw badRequest("not a regular file");
		const { buf, truncated, size } = readHeadBytes(abs, MAX_FILE_BYTES);
		const utf16 = decodeUtf16Preview(buf, truncated);
		if (utf16) return { path, content: utf16, binary: false, truncated, size, lineCount: utf16.split(/\r?\n/).length, readOnly: true };
		if (utf16 === null || buf.includes(0)) {
			return { path, content: "", binary: true, truncated: false, size, lineCount: 0 };
		}
		const content = buf.toString("utf-8");
		const lineCount = content ? content.split(/\r?\n/).length : 0;
		return { path, content, binary: false, truncated, size, lineCount, ...(truncated ? {} : { version: versionOf(buf) }) };
	});

	registerWorkspaceEntry(server, workDirFor, deps.dataDir, isRewinding);

	server.put("/sessions/:id/workspace/file", {
		schema: {
			params: Type.Object({ id: Type.String() }),
			body: Type.Object({
				path: Type.String({ minLength: 1 }),
				content: Type.String(),
				version: Type.Optional(Type.String()),
			}),
		},
	}, async (req) => {
		const { id } = req.params as { id: string };
		const { path, content, version } = req.body as { path: string; content: string; version?: string };
		const root = workDirFor(id);
		if (isRewinding?.(id)) throw conflict("cannot modify files while the session is rewinding");
		const abs = safeInsideRoot(root, path);
		if (!abs) throw badRequest("invalid path");
		const realRoot = realpathSafe(root) ?? resolve(root);
		const realAbs = realWithTail(abs);
		const rootRel = relative(realRoot, realAbs).replace(/\\/g, "/");
		if (!rootRel || isAbsolute(rootRel) || rootRel === ".." || rootRel.startsWith("../") || hasGitSegment(rootRel)) {
			throw badRequest("invalid path");
		}
		if (Buffer.byteLength(content, "utf-8") > 2 * 1024 * 1024) {
			throw badRequest("file content too large");
		}
		return withPathLock(realAbs, async () => {
			if (isRewinding?.(id)) throw conflict("cannot modify files while the session is rewinding");
			// Re-verify canonical target inside the path lock to close TOCTOU ancestor/leaf symlink swaps.
			const lockedAbs = safeInsideRoot(root, path);
			if (!lockedAbs) throw badRequest("invalid path");
			const lockedRealRoot = realpathSafe(root) ?? resolve(root);
			const lockedRealAbs = realWithTail(lockedAbs);
			const lockedRel = relative(lockedRealRoot, lockedRealAbs).replace(/\\/g, "/");
			if (!lockedRel || isAbsolute(lockedRel) || lockedRel === ".." || lockedRel.startsWith("../") || hasGitSegment(lockedRel)) {
				throw badRequest("invalid path");
			}
			const st = lstatSafe(lockedRealAbs);
			if (st && !st.isFile()) throw badRequest("not a regular file");
			const onDisk = st ? readFileSync(lockedRealAbs) : null;
			if (onDisk && version && versionOf(onDisk) !== version) {
				throw conflict("the file changed on disk", { reason: "file_changed" });
			}
			// Saving the text the viewer showed would write U+FFFD over the file's own encoding (EUC-KR, Latin-1, ...).
			if (onDisk && !isUtf8(onDisk)) {
				throw badRequest("the file on disk is not valid UTF-8, so saving it here would corrupt it; edit it in its own encoding instead");
			}
			writeFileNoFollow(lockedRealAbs, content);
			const size = Buffer.byteLength(content, "utf-8");
			const lineCount = content ? content.split(/\r?\n/).length : 0;
			return { path, size, lineCount, version: versionOf(Buffer.from(content, "utf-8")) };
		});
	});

	server.get("/sessions/:id/workspace/diff", {
		schema: {
			params: Type.Object({ id: Type.String() }),
			querystring: Type.Object({
				path: Type.String({ minLength: 1 }),
				scope: Type.Optional(Type.Union([Type.Literal("unstaged"), Type.Literal("staged")])),
			}),
		},
	}, async (req) => {
		const { id } = req.params as { id: string };
		const { path, scope } = req.query as { path: string; scope?: "unstaged" | "staged" };
		const root = workDirFor(id);
		const abs = safeInsideRoot(root, path);
		if (!abs) throw badRequest("invalid path");

		const top = await runGit(root, ["rev-parse", "--show-toplevel"]);
		if (top.code !== 0 || !top.stdout.trim()) {
			return {
				path,
				isRepo: false,
				scope: "unstaged" as const,
				hasStaged: false,
				hasUnstaged: false,
				untracked: false,
				hunks: [],
				additions: 0,
				deletions: 0,
				binary: false,
				truncated: false,
			};
		}
		const repoRoot = realpathSafe(top.stdout.trim()) ?? resolve(top.stdout.trim());
		const realAbs = realpathSafe(abs) ?? abs;
		const repoRel = relative(repoRoot, realAbs).replace(/\\/g, "/");
		if (!repoRel || repoRel.startsWith("..")) throw badRequest("path outside repository");

		const statusRes = await runGit(repoRoot, ["status", "--porcelain=v1", "--", repoRel]);
		// Keep leading space intact: in porcelain v1, " M file" has X=" " (unstaged) and Y="M" (modified).
		const statusLine = statusRes.stdout.split("\n").find((l) => l.length >= 2) ?? "";
		const x = statusLine[0] ?? " ";
		const y = statusLine[1] ?? " ";
		const isUntracked = x === "?" && y === "?";
		const hasStaged = !isUntracked && x !== " ";
		const hasUnstaged = !isUntracked && y !== " ";

		if (isUntracked && existsSync(abs)) {
			const st = lstatSync(abs);
			if (!st.isFile()) {
				return {
					path,
					isRepo: true,
					scope: "unstaged" as const,
					hasStaged: false,
					hasUnstaged: true,
					untracked: true,
					hunks: [],
					additions: 0,
					deletions: 0,
					binary: false,
					truncated: false,
				};
			}
			const { buf, truncated } = readHeadBytes(abs, MAX_DIFF_BYTES);
			if (buf.includes(0)) {
				return {
					path,
					isRepo: true,
					scope: "unstaged" as const,
					hasStaged: false,
					hasUnstaged: true,
					untracked: true,
					hunks: [],
					additions: 0,
					deletions: 0,
					binary: true,
					truncated: false,
				};
			}
			const text = buf.toString("utf-8");
			const rows = text ? text.replace(/\r?\n$/, "").split(/\r?\n/) : [];
			const lines: DiffLine[] = rows.map((line, i) => ({ type: "add", oldLine: null, newLine: i + 1, text: line }));
			return {
				path,
				isRepo: true,
				scope: "unstaged" as const,
				hasStaged: false,
				hasUnstaged: true,
				untracked: true,
				hunks: lines.length ? [{ header: `@@ -0,0 +1,${lines.length} @@`, oldStart: 0, newStart: 1, lines }] : [],
				additions: lines.length,
				deletions: 0,
				binary: false,
				truncated,
			};
		}

		const effectiveScope: "unstaged" | "staged" = scope ?? (hasUnstaged ? "unstaged" : hasStaged ? "staged" : "unstaged");
		const diffArgs =
			effectiveScope === "staged"
				? ["-c", "diff.suppressBlankEmpty=false", "diff", "--cached", "--no-color", "--no-ext-diff", "--no-textconv", "--unified=3", "--", repoRel]
				: ["-c", "diff.suppressBlankEmpty=false", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--unified=3", "--", repoRel];
		const diffRes = await runGit(repoRoot, diffArgs, MAX_DIFF_BYTES);
		const parsed = parseUnifiedDiff(diffRes.stdout);
		return {
			path,
			isRepo: true,
			scope: effectiveScope,
			hasStaged,
			hasUnstaged,
			untracked: false,
			hunks: parsed.hunks,
			additions: parsed.additions,
			deletions: parsed.deletions,
			binary: parsed.binary,
			structural: parsed.structural,
			truncated: diffRes.truncated,
		};
	});

	server.post("/sessions/:id/workspace/diff/hunk", {
		schema: {
			params: Type.Object({ id: Type.String() }),
			body: Type.Object({
				path: Type.String({ minLength: 1 }),
				action: Type.Union([Type.Literal("stage"), Type.Literal("unstage"), Type.Literal("revert")]),
				patch: Type.String({ minLength: 1 }),
				scope: Type.Optional(Type.Union([Type.Literal("unstaged"), Type.Literal("staged")])),
			}),
		},
	}, async (req) => {
		const { id } = req.params as { id: string };
		const { path, action, patch, scope } = req.body as {
			path: string;
			action: HunkAction;
			patch: string;
			scope?: "unstaged" | "staged";
		};
		if (scope === "staged" && action !== "unstage") {
			throw badRequest("staged hunks only support unstage");
		}
		if (scope === "unstaged" && action === "unstage") {
			throw badRequest("unstaged hunks cannot be unstaged");
		}

		const root = workDirFor(id);
		if (isRewinding?.(id)) throw conflict("cannot modify git hunks while the session is rewinding");
		const abs = safeInsideRoot(root, path);
		if (!abs) throw badRequest("invalid path");

		const st = lstatSafe(abs);
		if (st && (st.isSymbolicLink() || st.isDirectory())) {
			throw badRequest("symlinks and directories do not support hunk actions");
		}

		const realRoot = realpathSafe(root) ?? resolve(root);
		const realAbs = realWithTail(abs);
		const rootRel = relative(realRoot, realAbs).replace(/\\/g, "/");
		if (!rootRel || isAbsolute(rootRel) || rootRel === ".." || rootRel.startsWith("../") || hasGitSegment(rootRel)) {
			throw badRequest("invalid path");
		}

		const top = await runGit(root, ["rev-parse", "--show-toplevel"]);
		if (top.code !== 0 || !top.stdout.trim()) {
			throw badRequest("not a git repository");
		}
		const repoRoot = realpathSafe(top.stdout.trim()) ?? resolve(top.stdout.trim());
		const repoRel = relative(repoRoot, realAbs).replace(/\\/g, "/");
		if (
			!repoRel ||
			isAbsolute(repoRel) ||
			repoRel === ".." ||
			repoRel.startsWith("../") ||
			hasGitSegment(repoRel)
		) {
			throw badRequest("path outside repository");
		}

		await withPathLock(realAbs, async () => {
			if (isRewinding?.(id)) throw conflict("cannot modify git hunks while the session is rewinding");
			await applyGitHunk(repoRoot, repoRel, action, patch);
		});
		return { ok: true, path, action };
	});
}
