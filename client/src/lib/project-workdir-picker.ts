import { tilde } from "./format";
import { msg, t } from "./i18n";
import type { DirBlock } from "./nav";
import { manualRoot, projectHomeDir } from "./projects";
import { buildProjectWorkdirItems } from "./project-workdir-model";
import { leafName } from "./sidebar-model";
import { app } from "./store.svelte";
import type { PaletteAction, PaletteSpec } from "./store-model";

/** Set a hand-made project's main working folder and notify the user. */
export function setManualProjectWorkdir(serverId: string, projectId: string, path: string | null) {
	const proj = app.sidebar.overrides(serverId).projects?.find((p) => p.id === projectId);
	if (!proj) {
		app.toast(t("프로젝트를 찾을 수 없습니다"), "error");
		return;
	}
	const next = path?.trim() || undefined;
	if ((proj.workdir ?? undefined) === next) return;
	app.sidebar.setProjectWorkdir(serverId, projectId, next ?? null);
	app.toast(
		next ? t("기본 작업 폴더를 변경했습니다") : t("기본 작업 폴더를 자동 설정으로 되돌렸습니다"),
		"ok",
	);
}

/**
 * Open a palette to choose a hand-made project's main working folder (one of its folders, or browse any folder on that
 * server via `DirPicker`), shared by the expanded sidebar and the collapsed rail.
 */
export function pickProjectWorkdir(serverId: string, projectId: string, visibleDirs?: readonly DirBlock[]) {
	const proj = app.sidebar.overrides(serverId).projects?.find((p) => p.id === projectId);
	if (!proj) {
		app.toast(t("프로젝트를 찾을 수 없습니다"), "error");
		return;
	}
	const root = manualRoot(projectId);
	const dirs =
		visibleDirs ??
		(() => {
			const b = (app.blocksByServer[serverId] ?? []).find((x) => x.kind === "project" && x.root === root);
			return b?.kind === "project" ? b.dirs : [];
		})();
	const link = app.links[serverId];
	const repos = link?.repos ?? {};
	const wsHome = link?.workspace?.home;
	const serverRoot = link?.workspace?.root;
	const { autoHome, items } = buildProjectWorkdirItems({
		proj,
		visibleDirs: dirs,
		repos,
		wsHome,
		serverRoot,
		dirLabel: (p) => app.sidebar.dirName(serverId, p) || leafName(p, wsHome),
	});

	const browse = () => {
		const latest = app.sidebar.overrides(serverId).projects?.find((p) => p.id === projectId);
		if (!latest) {
			app.toast(t("프로젝트를 찾을 수 없습니다"), "error");
			return;
		}
		const curHome = projectHomeDir({
			root,
			dirs,
			repos,
			manualDirs: latest.dirs,
			manualWorkdir: latest.workdir,
			serverRoot,
		});
		app.customDirPicker = {
			serverId,
			title: t("'{name}'의 기본 작업 폴더", { name: latest.name }),
			initialPath: curHome,
			confirmLabel: t("기본 작업 폴더로 지정"),
			resetLabel: latest.workdir ? t("자동 설정으로") : undefined,
			onpick: (picked) => setManualProjectWorkdir(serverId, projectId, picked),
			onback: () => (app.palette = spec),
			onreset: latest.workdir ? () => setManualProjectWorkdir(serverId, projectId, null) : undefined,
		};
	};
	const actions: PaletteAction[] = [
		{ label: t("다른 폴더 선택"), icon: "folder", hint: t("서버의 다른 폴더를 찾아서 고릅니다"), run: browse },
	];
	if (proj.workdir) actions.push({
		label: t("자동 설정으로 되돌리기"), icon: "undo", hint: autoHome && autoHome !== "." ? tilde(autoHome, wsHome) : undefined,
		run: () => setManualProjectWorkdir(serverId, projectId, null),
	});
	const spec: PaletteSpec = {
		title: t("'{name}'의 기본 작업 폴더", { name: proj.name }),
		empty: msg("선택할 폴더가 없습니다"),
		actions,
		items,
		onpick: (it) => {
			const latest = app.sidebar.overrides(serverId).projects?.find((p) => p.id === projectId);
			if (!latest) {
				app.toast(t("프로젝트를 찾을 수 없습니다"), "error");
				return;
			}
			if (it.id.startsWith("d:")) {
				const chosen = it.id.slice(2);
				// Picking the current automatic default while no explicit workdir is stored is a no-op (keeps automatic fallback).
				if (!latest.workdir && chosen === autoHome) return;
				setManualProjectWorkdir(serverId, projectId, chosen);
			}
		},
	};
	app.palette = spec;
}
