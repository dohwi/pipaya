import { branchLabel, manualRoot, type ManualProject, type RepoMap, type SidebarBlock } from "./projects";
import { leafName, parentPath, shortName } from "./sidebar-model";

type Parent = { path: string; above: string };
type Label = {
	parents: Parent[];
	branchNames: string[];
};

function addParent(groups: Map<string, Parent[]>, path: string, home: string | undefined, name: string) {
	const group = groups.get(name) ?? [];
	if (!group.length) groups.set(name, group);
	group.push({ path, above: parentPath(path, home, name) });
	return group;
}

/** Git headers collide only with other Git headers on the same server. Manual names are explicit. */
export function indexProjectLabels(blocks: readonly SidebarBlock[], projects: readonly ManualProject[], home: string | undefined, rename: (root: string) => string | undefined) {
	const byRoot = new Map<string, { name: string; parents: Parent[]; manual?: ManualProject }>();
	for (const manual of projects) {
		const root = manualRoot(manual.id);
		if (!byRoot.has(root)) byRoot.set(root, { name: manual.name, parents: [], manual });
	}
	const groups = new Map<string, Parent[]>();
	for (const block of blocks) {
		if (block.kind !== "project" || block.manual) continue;
		const name = rename(block.root) ?? (block.parent ? leafName : shortName)(block.root, home);
		byRoot.set(block.root, { name, parents: addParent(groups, block.root, home, name) });
	}
	return byRoot;
}

/** Build the collision groups once per server, not once per row. Plain names (including manual
 * projects and renamed worktrees) share a scope. Branch names only collide within one Git project. */
export function indexFolderLabels(blocks: readonly SidebarBlock[], repos: RepoMap, home: string | undefined, rename: (path: string) => string | undefined) {
	const byPath = new Map<string, Label>();
	const plain = new Map<string, Parent[]>();
	for (const block of blocks) {
		const git = block.kind === "project" && !block.manual;
		const branches = new Map<string, Parent[]>();
		const branchNames: string[] = [];
		for (const { path } of block.kind === "dir" ? [block.dir] : block.dirs) {
			const alias = rename(path);
			const repo = git && !alias && repos[path];
			const branch = repo ? branchLabel(path, repo) : null;
			if (branch) branchNames.push(branch.name);
			// A subpath already shows its branch as secondary text instead of its parent.
			if (branch?.sub) {
				byPath.set(path, { parents: [], branchNames });
				continue;
			}
			const label = branch?.name ?? alias ?? leafName(path, home);
			const scope = branch ? branches : plain;
			const parents = addParent(scope, path, home, label);
			byPath.set(path, { parents, branchNames: branch ? branchNames : [] });
		}
	}
	return byPath;
}
