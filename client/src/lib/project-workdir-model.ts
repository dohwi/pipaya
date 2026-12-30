import { tilde } from "./format";
import { t } from "./i18n";
import type { DirBlock } from "./nav";
import { manualRoot, projectHomeDir, type ManualProject, type RepoMap } from "./projects";
import type { PaletteItem } from "./store-model";

/** Pure helper: build palette items for choosing a hand-made project's default working folder. */
export function buildProjectWorkdirItems(o: {
	proj: ManualProject;
	visibleDirs: readonly DirBlock[];
	repos: RepoMap;
	wsHome?: string;
	serverRoot?: string;
	dirLabel: (path: string) => string;
}): { home: string; autoHome: string; items: PaletteItem[] } {
	const { proj, visibleDirs, repos, wsHome, serverRoot, dirLabel } = o;
	const root = manualRoot(proj.id);
	const home = projectHomeDir({
		root,
		dirs: visibleDirs,
		repos,
		manualDirs: proj.dirs,
		manualWorkdir: proj.workdir,
		serverRoot,
	});
	const autoHome = projectHomeDir({
		root,
		dirs: visibleDirs,
		repos,
		manualDirs: proj.dirs,
		serverRoot,
	});
	const pretty = (p: string) => tilde(p, wsHome);

	const items: PaletteItem[] = [];
	const paths = new Set([...visibleDirs.map(d => d.path), ...proj.dirs]);
	if (proj.workdir) paths.add(proj.workdir);
	const ordered = paths.delete(home) ? [home, ...paths] : paths;
	for (const p of ordered) {
		const cur = p === home;
		items.push({
			id: `d:${p}`,
			title: dirLabel(p),
			sub: cur ? t("현재 기본 · {path}", { path: pretty(p) }) : pretty(p),
			current: cur,
		});
	}
	return { home, autoHome, items };
}
