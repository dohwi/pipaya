import { app } from "./store.svelte";
import { msg, t } from "./i18n";
import { tilde } from "./format";
import { errorText } from "./api";

/** Worktree shortcuts plus a server-side folder browser for any other destination. */
export async function chooseWorkdir(x: { id: string; title: string }, serverId?: string | null): Promise<void> {
	const sid = serverId ?? app.serverId;
	const link = sid ? app.links[sid] : null;
	if (!link) return;
	let list: { path: string; branch: string | null; home: boolean; current: boolean }[];
	try {
		list = (await link.api.sessionWorkdirs(x.id)).workdirs;
	} catch (e) {
		app.toast(`${t("작업 폴더 목록을 불러오지 못했습니다")}: ${errorText(e)}`, "error");
		return;
	}
	const home = link.workspace?.home;
	const title = t("'{title}'의 작업 폴더", { title: x.title });
	const move = (path: string) => void app.moveWorkdir(x.id, path, true, link.id);
	const browse = () => {
		app.customDirPicker = {
			serverId: link.id, title, initialPath: list.find(w => w.current)?.path,
			confirmLabel: t("작업 폴더 옮기기"), onpick: move,
		};
	};
	if (list.length < 2) return browse();
	app.palette = {
		title,
		empty: msg("선택할 폴더가 없습니다"),
		items: [...list.map((w) => ({
			id: w.path,
			title: w.branch ?? w.path.split(/[\\/]/).filter(Boolean).pop() ?? w.path,
			sub: tilde(w.path, home),
			tag: w.home ? t("원래 폴더") : undefined,
			current: w.current,
		})), { id: "__browse__", title: t("다른 폴더 선택"), sub: t("서버의 다른 폴더를 찾아서 고릅니다") }],
		onpick: (it) => it.id === "__browse__" ? browse() : move(it.id),
	};
}
