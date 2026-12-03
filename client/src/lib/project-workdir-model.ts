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

	const memberPaths: string[] = [];
	for (const d of visibleDirs) if (!memberPaths.includes(d.path)) memberPaths.push(d.path);
	for (const p of proj.dirs) if (!memberPaths.includes(p)) memberPaths.push(p);

	const items: PaletteItem[] = [];
	if (proj.workdir && !memberPaths.includes(proj.workdir)) {
		items.push({
			id: `d:${proj.workdir}`,
			title: dirLabel(proj.workdir),
			sub: t("현재 기본 · {path}", { path: pretty(proj.workdir) }),
			current: true,
		});
	}
	for (const p of memberPaths) {
		const cur = p === home;
		items.push({
			id: `d:${p}`,
			title: dirLabel(p),
			sub: cur ? t("현재 기본 · {path}", { path: pretty(p) }) : pretty(p),
			current: cur,
		});
	}
	items.push({
		id: "__browse__",
		title: t("다른 폴더 선택…"),
		sub: t("서버의 다른 폴더를 찾아서 고릅니다"),
	});
	if (proj.workdir) {
		items.push({
			id: "__reset__",
			title: t("자동 설정으로 되돌리기"),
			sub: autoHome && autoHome !== "." ? pretty(autoHome) : "",
		});
	}
	return { home, autoHome, items };
}
