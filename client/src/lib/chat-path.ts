import { ApiError, errorText } from "./api";
import { copyText } from "./clipboard";
import { openContextMenu, type MenuItem } from "./context-menu";
import { modalCount } from "./dialog";
import { baseName, MAX_FILE_BYTES, previewKind, previewText } from "./files";
import { t } from "./i18n";
import type { PaneCtx } from "./pane";
import type { Point } from "./press-menu";
import { saveFile } from "./save-file";
import { app } from "./store.svelte";
import { absolute, treeLinkPath } from "./tree-actions";
import { workspaceViewer } from "./workspace-viewer.svelte";

/** A second gesture must not open a late menu or take focus back from another conversation. */
let pending: AbortController | undefined;

export async function chatPath(node: HTMLElement, pane: PaneCtx, sid: string, point: Point, menu: boolean) {
	const path = node.dataset.file || node.dataset.wdSrc || "";
	const api = app.api, root = app.memberDir(sid);
	if (!api || !path || !root || pane.server !== app.serverId || pane.readonly) return;
	const current = () => node.isConnected && (node.dataset.file || node.dataset.wdSrc) === path && pane.focused && pane.id === sid
		&& app.activeId === sid && app.api === api && app.memberDir(sid) === root && !app.chatPeek && !modalCount();
	if (!current()) return;
	const rel = treeLinkPath(root, path);
	const name = baseName(path);
	const line = Number(node.dataset.line), endLine = Number(node.dataset.endLine);
	const preview = () => app.openFile(sid, {
		path, name,
		...(Number.isSafeInteger(line) && line >= 1 ? { line } : {}),
		...(Number.isSafeInteger(endLine) && endLine >= line ? { endLine } : {}),
	});
	pending?.abort();
	const ctl = new AbortController();
	pending = ctl;
	const cancel = () => ctl.abort();
	const live = () => !ctl.signal.aborted && current();
	for (const event of ["pointerdown", "keydown", "wheel"]) window.addEventListener(event, cancel, { capture: true, signal: ctl.signal });
	try {
		// Ask only on interaction. The entry route checks the current root and rejects symlinks;
		// only verified live entries have a row in the tree or can go into this pane's composer.
		const info = rel === "" ? { dir: true, size: 0 } : rel === null ? null : await api.workspaceStat(sid, root, rel, ctl.signal).catch(e => {
			// Older servers, archived results and paths outside the tree can still be read by the file viewer.
			if (e instanceof ApiError && (e.status === 400 || e.status === 404)) return null;
			throw e;
		});
		if (!live()) return;
		let folder = info?.dir ?? /[\\/]$/.test(path);
		const reveal = () => {
			if (rel === null) app.toast(t("현재 작업 폴더 안의 폴더만 열 수 있습니다."), "error");
			else if (folder && !workspaceViewer.revealEntry) app.openFile(sid, { path: `${rel}/`, name });
			else if (workspaceViewer.revealEntry) workspaceViewer.revealEntry(rel, folder);
			else app.toast(t("파일 위치를 열 수 없습니다"), "error");
		};
		let readable = !folder && (!info || info.size <= MAX_FILE_BYTES);
		let canPreview = readable && previewKind(name) !== "other";
		// The file route also resolves worktrees and archived text with no workspace stat.
		// Keep probes bounded, and distinguish an unavailable entry from a binary file.
		if (readable && (!info || (!canPreview && info.size))) {
			try {
				const sample = await api.fileSample(sid, path, ctl.signal);
				if (!canPreview && sample) canPreview = await previewText(sample, 1024, true) !== null;
			} catch (e) {
				if (!live()) return;
				if (e instanceof ApiError && e.status === 404 && !info && rel !== null) {
					// A legacy server may have a tree but no entry route. Don't offer a download for a directory.
					const listing = await api.workspaceTree(sid, { dir: rel, includeChanges: false }, ctl.signal);
					if (!live() || listing.workDir !== root || listing.dir !== rel) return;
					if (!(listing.dirExists ?? listing.entries.length)) return app.toast(t("파일이나 폴더를 찾을 수 없습니다"), "error");
					folder = true;
					readable = canPreview = false;
				} else if (e instanceof ApiError && e.status === 413) {
					readable = canPreview = false;
				} else throw e;
			}
		}
		if (!live()) return;
		if (!menu && folder) return reveal();
		if (!menu && canPreview) return preview();
		const items: MenuItem[] = [];
		function add(icon: MenuItem["icon"], label: string, run: () => void | Promise<void>) {
			items.push({ icon, label, title: path, run: () => { if (current()) void run(); } });
		}
		function copy(text: string) {
			return async () => {
				const ok = await copyText(text);
				app.toast(ok ? t("경로를 복사했습니다") : t("복사하지 못했습니다"), ok ? "ok" : "error");
			};
		}
		if (canPreview) add("file", t("미리보기"), preview);
		if (readable) add("download", t("파일 다운로드"), async () => {
			try {
				// Once chosen, the download belongs to the captured file, not the visible pane.
				await saveFile(await api.fetchFile(sid, path), name);
			} catch (e) { app.toast(`${t("저장하지 못했습니다")}: ${errorText(e)}`, "error"); }
		});
		if (rel !== null && folder) add("folder", t("폴더 열기"), reveal);
		if (rel !== null && info) {
			if (!folder && workspaceViewer.revealEntry) add("folder", t("파일 위치 열기"), reveal);
			if (rel && pane.insertPath) add("attach", t("입력창에 넣기"), () => pane.insertPath?.(rel, folder));
			add("link", t("상대 경로 복사"), copy(rel || "."));
			add("copy", t("절대 경로 복사"), copy(absolute(root, rel)));
		} else add("copy", t("경로 복사"), copy(path));
		openContextMenu(point, `chat-path:${sid}:${path}`, items);
	} catch (e) {
		if (live()) app.toast(errorText(e), "error");
	} finally {
		ctl.abort();
		if (pending === ctl) pending = undefined;
	}
}
