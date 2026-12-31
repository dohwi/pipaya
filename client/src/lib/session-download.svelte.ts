import type { Api } from "./api";
import { transferFile } from "./file-download";
import { t } from "./i18n";
import { app } from "./store.svelte";
import { isTauri } from "./tauri";

/** A committed download follows its captured server and path, independent of later pane changes. */
export async function downloadSessionFile(api: Api, sid: string, path: string, name: string) {
	const ctl = new AbortController();
	let percent = $state(0);
	const dismiss = app.feedback.pending(() => t("다운로드 중 · {percent}% · {name}", { percent, name }), () => true, undefined,
		{ label: t("취소"), run: () => ctl.abort() });
	try {
		const saved = await transferFile(api, sid, path, name, ctl.signal, n => percent = n);
		if (saved && isTauri()) app.toast(t("저장했습니다"), "ok");
	} catch (e) {
		if (!ctl.signal.aborted) throw e;
	} finally {
		dismiss();
	}
}
