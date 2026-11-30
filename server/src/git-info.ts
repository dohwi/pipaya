/**
 * What git says about a folder, read from the files under `.git` without starting git (it may not be installed, and a
 * sidebar asking about every folder must not spawn a process per folder). Anything unreadable is simply "not a repository".
 */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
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
}

/** Walk upward from `start` for the nearest `.git` directory or gitdir file. */
function walkGit(start: string): { dir: string; gitDir: string; linked: boolean } | null {
	for (let dir = start, i = 0; i < MAX_DEPTH; i++, dir = dirname(dir)) {
		const dot = join(dir, ".git");
		if (existsSync(dot)) {
			if (!statSync(dot).isFile()) return { dir, gitDir: dot, linked: false };
			// a worktree or a submodule: `.git` is a file naming the real git directory
			const target = /^gitdir:\s*(.+)$/m.exec(readFileSync(dot, "utf8"))?.[1]?.trim();
			if (!target) return null;
			return { dir, gitDir: isAbsolute(target) ? target : resolve(dir, target), linked: true };
		}
		if (dirname(dir) === dir) break;
	}
	return null;
}

/** The `.git` of the nearest repository holding `cwd`: the folder it sits in, and the git directory it points at. */
function findGit(cwd: string): { dir: string; gitDir: string; linked: boolean } | null {
	const start = resolve(cwd);
	// A deleted worktree sitting inside a repository (e.g. `.worktrees/old`) must not walk up and claim the parent repo.
	if (!existsSync(start)) return null;
	const hit = walkGit(start);
	if (hit) return hit;
	// A symlink pointing directly at a subdirectory inside a checkout misses `.git` on lexical parents: retry canonical path.
	const canonical = real(start);
	return canonical !== start ? walkGit(canonical) : null;
}

const headBranch = (gitDir: string) => /^ref:\s*refs\/heads\/(.+)$/m.exec(readFileSync(join(gitDir, "HEAD"), "utf8"))?.[1]?.trim() ?? null;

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
 * git would otherwise pull every folder under home into one project).
 */
export function repoOf(cwd: string, home = homedir()): RepoInfo | null {
	try {
		const g = findGit(cwd);
		if (!g) return null;
		let root = g.dir;
		let isMain = true;
		if (g.linked) {
			// a worktree's git directory says where the shared one is (`commondir`); a submodule's has none and stands alone
			const common = join(g.gitDir, "commondir");
			if (existsSync(common)) {
				const shared = resolve(g.gitDir, readFileSync(common, "utf8").trim());
				if (basename(shared) === ".git") {
					root = dirname(shared);
				} else {
					// A submodule's gitdir (`.git/modules/<name>`) names its main working tree in `config` (`core.worktree`);
					// matching it keeps a submodule and its linked worktrees under the same root. A bare repo has none.
					const cfgPath = join(shared, "config");
					const wtRel = existsSync(cfgPath) ? /^\s*worktree\s*=\s*(.+)$/m.exec(readFileSync(cfgPath, "utf8"))?.[1]?.trim() : undefined;
					const wtPath = wtRel ? (isAbsolute(wtRel) ? wtRel : resolve(shared, wtRel)) : null;
					root = wtPath && existsSync(wtPath) ? wtPath : shared;
				}
				isMain = false;
			}
		}
		root = real(root);
		if (root === real(home)) return null;
		return { root, top: g.dir, branch: headBranch(g.gitDir), main: isMain };
	} catch {
		return null;
	}
}

/**
 * The working trees of the repository whose main working tree is `root`: the main checkout first, then each worktree
 * still on disk (`.git/worktrees/<name>/gitdir` names its `.git` file), with the branch checked out in each.
 */
export function worktreesOf(root: string): { path: string; branch: string | null }[] {
	const out: { path: string; branch: string | null }[] = [];
	try {
		const dotGit = join(root, ".git");
		let wtDir: string;
		if (existsSync(dotGit)) {
			const mainGit = statSync(dotGit).isFile()
				? (() => {
						const t = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"))?.[1]?.trim();
						return t ? (isAbsolute(t) ? t : resolve(root, t)) : null;
					})()
				: dotGit;
			if (!mainGit) return out;
			out.push({ path: root, branch: headBranch(mainGit) });
			wtDir = join(mainGit, "worktrees");
		} else if (existsSync(join(root, "HEAD"))) {
			// Bare repository: has no working tree of its own, only linked worktrees under `worktrees/`.
			wtDir = join(root, "worktrees");
		} else {
			return out;
		}
		if (!existsSync(wtDir)) return out;
		for (const name of readdirSync(wtDir).sort()) {
			try {
				const gitFile = readFileSync(join(wtDir, name, "gitdir"), "utf8").trim();
				const path = dirname(isAbsolute(gitFile) ? gitFile : resolve(wtDir, name, gitFile));
				if (existsSync(join(path, ".git"))) out.push({ path, branch: headBranch(join(wtDir, name)) });
			} catch { /* a half-made or pruned entry: skip it */ }
		}
	} catch { /* unreadable: what was read so far */ }
	return out;
}
