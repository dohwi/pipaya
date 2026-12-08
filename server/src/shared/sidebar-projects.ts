/**
 * Hand-made sidebar projects and the folders taken out of their repository's project: the pure edits on the shared
 * `sidebar` client setting. The client sidebar and the server's `sidebar` agent tool both use these, so an edit made by
 * an agent lands exactly as the same edit made by hand.
 */

/** A project the user made by hand: a name and the folders in it (absolute paths), kept per server and shared through it. */
export interface ManualProject {
	id: string;
	name: string;
	dirs: string[];
	/** Optional user-chosen main working folder (absolute path) for "+" / new chat / new terminal; falls back to the first folder in `dirs`. */
	workdir?: string;
}

/** What the user set on top of the automatic grouping: hand-made projects (they win), and folders taken out of their repository's project. */
export interface ProjectOverrides {
	projects?: readonly ManualProject[];
	ungrouped?: readonly string[];
}

/** The `root` a hand-made project goes by (fold key, rename key): never a path, so it cannot clash with a repository root. */
export const manualRoot = (id: string) => `manual:${id}`;
export const isManualRoot = (root: string) => root.startsWith("manual:");

/** Drop duplicate folder paths (within and across projects; first valid project wins) and any hand-made project with fewer than two folders. */
export function cleanManualProjects(projects: readonly ManualProject[]): ManualProject[] {
	const seen = new Set<string>();
	const out: ManualProject[] = [];
	for (const p of projects) {
		const dirs: string[] = [];
		for (const d of p.dirs) {
			if (seen.has(d) || dirs.includes(d)) continue;
			dirs.push(d);
		}
		if (dirs.length < 2) continue;
		for (const d of dirs) seen.add(d);
		const wd = typeof p.workdir === "string" ? p.workdir.trim() : "";
		out.push(wd ? { id: p.id, name: p.name, dirs, workdir: wd } : { id: p.id, name: p.name, dirs });
	}
	return out;
}

/** A hand-made project's id: short, unique enough within one server's list. */
export const newProjectId = (now = Date.now(), rnd = Math.random()) => `${now.toString(36)}${Math.floor(rnd * 1296).toString(36)}`;

export type JoinTarget =
	| {
			root: string;
			/**
			 * When adding an unrelated folder to a git project, promote its currently visible members into a hand-made
			 * project (subsequent worktrees of its repositories inherit the hand-made project automatically).
			 */
			members?: readonly string[];
			name?: string;
			id?: string;
			/** Repository root of `path`, when known: matching `root` rejoins the git project instead of promoting it. */
			gitRoot?: string | null;
			/** Optional insertion slot inside the project's folder list. */
			at?: { path: string; after: boolean };
			/** Current visible folder order of the target project, so `at` works even on inherited worktrees. */
			visibleOrder?: readonly string[];
	  }
	| {
			with: string;
			name: string;
			id: string;
			at?: { path: string; after: boolean };
	  };

function insertDir(dirs: readonly string[], path: string, at?: { path: string; after: boolean }): string[] {
	const next = dirs.filter((d) => d !== path);
	if (at) {
		const i = next.indexOf(at.path);
		if (i >= 0) {
			next.splice(i + (at.after ? 1 : 0), 0, path);
			return next;
		}
	}
	next.push(path);
	return next;
}

/**
 * Put folder `path` into the project `target` (a hand-made one's root, or a repository root — rejoining if `path` belongs
 * to that repository, or promoting the git project into a hand-made one when `members`/`id`/`name` are supplied), or into
 * a new hand-made project with `with` (another folder). Returns the overrides to keep; `name` names a new project.
 */
export function joinProject(over: ProjectOverrides, path: string, target: JoinTarget): Required<ProjectOverrides> {
	const ungrouped0 = [...(over.ungrouped ?? [])];
	const base = cleanManualProjects(over.projects ?? []);
	if ("with" in target && target.with === path) return { projects: base, ungrouped: ungrouped0 };
	// Validate a manual destination BEFORE removing `path` from its current project so a stale/vanished target never
	// strips `path` and dissolves a 2-folder source project as a side effect.
	if ("root" in target && isManualRoot(target.root)) {
		const id = target.root.slice("manual:".length);
		if (!base.some((p) => p.id === id)) return { projects: base, ungrouped: ungrouped0 };
		if (!target.at && base.some((p) => p.id === id && p.dirs.includes(path))) {
			return { projects: base, ungrouped: ungrouped0.filter((d) => d !== path) };
		}
	}
	const targetManualId =
		"root" in target && isManualRoot(target.root)
			? target.root.slice("manual:".length)
			: "with" in target
				? (base.find((p) => p.dirs.includes(target.with))?.id ?? null)
				: null;
	const projects = base.map((p) => {
		const dirs = p.dirs.filter((d) => d !== path);
		// Clear custom workdir when the removed folder leaves this project for elsewhere (keep when repositioning inside the same project or when workdir is an external path).
		const clearWorkdir = p.id !== targetManualId && p.workdir === path;
		return clearWorkdir ? { id: p.id, name: p.name, dirs } : { ...p, dirs };
	});
	const ungrouped = ungrouped0.filter((d) => d !== path);
	if ("root" in target) {
		if (isManualRoot(target.root)) {
			const id = target.root.slice("manual:".length);
			for (const p of projects) {
				if (p.id !== id) continue;
				const baseDirs = target.at && target.visibleOrder && target.visibleOrder.includes(target.at.path)
					? materializeInherited(p.dirs, target.at.path, target.visibleOrder, target.at.after)
					: p.dirs;
				p.dirs = insertDir(baseDirs, path, target.at);
			}
		} else if (target.members?.length && target.id && target.name && target.gitRoot !== target.root) {
			const members = target.members.filter((d, i, a) => d !== path && a.indexOf(d) === i);
			const memberSet = new Set(members);
			for (const p of projects) {
				p.dirs = p.dirs.filter((d) => !memberSet.has(d));
				if (p.workdir && memberSet.has(p.workdir)) delete p.workdir;
			}
			projects.push({ id: target.id, name: target.name, dirs: insertDir(members, path, target.at) });
		}
	} else {
		const host = projects.find((p) => p.dirs.includes(target.with));
		if (host) host.dirs = insertDir(host.dirs, path, target.at);
		else {
			const dirs = target.at && !target.at.after && target.at.path === target.with ? [path, target.with] : [target.with, path];
			projects.push({ id: target.id, name: target.name, dirs });
		}
	}
	return { projects: cleanManualProjects(projects), ungrouped };
}

/**
 * Materialize the contiguous inherited-folder span around `anchorPath` in `visibleOrder` into `dirs`,
 * so reordering or inserting relative to an inherited folder (or directly after an explicit anchor that
 * owns trailing inherited worktrees) never causes unrelated sibling worktrees to jump ahead.
 */
function materializeInherited(
	dirs: readonly string[],
	anchorPath: string,
	visibleOrder: readonly string[],
	afterAnchor = false,
): string[] {
	const visIdx = visibleOrder.indexOf(anchorPath);
	if (visIdx < 0) return [...dirs];
	const explicit = new Set(dirs);

	let lo: number;
	let hi: number;
	if (!explicit.has(anchorPath)) {
		lo = visIdx;
		hi = visIdx;
		while (lo > 0 && !explicit.has(visibleOrder[lo - 1]!)) lo--;
		while (hi + 1 < visibleOrder.length && !explicit.has(visibleOrder[hi + 1]!)) hi++;
	} else if (afterAnchor && visIdx + 1 < visibleOrder.length && !explicit.has(visibleOrder[visIdx + 1]!)) {
		lo = visIdx + 1;
		hi = lo;
		while (hi + 1 < visibleOrder.length && !explicit.has(visibleOrder[hi + 1]!)) hi++;
	} else {
		return [...dirs];
	}

	const span = visibleOrder.slice(lo, hi + 1);
	const out = [...dirs];
	for (let i = lo - 1; i >= 0; i--) {
		const at = out.indexOf(visibleOrder[i]!);
		if (at >= 0) {
			out.splice(at + 1, 0, ...span);
			return out;
		}
	}
	for (let i = hi + 1; i < visibleOrder.length; i++) {
		const at = out.indexOf(visibleOrder[i]!);
		if (at >= 0) {
			out.splice(at, 0, ...span);
			return out;
		}
	}
	out.push(...span);
	return out;
}

/** Reorder `path` before or after `target` within a hand-made project's folder list. Null when nothing changes. */
export function reorderProjectDir(
	over: ProjectOverrides,
	projectId: string,
	path: string,
	target: string,
	after: boolean,
	visibleOrder?: readonly string[],
): Required<ProjectOverrides> | null {
	if (path === target) return null;
	const src = over.projects ?? [];
	const idx = src.findIndex((p) => p.id === projectId);
	if (idx < 0) return null;
	const cur = src[idx]!.dirs;
	const hasBoth = cur.includes(path) && cur.includes(target);
	if (!hasBoth) {
		if (!visibleOrder || !visibleOrder.includes(path) || !visibleOrder.includes(target)) return null;
		const visWithout = visibleOrder.filter((d) => d !== path);
		const visTo = visWithout.indexOf(target) + (after ? 1 : 0);
		if (visTo === visibleOrder.indexOf(path)) return null;
		const baseDirs = materializeInherited(cur, target, visibleOrder, after);
		const nextDirs = insertDir(baseDirs, path, { path: target, after });
		const projects = src.map((p, i) => (i === idx ? { ...p, dirs: nextDirs } : { ...p, dirs: [...p.dirs] }));
		const ungrouped = (over.ungrouped ?? []).filter((d) => d !== path && d !== target);
		return { projects, ungrouped };
	}
	const baseDirs = visibleOrder && visibleOrder.includes(target)
		? materializeInherited(cur, target, visibleOrder, after)
		: cur;
	const nextDirs = insertDir(baseDirs, path, { path: target, after });
	if (nextDirs.length === cur.length && nextDirs.every((d, i) => d === cur[i])) return null;
	const projects = src.map((p, i) => (i === idx ? { ...p, dirs: nextDirs } : { ...p, dirs: [...p.dirs] }));
	return { projects, ungrouped: [...(over.ungrouped ?? [])] };
}

/** Take folder `path` out of whatever project holds it: out of a hand-made one (dissolving it if fewer than two remain), or marked to stand apart from its repository. */
export function leaveProject(over: ProjectOverrides, path: string, inGitProject: boolean): Required<ProjectOverrides> {
	const base = cleanManualProjects(over.projects ?? []);
	const wasManual = base.some((p) => p.dirs.includes(path));
	const projects = cleanManualProjects(
		base.map((p) => {
			const dirs = p.dirs.filter((d) => d !== path);
			return p.workdir === path ? { id: p.id, name: p.name, dirs } : { ...p, dirs };
		}),
	);
	const ungrouped = [...(over.ungrouped ?? [])];
	if (!wasManual && inGitProject && !ungrouped.includes(path)) ungrouped.push(path);
	return { projects, ungrouped };
}

/** Return same-repository folders `paths` to their automatic git project: clears them from manual projects and `ungrouped`. */
export function rejoinGit(over: ProjectOverrides, paths: readonly string[]): Required<ProjectOverrides> {
	const set = new Set(paths);
	const base = cleanManualProjects(over.projects ?? []);
	const projects = cleanManualProjects(
		base.map((p) => {
			const dirs = p.dirs.filter((d) => !set.has(d));
			return p.workdir && set.has(p.workdir) ? { id: p.id, name: p.name, dirs } : { ...p, dirs };
		}),
	);
	const ungrouped = (over.ungrouped ?? []).filter((d) => !set.has(d));
	return { projects, ungrouped };
}

/** Set (or clear, with null/blank) a hand-made project's main working folder. */
export function setProjectWorkdir(over: ProjectOverrides, id: string, path: string | null): Required<ProjectOverrides> {
	const next = path?.trim() ?? "";
	const base = cleanManualProjects(over.projects ?? []);
	const projects = base.map((p) => {
		if (p.id !== id) return p;
		return next ? { id: p.id, name: p.name, dirs: [...p.dirs], workdir: next } : { id: p.id, name: p.name, dirs: [...p.dirs] };
	});
	return { projects, ungrouped: [...(over.ungrouped ?? [])] };
}

/** Undo a hand-made project: its folders go back to the automatic grouping. */
export function dissolveProject(over: ProjectOverrides, id: string): Required<ProjectOverrides> {
	return { projects: (over.projects ?? []).filter((p) => p.id !== id), ungrouped: [...(over.ungrouped ?? [])] };
}
