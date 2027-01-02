import { ApiError, errorText, localDiskPath, type EntryInfo } from "./api";
import { copyText } from "./clipboard";
import { openContextMenu, type MenuItem } from "./context-menu";
import { modalCount } from "./dialog";
import { baseName, MAX_FILE_BYTES, PREVIEW_TEXT_LIMIT, previewKind, previewText, type ParsedFileRef } from "./files";
import { t } from "./i18n";
import type { PaneCtx } from "./pane";
import type { Point } from "./press-menu";
import { downloadSessionFile } from "./session-download.svelte";
import { saveFile } from "./save-file";
import { app } from "./store.svelte";
import { isDesktopTauri } from "./tauri";
import { absolute, treeLinkPath } from "./tree-actions";
import { workspaceViewer } from "./workspace-viewer.svelte";

/** A second gesture must not open a late menu or take focus back from another conversation. */
let pending: AbortController | undefined;

type PictureActions = { preview: () => void; save: () => Promise<void> };

export async function chatPath(node: HTMLElement, pane: PaneCtx, sid: string, point: Point, menu: boolean, picture?: PictureActions) {
	const path = node.dataset.file || node.dataset.wdSrc || "";
	if (!path) return;
	const line = Number(node.dataset.line), endLine = Number(node.dataset.endLine);
	return openChatPath({
		path,
		...(Number.isSafeInteger(line) && line >= 1 ? { line } : {}),
		...(Number.isSafeInteger(endLine) && endLine >= line ? { endLine } : {}),
	}, pane, sid, point, menu, () => node.isConnected && (node.dataset.file || node.dataset.wdSrc) === path, picture);
}

/** The transcript and the results list use the same click, size and preview rules. */
export async function openChatPath(ref: ParsedFileRef, pane: PaneCtx, sid: string, point: Point, menu: boolean, attached = () => true, picture?: PictureActions) {
	const { path } = ref;
	const api = app.api, root = app.memberDir(sid);
	if (!api || !path || !root || pane.server !== app.serverId || pane.readonly) return;
	const current = () => attached() && pane.focused && pane.id === sid && app.activeId === sid
		&& app.api === api && app.memberDir(sid) === root && !app.chatPeek && !modalCount();
	if (!current()) return;
	const rel = treeLinkPath(root, path);
	const name = baseName(path);
	const preview = picture?.preview ?? (() => app.openFile(sid, { ...ref, name }));
	const native = () => isDesktopTauri() && app.usingBundledServer;
	pending?.abort();
	const ctl = new AbortController();
	pending = ctl;
	const cancel = () => ctl.abort();
	const live = () => !ctl.signal.aborted && current();
	for (const event of ["pointerdown", "keydown", "wheel"]) window.addEventListener(event, cancel, { capture: true, signal: ctl.signal });
	try {
		// Ask only on interaction. The entry route checks the current root and rejects symlinks;
		// only verified live entries have a row in the tree or support folder export.
		const info: EntryInfo | null = rel === "" ? { dir: true, size: 0, version: "", modified: 0 } : rel === null ? null : await api.workspaceStat(sid, root, rel, ctl.signal).catch(e => {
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
		let diskPath = info && rel !== null && native() ? absolute(root, rel) : undefined;
		let withinPreviewLimit = !folder && (!info || info.size <= MAX_FILE_BYTES);
		let canPreview = withinPreviewLimit && previewKind(name) !== "other";
		// The file route also resolves worktrees and archived text with no workspace stat.
		// Keep probes bounded, and distinguish an unavailable entry from a binary file.
		if (!picture && withinPreviewLimit && (!info || (!canPreview && info.size))) {
			try {
				const sample = await api.fileSample(sid, path, ctl.signal, !canPreview, !info && native());
				if (!info) diskPath = sample.localPath;
				if (sample.tooLarge) withinPreviewLimit = canPreview = false;
				if (!canPreview && sample.blob) canPreview = await previewText(sample.blob, PREVIEW_TEXT_LIMIT, true) !== null;
			} catch (e) {
				if (!live()) return;
				if (e instanceof ApiError && e.status === 404 && !info && rel !== null) {
					// A legacy server may have a tree but no entry route. Don't offer a download for a directory.
					const listing = await api.workspaceTree(sid, { dir: rel, includeChanges: false }, ctl.signal);
					if (!live() || listing.workDir !== root || listing.dir !== rel) return;
					if (!(listing.dirExists ?? listing.entries.length)) return app.toast(t("파일이나 폴더를 찾을 수 없습니다"), "error");
					folder = true;
					withinPreviewLimit = canPreview = false;
				} else throw e;
			}
		}
		if (!live()) return;
		if (!menu && folder && rel !== null) return reveal();
		if (folder && rel === null) app.toast(t("현재 작업 폴더 안의 폴더만 열 수 있습니다."), "error");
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
		if (picture || canPreview) add("file", t("미리보기"), preview);
		if (picture || !folder) add("download", t("파일 다운로드"), async () => {
			try {
				// Once chosen, the download belongs to the captured file, not the visible pane.
				if (picture) await picture.save();
				else await downloadSessionFile(api, sid, path, name);
			} catch (e) { app.toast(`${t("저장하지 못했습니다")}: ${errorText(e)}`, "error"); }
		});
		if (rel !== null && folder) add("folder", t("폴더 열기"), reveal);
		if (folder && rel && info?.zip) add("repo", t("폴더 ZIP 다운로드"), async () => {
			try {
				await saveFile(await api.downloadFolder(sid, root, rel, info.version), `${baseName(rel)}.zip`);
			} catch (e) {
				const reason = e instanceof ApiError && e.status === 413 ? t("ZIP은 파일과 폴더 2,000개, 50 MB까지 지원합니다.")
					: e instanceof ApiError && e.message === "folder export in progress" ? t("다른 폴더를 압축 중입니다. 잠시 후 다시 시도하세요.")
					: e instanceof ApiError && e.status === 409 ? t("폴더가 변경됐거나 압축할 수 없는 항목이 있습니다.") : errorText(e);
				app.toast(reason, "error");
			}
		});
		if (!folder && info && workspaceViewer.revealEntry) add("folder", t("파일 위치 열기"), reveal);
		if (diskPath && localDiskPath(diskPath) && native()) {
			const file = diskPath;
			add("monitor", t("시스템 탐색기에서 보기"), async () => {
				try {
					const { revealItemInDir } = await import("@tauri-apps/plugin-opener");
					if (current() && native()) await revealItemInDir(file);
				} catch { app.toast(t("파일 위치를 열 수 없습니다"), "error"); }
			});
		}
		// For external/archived links keep the supplied path, never invent a workspace-relative row.
		const insert = info ? rel : withinPreviewLimit || (folder && rel === null && localDiskPath(path)) ? path : null;
		if (insert && !/[\x00-\x1f\x7f]/.test(insert) && pane.insertPath) add("attach", t("입력창에 넣기"), () => pane.insertPath?.(insert, folder));
		if (rel !== null && info) {
			add("link", t("상대 경로 복사"), copy(rel || "."));
			add("copy", t("절대 경로 복사"), copy(absolute(root, rel)));
		} else add("copy", localDiskPath(path) ? t("절대 경로 복사") : t("경로 복사"), copy(path));
		openContextMenu(point, `chat-path:${sid}:${path}`, items);
	} catch (e) {
		if (live()) app.toast(errorText(e), "error");
	} finally {
		ctl.abort();
		if (pending === ctl) pending = undefined;
	}
}
