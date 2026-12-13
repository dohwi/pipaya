import { branchLabel, type RepoMap, type SidebarBlock } from "./projects";
import { leafName, parentPath } from "./sidebar-model";

type Parent = { path: string; above: string };
type Label = {
	parents: Parent[];
	branchNames: string[];
};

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
			const parents = scope.get(label) ?? [];
			if (!parents.length) scope.set(label, parents);
			parents.push({ path, above: parentPath(path, home, label) });
			byPath.set(path, { parents, branchNames: branch ? branchNames : [] });
		}
	}
	return byPath;
}
