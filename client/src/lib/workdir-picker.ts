import { app } from "./store.svelte";
import { msg, t } from "./i18n";
import { sessionTitle } from "./session-title";
import { tilde } from "./format";
import { errorText } from "./api";
import { dirSessions, workDir, type DirBlock } from "./nav";
import { asWorkdir } from "./sidebar-model";
import { workdirKey } from "./workdir-path";
import type { PaletteAction, PaletteSpec } from "./store-model";

/** Opening an existing working tree is navigation, not a move of the current conversation. */
export function worktreeOpener(serverId: string, dirs: readonly DirBlock[]) {
	const link = app.links[serverId];
	if (!link?.online) return;
	const session = dirs.flatMap(dirSessions).find(s => dirs.some(d => d.path === workDir(s) || d.path === s.cwd) && link.repos[s.cwd]?.root && link.repos[s.cwd]?.root === link.repos[workDir(s)]?.root);
	if (!session) return;
	const existing = (path: string) => app.dirsByServer[serverId]?.find(d => workdirKey(d.path) === workdirKey(path));
	return () => {
		const spec: PaletteSpec = {
			title: t("워크트리 열기"), empty: msg("선택할 폴더가 없습니다"), loading: true, items: [],
			onpick: async ({ id }) => {
				if (app.links[serverId] !== link || !link.online) return;
				const dir = existing(id);
				if (dir?.tabs.length) return app.openDir(serverId, dir.path);
				// An ordinary new chat may create its working folder. Do not recreate a vanished checkout.
				const server = app.serverId, active = app.activeId;
				try {
					await link.api.listDirs(id);
					if (app.links[serverId] !== link || !link.online || app.serverId !== server || app.activeId !== active || app.palette) return;
					const opened = existing(id);
					if (opened?.tabs.length) return app.openDir(serverId, opened.path);
					app.openIn(serverId, { workdir: asWorkdir(id, link.workspace?.root) });
				} catch (e) { app.toast(errorText(e), "error"); }
			},
		};
		app.sidebar.open = false;
		app.palette = spec;
		void link.api.sessionWorkdirs(session.id).then(({ workdirs }) => {
			if (app.palette !== spec || app.links[serverId] !== link) return;
			const items = workdirs.map(w => {
				const dir = existing(w.path);
				return {
					id: w.path, title: app.sidebar.dirName(serverId, dir?.path ?? w.path) ?? w.branch ?? w.path.split(/[\\/]/).pop() ?? w.path,
					sub: tilde(w.path, link.workspace?.home), current: !!dir && app.serverId === serverId && app.tabDir?.path === dir.path,
					tag: dir?.tabs.length ? undefined : t("새 대화"),
				};
			});
			app.palette = { ...spec, loading: false, items };
		}).catch(e => {
			if (app.palette !== spec) return;
			app.palette = null;
			app.toast(`${t("작업 폴더 목록을 불러오지 못했습니다")}: ${errorText(e)}`, "error");
		});
	};
}

/** Worktree shortcuts plus a server-side folder browser for any other destination. */
export async function chooseWorkdir(x: { id: string; title: string }, serverId?: string | null): Promise<void> {
	const sid = serverId ?? app.serverId;
	const link = sid ? app.links[sid] : null;
	if (!link) return;
	let result: Awaited<ReturnType<typeof link.api.sessionWorkdirs>>;
	try {
		result = await link.api.sessionWorkdirs(x.id);
	} catch (e) {
		app.toast(`${t("작업 폴더 목록을 불러오지 못했습니다")}: ${errorText(e)}`, "error");
		return;
	}
	if (app.links[link.id] !== link) return;
	const { workdirs: list, canMoveHome } = result;
	const home = link.workspace?.home;
	const title = t("'{title}'의 작업 폴더", { title: sessionTitle(x.title) });
	const current = list.find(w => w.current);
	const original = list.find(w => w.home);
	const moved = current && original && current.path !== original.path;
	const move = (path: string) => void app.moveWorkdir(x.id, path, link.id);
	const confirmHome = (destination?: string) => {
		if (!original || !current || app.links[link.id] !== link) return;
		const cwd = original.path, activeDir = moved ? current.path : null;
		app.ui.homeChange = {
			title: sessionTitle(x.title), cwd, activeDir: destination ?? current.path,
			apply: () => {
				if (app.links[link.id] === link) void app.adoptWorkdir(link.id, x.id, cwd, activeDir, destination);
			},
		};
	};
	let spec: PaletteSpec | null = null;
	const browse = () => {
		if (app.links[link.id] !== link) return;
		app.customDirPicker = {
			serverId: link.id, title, initialPath: current?.path,
			confirmLabel: canMoveHome ? t("대화 홈 변경") : t("작업 폴더 옮기기"),
			onpick: path => {
				if (app.links[link.id] !== link) return;
				if (!canMoveHome || path === original?.path) return move(path);
				confirmHome(path);
			},
			onback: spec ? () => (app.palette = spec) : undefined,
		};
	};
	if (list.length < 2) return browse();
	const branch = current && (link.repos[current.path]?.branch ?? current.branch);
	const here = current && [branch, tilde(current.path, home)].filter(Boolean).join(" · ");
	const actions: PaletteAction[] = [{ label: t("다른 폴더 선택"), icon: "folder", run: browse }];
	if (current) actions.push({ label: t("현재 폴더 찾기"), icon: "target", hint: here, revealCurrent: true });
	if (moved) {
		actions.push({ label: t("홈으로 복귀"), icon: "undo", hint: tilde(original.path, home), run: () => {
			if (app.links[link.id] === link) move(original.path);
		} });
		if (canMoveHome !== false) actions.push({
			label: t("홈으로 지정"), icon: "pin", run: () => confirmHome(),
			hint: `${t("현재 폴더를 대화 홈으로 변경")} · ${t("서버 소유자만 변경할 수 있습니다")}`,
		});
	}
	spec = {
		title,
		empty: msg("선택할 폴더가 없습니다"),
		actions,
		items: list.filter(w => !moved || !w.home).map(w => ({
			id: w.path,
			title: (w.current ? branch : w.branch) ?? w.path.split(/[\\/]/).filter(Boolean).pop() ?? w.path,
			sub: tilde(w.path, home),
			tag: w.home ? t("대화 홈") : undefined,
			current: w.current,
		})),
		onpick: (it) => {
			if (app.links[link.id] !== link || it.current) return;
			move(it.id);
		},
	};
	app.palette = spec;
}
