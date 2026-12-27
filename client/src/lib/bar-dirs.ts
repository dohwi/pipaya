import type { SidebarBlock } from "./projects";

/**
 * The project whose tabs the tab bar lists (its root), or null for one folder's tabs. A phone lists the whole project the
 * open tab belongs to; on a wider screen the bar is the folders the user picked in the sidebar, else the open folder alone.
 * The picked project wins while it holds `currentPath` (or there is none); `wholeProject` lets the project around the open
 * folder stand in on its own — except an automatic `parent` group, which merges unrelated non-git siblings and so only
 * joins the bar once the user picks it.
 */
export function barProjectRoot(
	blocks: readonly SidebarBlock[],
	currentPath: string | null | undefined,
	pickedRoot: string | null,
	wholeProject: boolean,
): string | null {
	const holds = (b: SidebarBlock) => b.kind === "project" && (!currentPath || b.dirs.some((d) => d.path === currentPath));
	if (pickedRoot) {
		const picked = blocks.find((b) => holds(b) && b.kind === "project" && b.root === pickedRoot);
		if (picked) return pickedRoot;
	}
	if (!wholeProject || !currentPath) return null;
	const around = blocks.find(holds);
	return around?.kind === "project" && !around.parent ? around.root : null;
}
