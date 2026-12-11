/**
 * What git says about a folder, read from the files under `.git` without starting git (it may not be installed, and a
 * sidebar asking about every folder must not spawn a process per folder). Anything unreadable is simply "not a repository".
 */
import { closeSync, constants as fsConstants, existsSync, fstatSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

const real = (p: string) => {
	try {
		return realpathSync(p);
	} catch {
		return resolve(p);
	}
};

/** How far up from a folder `.git` is looked for. */
const MAX_DEPTH = 12;

export interface RepoInfo {
	/** The repository's main working tree: the same for the main checkout and every worktree of it */
	root: string;
	/** The working tree holding the folder: the main checkout, or the worktree it is in */
	top: string;
	/** The checked-out branch, null when HEAD is detached */
	branch: string | null;
	/** True for the repository's main checkout (including standalone submodules); false for linked worktrees */
	main?: boolean;
	/** True when `root` is a bare git repository with no main working tree */
	bare?: boolean;
}

const MAX_META_BYTES = 65_536;

/** Read a small regular metadata file safely (uses O_NONBLOCK so FIFOs/devices never stall the event loop). */
function readSmallText(path: string, maxBytes = MAX_META_BYTES, allowed?: (p: string) => boolean): string | null {
	if (allowed && !allowed(path)) return null;
	let fd: number | null = null;
	try {
		const flags = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0);
		fd = openSync(path, flags);
		const st = fstatSync(fd);
		if (!st.isFile() || st.size > maxBytes) return null;
		const buf = Buffer.allocUnsafe(st.size);
		let off = 0;
		while (off < st.size) {
			const n = readSync(fd, buf, off, st.size - off, off);
			if (n <= 0) break;
			off += n;
		}
		return buf.subarray(0, off).toString("utf8");
	} catch {
		return null;
	} finally {
		if (fd !== null) {
			try { closeSync(fd); } catch { /* ignore */ }
		}
	}
}

function parseGitBool(raw: string | undefined): boolean {
	if (!raw) return false;
	const v = raw.trim().toLowerCase();
	return v === "true" || v === "yes" || v === "on" || v === "1";
}

/** Parse a Git config value (double-quoted strings with escapes, unquoted `#`/`;` comments, trimmed whitespace). */
function parseGitConfigValue(raw: string): string {
	let out = "";
	let inQuote = false;
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i]!;
		if (inQuote) {
			if (ch === "\\") {
				const next = raw[++i];
				if (next === undefined) break;
				if (next === "n") out += "\n";
				else if (next === "t") out += "\t";
				else if (next === "b") out += "\b";
				else out += next;
			} else if (ch === '"') {
				inQuote = false;
			} else {
				out += ch;
			}
		} else if (ch === '"') {
			inQuote = true;
		} else if (ch === "#" || ch === ";") {
			break;
		} else {
			out += ch;
		}
	}
	return out.trim();
}

/** Read a single key from the plain `[core]` section (not `[core "subsection"]`) of a Git config file (last occurrence wins). */
function readCoreConfig(configPath: string, key: string, allowed?: (p: string) => boolean): string | undefined {
	const text = readSmallText(configPath, MAX_META_BYTES, allowed);
	if (text === null) return undefined;
	const want = key.toLowerCase();
	let inCore = false;
	let value: string | undefined;
	for (const line of text.split(/\r?\n/)) {
		let trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith(";")) continue;
		if (trimmed.startsWith("[")) {
			const m = /^\[core\](.*)$/i.exec(trimmed);
			inCore = !!m;
			if (!m) continue;
			trimmed = m[1]!.trim();
			if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith(";")) continue;
		}
		if (!inCore) continue;
		const eq = trimmed.indexOf("=");
		if (eq < 0) continue;
		const k = trimmed.slice(0, eq).trim().toLowerCase();
		if (k === want) value = parseGitConfigValue(trimmed.slice(eq + 1));
	}
	return value;
}

/** Resolve the gitdir referenced by a `.git` file, or null if not a valid gitdir pointer file. */
function gitDirFromFile(dotGitFile: string, allowed?: (p: string) => boolean): string | null {
	const text = readSmallText(dotGitFile, 4096, allowed);
	if (text === null) return null;
	const target = /^gitdir:\s*(.+)$/m.exec(text)?.[1]?.trim();
	if (!target) return null;
	return isAbsolute(target) ? resolve(target) : resolve(dirname(dotGitFile), target);
}

/** Walk upward from `start` for the nearest `.git` directory or gitdir file, staying within `allowed` if given. */
function walkGit(start: string, allowed?: (p: string) => boolean): { dir: string; gitDir: string; linked: boolean } | null {
	for (let dir = start, i = 0; i < MAX_DEPTH; i++, dir = dirname(dir)) {
		if (allowed && !allowed(dir)) break;
		const dot = join(dir, ".git");
		if (existsSync(dot)) {
			if (allowed && !allowed(dot)) return null;
			if (!statSync(dot).isFile()) return { dir, gitDir: dot, linked: false };
			// a worktree or a submodule: `.git` is a file naming the real git directory
			const gitDir = gitDirFromFile(dot, allowed);
			if (!gitDir) return null;
			return { dir, gitDir, linked: true };
		}
		if (dirname(dir) === dir) break;
	}
	return null;
}

/** The `.git` of the nearest repository holding `cwd`: the folder it sits in, and the git directory it points at. */
function findGit(cwd: string, allowed?: (p: string) => boolean): { dir: string; gitDir: string; linked: boolean } | null {
	const start = resolve(cwd);
	// A deleted worktree sitting inside a repository (e.g. `.worktrees/old`) must not walk up and claim the parent repo.
	if (!existsSync(start)) return null;
	const canonical = real(start);
	if (canonical !== start) {
		const hitCanon = walkGit(canonical, allowed);
		// If the symlink resolves to a path outside any git repository, do NOT attribute it to a lexical parent repo.
		if (!hitCanon) return null;
		const hitLex = walkGit(start, allowed);
		// Same repository reached through a symlinked workspace: preserve the lexical checkout path (`top`).
		if (hitLex && real(hitLex.gitDir) === real(hitCanon.gitDir)) return hitLex;
		// Otherwise follow the symlink target's own repository (so a symlink inside repo A pointing to repo B reports B).
		return hitCanon;
	}
	return walkGit(start, allowed);
}

const headBranchResult = (gitDir: string, allowed?: (p: string) => boolean): { ok: true; branch: string | null } | { ok: false } => {
	const text = readSmallText(join(gitDir, "HEAD"), 4096, allowed);
	if (text === null) return { ok: false };
	return { ok: true, branch: /^ref:\s*refs\/heads\/(.+)$/m.exec(text)?.[1]?.trim() ?? null };
};

const headBranch = (gitDir: string, allowed?: (p: string) => boolean) => {
	const r = headBranchResult(gitDir, allowed);
	return r.ok ? r.branch : null;
};

/** The checked-out branch of the repository holding `cwd` (a worktree too), read from HEAD without starting git. */
export function branchOf(cwd: string): string | null {
	try {
		const g = findGit(cwd);
		return g ? headBranch(g.gitDir) : null;
	} catch {
		return null;
	}
}

/**
 * The repository holding `cwd`: its main working tree (so a worktree and its main checkout name the same root) and the
 * branch checked out here. Null outside a repository, and for a repository at the home folder itself (dotfiles kept in
 * git would otherwise pull every folder under home into one project). When `allowed` is given (workspace confinement),
 * metadata files outside the boundary are never read.
 */
export function repoOf(cwd: string, home = homedir(), allowed?: (path: string) => boolean): RepoInfo | null {
	try {
		const g = findGit(cwd, allowed);
		if (!g) return null;
		if (allowed && !allowed(g.gitDir)) return null;
		const head = headBranchResult(g.gitDir, allowed);
		// A broken `.git` pointer or unreadable/out-of-bounds HEAD is not a valid checkout (distinct from detached HEAD).
		if (!head.ok) return null;
		let root = g.dir;
		let isMain = true;
		let isBare = false;
		if (g.linked) {
			// a worktree's git directory says where the shared one is (`commondir`); a submodule's has none and stands alone
			const commonText = readSmallText(join(g.gitDir, "commondir"), 4096, allowed)?.trim();
			if (commonText) {
				const shared = resolve(g.gitDir, commonText);
				if (allowed && !allowed(shared)) return null;
				const cfgPath = join(shared, "config");
				const bareFlag = parseGitBool(readCoreConfig(cfgPath, "bare", allowed));
				const wtRel = readCoreConfig(cfgPath, "worktree", allowed);
				let verifiedWorktree: string | null = null;
				if (wtRel !== undefined) {
					// A submodule (`.git/modules/<name>`) or explicit worktree config names its main working tree in
					// `[core] worktree`; verify the back-pointer (`.git` file or `.git` directory) so a spoofed/stale config
					// cannot hijack another repo.
					const wtPath = isAbsolute(wtRel) ? resolve(wtRel) : resolve(shared, wtRel);
					if (allowed && !allowed(wtPath)) return null;
					const backDot = join(wtPath, ".git");
					if (existsSync(wtPath) && statSync(wtPath).isDirectory() && existsSync(backDot) && (!allowed || allowed(backDot))) {
						const backSt = statSync(backDot);
						const backGit = backSt.isFile() ? gitDirFromFile(backDot, allowed) : backSt.isDirectory() ? backDot : null;
						if (backGit && real(backGit) === real(shared)) verifiedWorktree = wtPath;
					}
				}
				if (verifiedWorktree) {
					root = verifiedWorktree;
				} else if (basename(shared) === ".git" && !bareFlag) {
					root = dirname(shared);
				} else {
					root = shared;
					isBare = true;
				}
				isMain = false;
			}
		}
		root = real(root);
		if (root === real(home)) return null;
		if (allowed && !allowed(root)) return null;
		return { root, top: g.dir, branch: head.branch, main: isMain, ...(isBare ? { bare: true } : {}) };
	} catch {
		return null;
	}
}

/**
 * The working trees of the repository whose main working tree is `root`: the main checkout first, then each worktree
 * still on disk (`.git/worktrees/<name>/gitdir` names its `.git` file), with the branch checked out in each.
 */
export function worktreesOf(root: string, allowed?: (path: string) => boolean): { path: string; branch: string | null }[] {
	const out: { path: string; branch: string | null }[] = [];
	try {
		if (allowed && !allowed(root)) return out;
		const dotGit = join(root, ".git");
		let wtDir: string;
		if (existsSync(dotGit)) {
			if (allowed && !allowed(dotGit)) return out;
			const mainGit = statSync(dotGit).isFile() ? gitDirFromFile(dotGit, allowed) : dotGit;
			if (!mainGit || (allowed && !allowed(mainGit))) return out;
			const mainHead = headBranchResult(mainGit, allowed);
			if (mainHead.ok) out.push({ path: root, branch: mainHead.branch });
			wtDir = join(mainGit, "worktrees");
		} else if (existsSync(join(root, "HEAD"))) {
			if (allowed && !allowed(join(root, "HEAD"))) return out;
			// Bare repository: has no working tree of its own, only linked worktrees under `worktrees/`.
			wtDir = join(root, "worktrees");
		} else {
			return out;
		}
		if (!existsSync(wtDir) || (allowed && !allowed(wtDir))) return out;
		for (const name of readdirSync(wtDir).sort()) {
			try {
				const entryDir = join(wtDir, name);
				if (allowed && !allowed(entryDir)) continue;
				const gitFile = readSmallText(join(entryDir, "gitdir"), 4096, allowed)?.trim();
				if (!gitFile) continue;
				const path = dirname(isAbsolute(gitFile) ? gitFile : resolve(entryDir, gitFile));
				if (allowed && !allowed(path)) continue;
				const back = gitDirFromFile(join(path, ".git"), allowed);
				if (back && real(back) === real(entryDir)) {
					const wtHead = headBranchResult(entryDir, allowed);
					if (wtHead.ok) out.push({ path, branch: wtHead.branch });
				}
			} catch { /* a half-made or pruned entry: skip it */ }
		}
	} catch { /* unreadable: what was read so far */ }
	return out;
}
