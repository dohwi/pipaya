import { branchLabel, manualRoot, type ManualProject, type RepoMap, type SidebarBlock } from "./projects";
import { leafName, parentPath, shortName } from "./sidebar-model";

type Parent = { path: string; above: string };
type Label = {
	subsection?: { full: string; prefix: string; name: string };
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
		const name = rename(block.root) ?? shortName(block.root, home);
		byRoot.set(block.root, { name, parents: addParent(groups, block.root, home, name) });
	}
	return byRoot;
}

/** Case-fold drive and UNC prefixes, not the displayed relative path. */
function relativeTo(path: string, ancestor: string): string {
	const p = path.replace(/\\/g, "/").replace(/\/+$/, "");
	const raw = ancestor.replace(/\\/g, "/");
	const top = raw.replace(/\/+$/, "");
	if (!top) return raw.startsWith("/") && p.startsWith("/") ? p.replace(/^\/+/, "") : "";
	const fold = /^(?:[a-z]:\/|\/\/)/i.test(p) ? (s: string) => s.toLowerCase() : (s: string) => s;
	return fold(p).startsWith(fold(`${top}/`)) ? p.slice(top.length + 1) : "";
}

/**
 * A folder's label inside a section listed under `ancestor`: its concise path below the top listed ancestor
 * (`/x/lab/icons` under `/x` reads `lab/icons`), so a nested row never repeats the header above it. `alias` renames only
 * the leaf, keeping that relative parent (`lab/Icons`), and is never given the parent twice when it already names the
 * place. A folder outside the ancestor falls back to its alias, else its own last name.
 */
export function subsectionLabel(path: string, ancestor: string, alias?: string): string {
	const name = alias?.trim().replace(/\\/g, "/");
	const rel = relativeTo(path, ancestor);
	if (!rel) return name || leafName(path);
	const cut = rel.lastIndexOf("/");
	const parent = cut < 0 ? "" : rel.slice(0, cut);
	if (!name || name === rel) return rel;
	// the alias already says where it sits (`lab/Icons`): prepending the parent would say it twice
	if (parent && name.startsWith(`${parent}/`)) return name;
	return parent ? `${parent}/${name}` : name;
}

type SectionRow = { path: string; full: string };

/** The leaf and its nearest parent normally suffice. Only expand a shared suffix
 * inside the same section. Exact alias collisions also get their real folder name. */
function indexSection(rows: SectionRow[], byPath: Map<string, Label>) {
	const shortCounts = new Map<string, number>();
	const fullCounts = new Map<string, number>();
	const labels = rows.map(({ path, full }) => {
		const short = full.split("/").slice(-2).join("/");
		shortCounts.set(short, (shortCounts.get(short) ?? 0) + 1);
		fullCounts.set(full, (fullCounts.get(full) ?? 0) + 1);
		return { path, full, short };
	});
	for (const { path, full, short } of labels) {
		const label = shortCounts.get(short) === 1 ? short : full;
		const split = label.endsWith("/") ? 0 : label.lastIndexOf("/") + 1;
		const name = label.slice(split);
		let prefix = label.slice(0, split);
		if (fullCounts.get(full)! > 1 && leafName(path) !== name) prefix += `${leafName(path)} · `;
		byPath.set(path, { parents: [], branchNames: [], subsection: { full, prefix, name } });
	}
}

/** Build the collision groups once per server, not once per row. Plain names (including manual
 * projects and renamed worktrees) share a scope. Branch names only collide within one Git project. */
export function indexFolderLabels(blocks: readonly SidebarBlock[], repos: RepoMap, home: string | undefined, rename: (path: string) => string | undefined) {
	const byPath = new Map<string, Label>();
	const plain = new Map<string, Parent[]>();
	const sections = new Map<string, SectionRow[]>();
	for (const block of blocks) {
		if (block.kind === "dir" && block.section) {
			const path = block.dir.path;
			const rows = sections.get(block.section) ?? [];
			rows.push({ path, full: subsectionLabel(path, block.section, rename(path)) });
			sections.set(block.section, rows);
			continue;
		}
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
	for (const rows of sections.values()) indexSection(rows, byPath);
	return byPath;
}
