<script lang="ts">
	import { localizeError } from "../../lib/ko-error";
	import PdfPreview from "../PdfPreview.svelte";
	import AssetPreview from "../AssetPreview.svelte";
	import DOMPurify from "dompurify";
	import { onDestroy, onMount, tick, untrack } from "svelte";
	import { ApiError, errorText } from "../../lib/api";
	import { MAX_CLIPBOARD_FILE_BYTES, copyFile, copyImage, copyText, fileCopyMessage, supportsFileClipboard } from "../../lib/clipboard";
	import { highlightCode, onHighlightReady } from "../../lib/code-highlight";
	import { baseName, parseTable, previewKind, type PreviewKind } from "../../lib/files";
	import { scheduleWrite, unscheduleWrite } from "../../lib/frame";
	import { t, tc } from "../../lib/i18n";
	import { formatCombo } from "../../lib/keys";
	import { fileKeyTarget } from "../../lib/focus-guard";
	import { isPhone, surfaceIn, surfaceOut } from "../../lib/motion";
	import { downloadSessionFile } from "../../lib/session-download.svelte";
	import { attachInlineMediaZoom, type InlineMediaZoom } from "../../lib/media-zoom";
	import { sharedMedia } from "../../lib/media-urls";
	import { app } from "../../lib/store.svelte";
	import { audioPlayer, disposeAudioPlayer } from "../../lib/audio-view";
	import { applyVideoState, disposeVideoPlayer, readVideoState, videoOf, videoPlayer } from "../../lib/video-view";
	import { buildFullFileDiff, canUseWorkingTreeHighlight, formatLineSpec, restoreEol, splitHighlightedHtml, type FullDiffRow } from "../../lib/workspace-edits";
	import { workspaceViewer } from "../../lib/workspace-viewer.svelte";
	import Markdown from "../chat/Markdown.svelte";
	import Button from "../ui/Button.svelte";
	import ConfirmButton from "../ui/ConfirmButton.svelte";
	import DialogFooter from "../ui/DialogFooter.svelte";
	import EmptyState from "../ui/EmptyState.svelte";
	import IconButton from "../ui/IconButton.svelte";
	import Modal from "../ui/Modal.svelte";
	import Notice from "../ui/Notice.svelte";
	import Segmented from "../ui/Segmented.svelte";

	const IMAGE_PREVIEW_MAX = 1600;
	let phone = $state(isPhone());
	$effect(() => {
		if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
		const mq = window.matchMedia("(max-width: 640px)");
		phone = mq.matches;
		const onChange = (e: MediaQueryListEvent) => (phone = e.matches);
		mq.addEventListener("change", onChange);
		return () => mq.removeEventListener("change", onChange);
	});

	const sessionId = $derived(app.current?.id ?? workspaceViewer.sessionId);
	const selectedPath = $derived(workspaceViewer.activeFile ?? workspaceViewer.selectedPath);
	const fileName = $derived(selectedPath ? baseName(selectedPath) : "");
	const selectedChange = $derived(selectedPath ? workspaceViewer.changeFor(selectedPath) : undefined);
	let hunkBusyIndex = $state<number | null>(null);

	async function runHunkAction(index: number, action: "stage" | "unstage" | "revert", patch: string) {
		if (hunkBusyIndex !== null) return;
		hunkBusyIndex = index;
		try {
			const res = await workspaceViewer.applyHunk(action, patch);
			if (res.ok) {
				const msg =
					action === "stage"
						? t("변경 묶음을 스테이지했습니다")
						: action === "unstage"
							? t("변경 묶음 스테이지를 해제했습니다")
							: t("변경 묶음을 되돌렸습니다");
				app.toast(msg, "ok", sessionId ?? undefined);
			} else {
				app.toast(`${t("변경 묶음 작업을 처리하지 못했습니다")}: ${localizeError(res.error)}`, "error", sessionId ?? undefined);
			}
		} finally {
			hunkBusyIndex = null;
		}
	}

	// Only treat `fileData` as valid for the currently active tab (prevents stale content from another tab).
	const currentFileData = $derived(
		workspaceViewer.fileData && workspaceViewer.fileData.path === selectedPath ? workspaceViewer.fileData : null,
	);

	// Syntax highlight readiness tick (re-runs derived highlighting when a lazy grammar finishes loading).
	let hlTick = $state(0);
	onMount(() => onHighlightReady(() => hlTick++));

	// Preview mode for rich text-backed formats (markdown, html, csv/tsv): preview vs source.
	let richPreview = $state(true);

	// Direct inline edit state (triggered by double-clicking code lines or clicking the edit icon).
	let editing = $state(false);
	let editDraft = $state("");
	let editSaving = $state(false);
	let editBase = $state("");
	const draftKey = $derived(workspaceViewer.draftKey);
	$effect(() => {
		const saved = workspaceViewer.drafts.get(draftKey);
		editing = !!saved;
		editDraft = saved?.text ?? "";
		editBase = saved?.base ?? "";
	});
	$effect(() => {
		if (!editing || !draftKey) return;
		if (editDraft === editBase) workspaceViewer.drafts.delete(draftKey);
		else workspaceViewer.drafts.set(draftKey, { base: editBase, text: editDraft });
	});
	let editArea = $state<HTMLTextAreaElement>();
	let editGutter = $state<HTMLElement>();
	$effect(() => {
		workspaceViewer.editingPath = editing ? selectedPath : null;
		return () => { workspaceViewer.editingPath = null; };
	});
	const editDirty = $derived(editing && currentFileData !== null && editDraft !== currentFileData.content);
	const editLineCount = $derived(editing ? (editDraft ? editDraft.split(/\r?\n/).length : 1) : 0);

	// Media / blob preview state (image, pdf, audio, video, html sandbox).
	let mediaUrl = $state<string | null>(null);
	let htmlUrl = $state<string | null>(null);
	let mediaMime = $state("");
	let mediaSize = $state<number | undefined>(undefined);
	let mediaLoading = $state(false);
	let mediaError = $state<string | null>(null);
	let mediaFailed = $state(false);
	let imgDims = $state<{ w: number; h: number } | null>(null);
	let videoHost = $state<HTMLElement>();
	let audioHost = $state<HTMLElement>();
	let saving = $state(false);
	let copied = $state(false);
	let copyingFile = $state(false);
	let copyGen = 0;
	let copiedTimer: ReturnType<typeof setTimeout> | undefined;

	const kind = $derived<PreviewKind>(fileName ? previewKind(fileName, mediaMime) : "text");
	const isMediaKind = $derived(kind === "asset" || kind === "image" || kind === "pdf" || kind === "audio" || kind === "video");
	const hasRichPreview = $derived(kind === "markdown" || kind === "html" || kind === "table");
	const showRichPreview = $derived(
		!editing &&
			hasRichPreview &&
			richPreview &&
			workspaceViewer.viewMode === "file" &&
			!!currentFileData &&
			!currentFileData.binary,
	);
	const canEditText = $derived(
		!isMediaKind && !!currentFileData && !currentFileData.binary && !currentFileData.truncated && !currentFileData.readOnly,
	);


	/** Pinch / Ctrl+wheel zoom of the picture; reset when another file is shown */
	let picStage = $state<HTMLElement>();
	let picImg = $state<HTMLImageElement>();
	let picScale = $state(1);
	let picZoom: InlineMediaZoom | undefined;
	$effect(() => {
		const host = picStage;
		const target = picImg;
		void mediaUrl;
		picScale = 1;
		if (!host || !target) return;
		const z = attachInlineMediaZoom({
			host,
			target,
			ignoreTarget: ".pic-zoom",
			plainWheel: () => true,
			onChange: (s) => (picScale = s.scale),
		});
		picZoom = z;
		return () => {
			z.dispose();
			if (picZoom === z) picZoom = undefined;
			picScale = 1;
		};
	});

	const retiredMediaUrls: string[] = [];
	function retireMediaUrl(url: string) {
		retiredMediaUrls.push(url);
		while (retiredMediaUrls.length > 8) {
			const old = retiredMediaUrls.shift();
			if (old) URL.revokeObjectURL(old);
		}
	}
	function revokeMedia() {
		if (mediaUrl) URL.revokeObjectURL(mediaUrl);
		mediaUrl = null;
		if (htmlUrl) URL.revokeObjectURL(htmlUrl);
		htmlUrl = null;
		while (retiredMediaUrls.length > 0) {
			const old = retiredMediaUrls.shift();
			if (old) URL.revokeObjectURL(old);
		}
	}
	onDestroy(revokeMedia);

	let mediaEtag: string | null = null;
	let loadedMediaTarget = "";

	// Quietly revalidate an open media preview when the user returns to the window after editing the file externally.
	$effect(() => {
		if (typeof window === "undefined" || typeof document === "undefined") return;
		const path = selectedPath;
		const k = path ? previewKind(baseName(path)) : "text";
		if (k !== "asset" && k !== "image" && k !== "pdf" && k !== "audio" && k !== "video") return;
		let lastCheck = 0;
		const trigger = () => {
			if (document.visibilityState === "hidden") return;
			const now = Date.now();
			if (now - lastCheck < 1000) return;
			lastCheck = now;
			workspaceViewer.bumpMediaRefresh();
		};
		const onVisible = () => {
			if (document.visibilityState === "visible") trigger();
		};
		window.addEventListener("focus", trigger);
		document.addEventListener("visibilitychange", onVisible);
		return () => {
			window.removeEventListener("focus", trigger);
			document.removeEventListener("visibilitychange", onVisible);
		};
	});

	// Fetch binary/media blobs (image, pdf, audio, video) through `/sessions/:id/files` with ETag revalidation.
	// Reset before rendering a new selection so its viewer never sees the last file’s URL.
	$effect.pre(() => {
		const path = selectedPath;
		const sid = sessionId;
		const api = app.api;
		// Track refresh ticks so live workspace updates & manual refreshes revalidate the currently open media file.
		void workspaceViewer.mediaRefreshTick;
		const k = path ? previewKind(baseName(path)) : "text";
		const targetKey = path && sid && api ? `${api.baseUrl}\0${sid}\0${path}` : "";
		const isSameTarget = targetKey !== "" && targetKey === loadedMediaTarget;

		if (!isSameTarget) {
			loadedMediaTarget = targetKey;
			mediaEtag = null;
			untrack(revokeMedia);
			mediaMime = "";
			mediaSize = undefined;
			mediaError = null;
			mediaFailed = false;
			copyGen += 1;
			copyingFile = false;
			copied = false;
			clearTimeout(copiedTimer);
			imgDims = null;
			richPreview = k === "markdown" || k === "html" || k === "table";
		}

		if (!path || !sid || !api) {
			mediaLoading = false;
			return;
		}
		if (k !== "asset" && k !== "image" && k !== "pdf" && k !== "audio" && k !== "video") {
			mediaLoading = false;
			return;
		}

		const hasExistingPreview = isSameTarget && untrack(() => mediaUrl !== null);
		const ctl = new AbortController();
		if (!hasExistingPreview) mediaLoading = true;
		api
			.fetchFileChecked(sid, path, ctl.signal, {
				...(k === "image" ? { max: IMAGE_PREVIEW_MAX } : {}),
				ifNoneMatch: hasExistingPreview ? mediaEtag : null,
			})
			.then((res) => {
				if (ctl.signal.aborted) return;
				if (res.status === "not_modified") {
					if (res.etag) mediaEtag = res.etag;
					return;
				}
				const prevUrl = untrack(() => mediaUrl);
				mediaEtag = res.etag;
				mediaMime = res.blob.type;
				mediaSize = k === "image" ? (currentFileData?.size ?? res.blob.size) : res.blob.size;
				mediaError = null;
				mediaFailed = false;
				mediaUrl = URL.createObjectURL(res.blob);
				if (prevUrl) retireMediaUrl(prevUrl);
				if (hasExistingPreview) sharedMedia.invalidateSession(sid);
			})
			.catch((e) => {
				if (ctl.signal.aborted || (e as Error).name === "AbortError") return;
				if (!hasExistingPreview) {
					mediaError = errorText(e);
				} else if (e instanceof ApiError && e.status === 404) {
					mediaEtag = null;
					const prevUrl = untrack(() => mediaUrl);
					mediaUrl = null;
					if (prevUrl) retireMediaUrl(prevUrl);
					mediaError = errorText(e);
				}
			})
			.finally(() => {
				if (!ctl.signal.aborted) mediaLoading = false;
			});
		return () => ctl.abort();
	});

	// Build sandboxed blob URL for HTML preview when file content is loaded.
	$effect(() => {
		if (kind !== "html" || !showRichPreview || !currentFileData?.content) return;
		const blobUrl = URL.createObjectURL(new Blob([currentFileData.content], { type: "text/html;charset=utf-8" }));
		htmlUrl = blobUrl;
		return () => {
			URL.revokeObjectURL(blobUrl);
			if (htmlUrl === blobUrl) htmlUrl = null;
		};
	});

	// Mount Pipaya's audio player (theme-native controls instead of the browser's).
	$effect(() => {
		if (kind !== "audio" || !mediaUrl || mediaFailed || !audioHost) return;
		const player = audioPlayer(mediaUrl, {
			filename: fileName || undefined,
			download: false,
			copy: false,
			onError: () => (mediaFailed = true),
		});
		audioHost.replaceChildren(player);
		return () => disposeAudioPlayer(player);
	});

	// Mount Pipaya's video player (includes mobile fullscreen support).
	$effect(() => {
		if (kind !== "video" || !mediaUrl || mediaFailed || !videoHost) return;
		const src = mediaUrl;
		const name = fileName || undefined;
		const player: HTMLDivElement = videoPlayer(src, {
			filename: name,
			download: false,
			plainWheel: true,
			gestureHost: videoHost.parentElement ?? videoHost,
			mimeType: mediaMime,
			onError: () => (mediaFailed = true),
			onExpand: () =>
				app.openImage([
					{
						kind: "video",
						src,
						mimeType: mediaMime || "video/*",
						name,
						getVideoState: () => {
							const st = readVideoState(player);
							videoOf(player)?.pause();
							return st;
						},
						syncVideoState: (st) => applyVideoState(player, st),
					},
				]),
		});
		videoHost.replaceChildren(player);
		return () => disposeVideoPlayer(player);
	});

	const table = $derived(
		kind === "table" && showRichPreview && currentFileData?.content
			? parseTable(currentFileData.content, /\.tsv$/i.test(fileName) ? "\t" : ",")
			: null,
	);

	const modeOptions = $derived.by(() => {
		if (hasRichPreview) {
			const opts: { id: string; label: string }[] = [
				{ id: "preview", label: kind === "table" ? t("표") : t("미리보기") },
				{ id: "source", label: t("원본") },
			];
			if (selectedChange) opts.push({ id: "diff", label: t("변경 비교") });
			return opts;
		}
		if (selectedChange) {
			return [
				{ id: "file", label: t("파일") },
				{ id: "diff", label: t("변경 비교") },
			];
		}
		return [];
	});

	const activeModeId = $derived.by(() => {
		if (workspaceViewer.viewMode === "diff" && selectedChange) return "diff";
		if (hasRichPreview) return richPreview ? "preview" : "source";
		return "file";
	});

	function onModeChange(id: string) {
		editing = false;
		if (id === "diff") {
			workspaceViewer.viewMode = "diff";
			if (selectedPath) void workspaceViewer.loadDiff(selectedPath);
		} else if (id === "preview") {
			workspaceViewer.viewMode = "file";
			richPreview = true;
		} else if (id === "source") {
			workspaceViewer.viewMode = "file";
			richPreview = false;
		} else {
			workspaceViewer.viewMode = "file";
		}
	}

	const fileExt = $derived.by(() => {
		const p = selectedPath ?? "";
		const base = p.split("/").pop() ?? "";
		const i = base.lastIndexOf(".");
		return i > 0 ? base.slice(i + 1).toLowerCase() : base.toLowerCase();
	});

	const rawLines = $derived.by(() => {
		const content = currentFileData?.content ?? "";
		return content ? content.split(/\r?\n/) : [];
	});

	const MAX_HIGHLIGHT_LINES = 4000;

	/** Highlight a multi-line code block in a single hljs + DOMPurify pass and split into balanced per-line HTML. */
	function highlightBlockLines(text: string, ext: string): string[] | null {
		if (!text) return [];
		const res = highlightCode(text, ext);
		if (!res || res === "wait") return null;
		const clean = DOMPurify.sanitize(res, { ALLOWED_TAGS: ["span"], ALLOWED_ATTR: ["class"] });
		return splitHighlightedHtml(clean);
	}

	const highlightedLines = $derived.by<string[] | null>(() => {
		void hlTick;
		if (workspaceViewer.viewMode === "diff" && selectedChange) return null;
		const content = currentFileData?.content ?? "";
		if (!content || rawLines.length > MAX_HIGHLIGHT_LINES) return null;
		return highlightBlockLines(content, fileExt);
	});

	// Full-file inline diff: merges changed hunks into the complete file so changed files always show full context.
	const fullDiffRows = $derived.by<FullDiffRow[]>(() => {
		if (workspaceViewer.viewMode !== "diff" || !selectedChange) return [];
		const diff = workspaceViewer.diffData;
		if (!diff || diff.binary || diff.path !== selectedPath) return [];
		// Staged diff compares HEAD vs index; do not mix working-tree content into staged hunks.
		const content = diff.scope === "staged" ? null : currentFileData && !currentFileData.binary ? currentFileData.content : null;
		return buildFullFileDiff(content, diff.hunks);
	});

	const highlightedDiffLines = $derived.by<string[] | null>(() => {
		void hlTick;
		if (workspaceViewer.viewMode !== "diff" || !selectedChange) return null;
		if (fullDiffRows.length === 0 || fullDiffRows.length > MAX_HIGHLIGHT_LINES) return null;

		const content = canUseWorkingTreeHighlight(workspaceViewer.diffData, currentFileData);
		const fileHl = content ? highlightBlockLines(content, fileExt) : null;
		if (content && !fileHl) return null;

		// Batch-highlight deleted (or fallback non-file) lines in a single hljs + DOMPurify pass.
		const extraIdx: number[] = [];
		const extraLines: string[] = [];
		for (let i = 0; i < fullDiffRows.length; i++) {
			const r = fullDiffRows[i]!;
			const fromFile = fileHl && r.type !== "del" && r.newLine !== null && r.newLine >= 1 && r.newLine <= fileHl.length;
			if (!fromFile) {
				extraIdx.push(i);
				extraLines.push(r.text);
			}
		}
		const extraHl = extraLines.length > 0 ? highlightBlockLines(extraLines.join("\n"), fileExt) : [];
		if (extraLines.length > 0 && !extraHl) return null;

		const out: string[] = new Array(fullDiffRows.length);
		let ei = 0;
		for (let i = 0; i < fullDiffRows.length; i++) {
			const r = fullDiffRows[i]!;
			if (fileHl && r.type !== "del" && r.newLine !== null && r.newLine >= 1 && r.newLine <= fileHl.length) {
				out[i] = fileHl[r.newLine - 1] ?? "";
			} else {
				out[i] = extraHl?.[ei++] ?? "";
			}
		}
		return out;
	});

	const changeAnchors = $derived.by<number[]>(() => {
		const out: number[] = [];
		for (let i = 0; i < fullDiffRows.length; i++) {
			if (fullDiffRows[i]?.changeStart) out.push(i);
		}
		return out;
	});

	let scrollHost = $state<HTMLElement>();
	let activeChangeIdx = $state(0);
	let lastAutoScrollKey = "";

	function jumpToChange(idx: number) {
		if (changeAnchors.length === 0 || !scrollHost) return;
		const wrapped = ((idx % changeAnchors.length) + changeAnchors.length) % changeAnchors.length;
		activeChangeIdx = wrapped;
		const rowIdx = changeAnchors[wrapped]!;
		const el = scrollHost.querySelector<HTMLElement>(`[data-drow="${rowIdx}"]`);
		el?.scrollIntoView({ block: "center", behavior: "smooth" });
	}

	// Automatically scroll to the first changed line once when opening a changed file in full-file diff mode.
	$effect(() => {
		const path = selectedPath;
		const isDiff = workspaceViewer.viewMode === "diff" && !!selectedChange;
		const first = changeAnchors[0];
		const host = scrollHost;
		if (!isDiff || !path || first === undefined || !host) return;
		const key = `${path}:${fullDiffRows.length}:${first}`;
		if (lastAutoScrollKey === key) return;
		lastAutoScrollKey = key;
		activeChangeIdx = 0;
		requestAnimationFrame(() => {
			host.querySelector<HTMLElement>(`[data-drow="${first}"]`)?.scrollIntoView({ block: "center" });
		});
	});

	// --- Direct double-click editing ---
	function startEdit(focusLine?: number) {
		if (!canEditText || !currentFileData) return;
		clearSelection();
		editBase = editDraft = currentFileData.content;
		editing = true;
		requestAnimationFrame(() => {
			const ta = editArea;
			if (!ta) return;
			ta.focus();
			if (focusLine && focusLine > 1) {
				const lines = editDraft.split(/\r?\n/);
				let offset = 0;
				for (let i = 0; i < Math.min(focusLine - 1, lines.length); i++) {
					offset += (lines[i]?.length ?? 0) + 1;
				}
				ta.setSelectionRange(offset, offset);
				ta.scrollTop = Math.max(0, (focusLine - 6) * parseFloat(getComputedStyle(ta).lineHeight));
				if (editGutter) editGutter.scrollTop = ta.scrollTop;
			}
		});
	}

	function finishEdit() {
		// The previous scroller was unmounted. Return to its replacement before focus rescue
		// falls back to the adjacent chat, unless focus moved elsewhere during a save.
		const active = document.activeElement;
		const restore = fileKeyTarget(active) === "viewer" || active?.closest('[data-part="header.file-tools"]');
		editing = false;
		if (restore) void tick().then(() => {
			if (document.activeElement === document.body) scrollHost?.focus({ preventScroll: true });
		});
	}

	function cancelEdit() {
		workspaceViewer.drafts.delete(draftKey);
		finishEdit();
		editDraft = "";
	}

	async function commitEdit() {
		if (!editing || !selectedPath || editSaving) return;
		if (!canEditText || currentFileData?.content !== editBase) {
			app.toast(t("파일이 변경되었습니다. 새로고침 후 다시 시도하세요."), "error", sessionId ?? undefined);
			return;
		}
		const key = draftKey;
		const text = editDraft;
		editSaving = true;
		try {
			const res = await workspaceViewer.saveFile(selectedPath, restoreEol(editBase, text));
			if (res.ok) {
				if (workspaceViewer.drafts.get(key)?.text === text) workspaceViewer.drafts.delete(key);
				if (key !== draftKey || editDraft !== text) return;
				finishEdit();
				app.toast(t("저장했습니다"), "ok", sessionId ?? undefined);
			} else {
				app.toast(`${t("저장하지 못했습니다")}: ${localizeError(res.error)}`, "error", sessionId ?? undefined);
			}
		} finally {
			editSaving = false;
		}
	}

	function onEditorKey(e: KeyboardEvent) {
		if (e.isComposing || e.keyCode === 229) return;
		if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
			e.preventDefault();
			void commitEdit();
			return;
		}
		if (e.key === "Escape") {
			e.preventDefault();
			cancelEdit();
			return;
		}
		if (e.key === "Tab" && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && editArea && !editSaving) {
			e.preventDefault();
			const start = editArea.selectionStart;
			const end = editArea.selectionEnd;
			// The offsets count the textarea's text, where every line break is one character.
			const shown = editArea.value;
			editDraft = `${shown.slice(0, start)}\t${shown.slice(end)}`;
			requestAnimationFrame(() => {
				editArea?.setSelectionRange(start + 1, start + 1);
			});
		}
	}

	// --- Multi-line / range / Ctrl-click / text-drag selection + Floating comment popover ---
	type CommentSelection =
		| { kind: "file"; path: string }
		| { kind: "lines"; mode: "file" | "diff"; path: string; indices: number[]; anchorIdx: number };

	let selection = $state<CommentSelection | null>(null);
	/** True when the floating popover is expanded to full comment box; false shows compact floating action pill after text drag. */
	let popoverOpen = $state(false);
	let popoverPos = $state<{ top: number; left: number }>({ top: 120, left: 24 });
	let draggingRange = $state(false);
	let dragBaseIndices = $state<number[]>([]);
	let commentText = $state("");
	let sending = $state(false);
	let popoverEl = $state<HTMLElement>();
	let draggingPopover = $state(false);
	let stopPopoverDrag: (() => void) | null = null;

	function startPopoverDrag(e: PointerEvent) {
		if (e.button !== 0 || !popoverEl) return;
		const target = e.target as HTMLElement | null;
		if (target?.closest("button, textarea, input")) return;
		e.preventDefault();
		stopPopoverDrag?.();
		draggingPopover = true;
		const rect = popoverEl.getBoundingClientRect();
		const offsetX = e.clientX - rect.left;
		const offsetY = e.clientY - rect.top;
		const w = popoverEl.offsetWidth || rect.width;
		const h = popoverEl.offsetHeight || rect.height;
		const margin = 8;
		const dragKey = {};
		let pending: { x: number; y: number } | null = null;
		const apply = (pt: { x: number; y: number }) => {
			const left = Math.max(margin, Math.min(pt.x - offsetX, window.innerWidth - w - margin));
			const top = Math.max(margin, Math.min(pt.y - offsetY, window.innerHeight - h - margin));
			popoverPos = { top: Math.round(top), left: Math.round(left) };
		};
		const onMove = (ev: PointerEvent) => {
			pending = { x: ev.clientX, y: ev.clientY };
			scheduleWrite(dragKey, () => {
				if (!pending) return;
				const pt = pending;
				pending = null;
				apply(pt);
			});
		};
		const cleanup = (flush: boolean) => {
			unscheduleWrite(dragKey);
			if (flush && pending) {
				const pt = pending;
				pending = null;
				apply(pt);
			} else {
				pending = null;
			}
			draggingPopover = false;
			window.removeEventListener("pointermove", onMove);
			window.removeEventListener("pointerup", onUp);
			window.removeEventListener("pointercancel", onCancel);
			if (stopPopoverDrag === abort) stopPopoverDrag = null;
		};
		const onUp = () => cleanup(true);
		const onCancel = () => cleanup(false);
		const abort = () => cleanup(false);
		stopPopoverDrag = abort;
		window.addEventListener("pointermove", onMove);
		window.addEventListener("pointerup", onUp);
		window.addEventListener("pointercancel", onCancel);
	}

	function clearSelection() {
		selection = null;
		popoverOpen = false;
		draggingRange = false;
		dragBaseIndices = [];
		commentText = "";
	}

	/** Place the floating popover/pill right below an anchor rect, clamped safely within the viewport. */
	function positionBelow(rect: DOMRect, estimatedW = 480, estimatedH = 190, align: "left" | "right" = "left") {
		if (typeof window === "undefined") return;
		const margin = 12;
		const vw = window.innerWidth;
		const vh = window.innerHeight;
		const width = Math.min(estimatedW, vw - margin * 2);
		const rawLeft = align === "right" ? rect.right - width : rect.left;
		const left = Math.max(margin, Math.min(rawLeft, vw - width - margin));
		let top = rect.bottom + 8;
		if (top + estimatedH > vh - margin) {
			top = Math.max(margin, rect.top - estimatedH - 8);
		}
		popoverPos = { top: Math.round(top), left: Math.round(left) };
	}

	function positionBelowRow(mode: "file" | "diff", idx: number) {
		const attr = mode === "diff" ? `[data-drow="${idx}"]` : `[data-frow="${idx}"]`;
		const row = scrollHost?.querySelector<HTMLElement>(attr);
		if (!row) return;
		const rect = row.getBoundingClientRect();
		const paneRect = scrollHost?.getBoundingClientRect();
		const anchorLeft = Math.max(paneRect ? paneRect.left + 64 : rect.left + 64, 24);
		positionBelow(new DOMRect(anchorLeft, rect.top, rect.width, rect.height), 480, 196);
	}

	const selectedIndexSet = $derived.by(() => {
		if (!selection || selection.kind !== "lines") return new Set<number>();
		return new Set(selection.indices);
	});

	const selectedLineInfo = $derived.by(() => {
		if (!selection || selection.kind !== "lines") return null;
		const sorted = [...new Set(selection.indices)].sort((a, b) => a - b);
		if (sorted.length === 0) return null;
		if (selection.mode === "file") {
			const lineNums = sorted.map((i) => i + 1);
			const lines = sorted.map((i) => rawLines[i] ?? "");
			return {
				mode: "file" as const,
				path: selection.path,
				sorted,
				lineNums,
				spec: formatLineSpec(lineNums),
				lines,
				contiguous: sorted[sorted.length - 1]! - sorted[0]! + 1 === sorted.length,
			};
		}
		const rows = sorted.map((i) => fullDiffRows[i]).filter((r): r is FullDiffRow => !!r);
		if (rows.length === 0) return null;
		const lineNums = rows.map((r) => r.newLine ?? r.oldLine ?? 1);
		return {
			mode: "diff" as const,
			path: selection.path,
			sorted,
			lineNums,
			spec: formatLineSpec(lineNums),
			lines: rows.map((r) => r.text),
			contiguous: sorted[sorted.length - 1]! - sorted[0]! + 1 === sorted.length,
		};
	});

	// Reset selection when switching files or view modes.
	$effect(() => {
		void selectedPath;
		void activeModeId;
		clearSelection();
	});

	// Finish drag-selection on window pointerup and float the comment popover right below the end line.
	$effect(() => {
		if (!draggingRange) return;
		const onUp = () => {
			draggingRange = false;
			if (selection?.kind === "lines" && selection.indices.length > 0) {
				const last = Math.max(...selection.indices);
				popoverOpen = true;
				positionBelowRow(selection.mode, last);
				requestAnimationFrame(() => {
					popoverEl?.querySelector<HTMLTextAreaElement>("textarea.cta")?.focus();
				});
			}
		};
		window.addEventListener("pointerup", onUp);
		window.addEventListener("pointercancel", onUp);
		return () => {
			window.removeEventListener("pointerup", onUp);
			window.removeEventListener("pointercancel", onUp);
		};
	});

	// Close floating popover when clicking outside (desktop only; phone uses Modal whose scrim owns outside-click).
	$effect(() => {
		if (!selection || phone) return;
		const onDocDown = (e: PointerEvent) => {
			const target = e.target as HTMLElement | null;
			if (!target) return;
			if (popoverEl?.contains(target)) return;
			if (target.closest(".lnbtn, [data-file-comment-btn]")) return;
			if (draggingRange) return;
			clearSelection();
		};
		window.addEventListener("pointerdown", onDocDown);
		return () => window.removeEventListener("pointerdown", onDocDown);
	});

	function rangeArray(a: number, b: number): number[] {
		const s = Math.min(a, b);
		const e = Math.max(a, b);
		const out: number[] = [];
		for (let i = s; i <= e; i++) out.push(i);
		return out;
	}

	function onLinePointerDown(e: PointerEvent, mode: "file" | "diff", idx: number) {
		if (e.button !== 0 || !selectedPath) return;
		e.preventDefault();
		const cur = selection?.kind === "lines" && selection.mode === mode && selection.path === selectedPath ? selection : null;

		// Ctrl/Cmd + Click: toggle individual non-contiguous lines into/out of the selection!
		if (e.ctrlKey || e.metaKey) {
			const prev = cur ? cur.indices : [];
			const next = prev.includes(idx) ? prev.filter((i) => i !== idx) : [...prev, idx].sort((a, b) => a - b);
			if (next.length === 0) {
				clearSelection();
				return;
			}
			selection = { kind: "lines", mode, path: selectedPath, indices: next, anchorIdx: idx };
			popoverOpen = true;
			positionBelowRow(mode, idx);
			requestAnimationFrame(() => popoverEl?.querySelector<HTMLTextAreaElement>("textarea.cta")?.focus());
			return;
		}

		// Shift + Click: extend range from anchor line to clicked line!
		if (e.shiftKey && cur) {
			const next = rangeArray(cur.anchorIdx, idx);
			selection = { ...cur, indices: next };
			popoverOpen = true;
			positionBelowRow(mode, Math.max(cur.anchorIdx, idx));
			requestAnimationFrame(() => popoverEl?.querySelector<HTMLTextAreaElement>("textarea.cta")?.focus());
			return;
		}

		// Plain click on the exact same single selected line toggles closed.
		if (cur && cur.indices.length === 1 && cur.indices[0] === idx) {
			clearSelection();
			return;
		}

		selection = { kind: "lines", mode, path: selectedPath, indices: [idx], anchorIdx: idx };
		commentText = "";
		popoverOpen = false;
		dragBaseIndices = [];
		draggingRange = true;
	}

	function onLinePointerEnter(mode: "file" | "diff", idx: number) {
		if (!draggingRange || !selection || selection.kind !== "lines" || selection.mode !== mode) return;
		const next = [...new Set([...dragBaseIndices, ...rangeArray(selection.anchorIdx, idx)])].sort((a, b) => a - b);
		selection = { ...selection, indices: next };
	}

	function onLineKeyClick(e: KeyboardEvent, mode: "file" | "diff", idx: number) {
		if (e.key !== "Enter" && e.key !== " ") return;
		if (!selectedPath) return;
		e.preventDefault();
		const cur = selection?.kind === "lines" && selection.mode === mode && selection.path === selectedPath ? selection : null;
		if (e.shiftKey && cur) {
			selection = { ...cur, indices: rangeArray(cur.anchorIdx, idx) };
		} else {
			selection = { kind: "lines", mode, path: selectedPath, indices: [idx], anchorIdx: idx };
			commentText = "";
		}
		popoverOpen = true;
		positionBelowRow(mode, idx);
		requestAnimationFrame(() => popoverEl?.querySelector<HTMLTextAreaElement>("textarea.cta")?.focus());
	}

	function toggleFileComment(e: MouseEvent) {
		if (!selectedPath) return;
		if (selection?.kind === "file" && selection.path === selectedPath) {
			clearSelection();
			return;
		}
		selection = { kind: "file", path: selectedPath };
		commentText = "";
		popoverOpen = true;
		const btn = e.currentTarget as HTMLElement | null;
		if (btn) positionBelow(btn.getBoundingClientRect(), 480, 186, "right");
		requestAnimationFrame(() => popoverEl?.querySelector<HTMLTextAreaElement>("textarea.cta")?.focus());
	}

	const commentParts = $derived.by<{ path: string; suffix: string }>(() => {
		if (!selection) return { path: "", suffix: "" };
		if (selection.kind === "file") return { path: selection.path, suffix: "" };
		if (!selectedLineInfo) return { path: selection.path, suffix: "" };
		const count = selectedLineInfo.sorted.length;
		if (count === 1) return { path: selectedLineInfo.path, suffix: `:${selectedLineInfo.spec}` };
		return { path: selectedLineInfo.path, suffix: `:${selectedLineInfo.spec} (${t("{n}줄", { n: count })})` };
	});

	function formatCommentText(note: string): string {
		const trimmed = note.trim();
		if (!selection) return trimmed;
		if (selection.kind === "file") {
			const ref = `\`${selection.path}\``;
			return trimmed ? `${ref} — ${trimmed}` : `${ref} `;
		}
		if (!selectedLineInfo) return trimmed;

		if (selectedLineInfo.sorted.length === 1) {
			const ref = `\`${selectedLineInfo.path}:${selectedLineInfo.spec}\``;
			const snippet = (selectedLineInfo.lines[0] ?? "").trim().slice(0, 140);
			const code = snippet ? ` (\`${snippet.replace(/`/g, "'")}\`)` : "";
			return trimmed ? `${ref}${code} — ${trimmed}` : `${ref}${code} `;
		}

		const count = selectedLineInfo.sorted.length;
		const loc = `\`${selectedLineInfo.path}:${selectedLineInfo.spec}\``;
		const joined = selectedLineInfo.lines.join("\n").trimEnd();
		const head = trimmed ? `${loc} — ${trimmed}` : `${loc} (${t("{n}줄", { n: count })})`;
		if (joined && selectedLineInfo.lines.length <= 12 && joined.length <= 700 && !joined.includes("```")) {
			return `${head}\n\`\`\`${fileExt}\n${joined}\n\`\`\``;
		}
		return trimmed ? `${loc} (${t("{n}줄", { n: count })}) — ${trimmed}` : `${loc} `;
	}

	function insertToComposer() {
		if (!selection || !sessionId) return;
		const formatted = formatCommentText(commentText);
		app.insertText = { paneId: sessionId, text: formatted };
		clearSelection();
		// Switch back from the file tab to the chat tab and focus its composer.
		if (!workspaceViewer.splitEdge) workspaceViewer.deactivateFile();
		app.toast(t("입력창에 추가했습니다"), "ok", sessionId);
		requestAnimationFrame(() => {
			requestAnimationFrame(() => {
				const pane = document.querySelector(`[data-pane="${CSS.escape(sessionId)}"]`);
				const el = pane?.querySelector<HTMLElement>("[data-composer]");
				if (el) {
					el.focus();
					if (el instanceof HTMLTextAreaElement) el.setSelectionRange(el.value.length, el.value.length);
				}
			});
		});
	}

	async function sendNow() {
		if (sending || !selection || !sessionId || !commentText.trim()) return;
		const target = sessionId, picked = selection, note = commentText;
		sending = true;
		try {
			const formatted = formatCommentText(note);
			const sent = app.running[target] ? await app.queue(formatted, [], target) : await app.send(formatted, [], target);
			if (sent && target === sessionId && picked === selection && note === commentText) clearSelection();
		} finally {
			sending = false;
		}
	}

	function dismissComment() {
		const opener = selection?.kind === "lines" ? scrollHost?.querySelector<HTMLButtonElement>(".row.picked .lnbtn") : null;
		clearSelection();
		if (!phone) (opener ?? scrollHost)?.focus({ preventScroll: true });
	}

	function onCommentKey(e: KeyboardEvent) {
		if (e.isComposing || e.keyCode === 229) return;
		if (e.key === "Escape") {
			e.preventDefault();
			dismissComment();
		} else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
			e.preventDefault();
			if (commentText.trim()) void sendNow();
			else insertToComposer();
		} else if (e.key === "Enter" && !e.shiftKey) {
			e.preventDefault();
			insertToComposer();
		}
	}

	const canCopyText = $derived(!!currentFileData && !currentFileData.binary && !isMediaKind);
	const canCopyCurrentFile = $derived(
		canCopyText ||
			(!!selectedPath && kind === "image" && !mediaFailed && !!mediaUrl && !mediaLoading && !mediaError) ||
			(!!selectedPath && kind !== "image" && supportsFileClipboard() && (isMediaKind ? !!mediaUrl && !mediaLoading && !mediaError : !!currentFileData?.binary)),
	);

	function flashCopied() {
		copied = true;
		clearTimeout(copiedTimer);
		copiedTimer = setTimeout(() => (copied = false), 1400);
	}

	async function copyFileText() {
		if (copyingFile) return;
		if (canCopyText) {
			const txt = currentFileData?.content;
			if (!txt) return;
			if (await copyText(txt)) flashCopied();
			return;
		}
		const path = selectedPath;
		const sid = sessionId;
		const api = app.api;
		if (!path || !sid || !api) return;
		const knownSize = isMediaKind ? mediaSize : currentFileData?.size;
		if (kind !== "image" && knownSize !== undefined && knownSize > MAX_CLIPBOARD_FILE_BYTES) {
			app.toast(fileCopyMessage("too_large").text, "error", sid);
			return;
		}
		const gen = ++copyGen;
		copyingFile = true;
		try {
			if (kind === "image") {
				let src: Blob | string | null = mediaUrl;
				try {
					src = await api.fetchFile(sid, path);
				} catch {
					/* fall back to preview blob */
				}
				if (gen !== copyGen || selectedPath !== path) return;
				if (src && (await copyImage(src))) {
					flashCopied();
					app.toast(t("이미지를 복사했습니다"), "ok", sid);
				} else {
					app.toast(t("복사하지 못했습니다"), "error", sid);
				}
				return;
			}
			const source: Blob | string = isMediaKind && mediaUrl ? mediaUrl : await api.fetchFile(sid, path);
			if (gen !== copyGen || selectedPath !== path) return;
			const res = await copyFile(source, fileName || baseName(path), { knownSize });
			if (gen !== copyGen || selectedPath !== path) return;
			const msg = fileCopyMessage(res);
			if (res === "ok") flashCopied();
			app.toast(msg.text, msg.ok ? "ok" : "error", sid);
		} catch {
			if (gen === copyGen && selectedPath === path) app.toast(t("복사하지 못했습니다"), "error", sid);
		} finally {
			if (gen === copyGen) copyingFile = false;
		}
	}

	/** the viewer opens on the preview (or cached full-res) and swaps in the revalidated full-resolution file; its save writes the original under the file's name */
	function openViewer() {
		const path = selectedPath;
		const sid = sessionId;
		const api = app.api;
		if (!mediaUrl) return;
		const fullKey = path && sid && api ? `${api.baseUrl}\0${sid}\0image-full\0${path}` : "";
		const cachedFull = fullKey ? sharedMedia.peek(fullKey) : null;
		app.openImage([
			{
				src: cachedFull ?? mediaUrl,
				mimeType: mediaMime || "image/png",
				name: fileName || undefined,
				...(path && sid && api
					? {
							loadFull: (signal?: AbortSignal) =>
								sharedMedia.revalidate(
									fullKey,
									(s, etag) => api.fetchFileChecked(sid, path, s, { ifNoneMatch: etag }),
									signal,
									{ minIntervalMs: 0 },
								),
						}
					: {}),
			},
		]);
	}

	async function downloadCurrentFile() {
		const path = selectedPath;
		const sid = sessionId;
		const api = app.api;
		if (!path || !sid || !api || saving) return;
		saving = true;
		try {
			await downloadSessionFile(api, sid, path, fileName || baseName(path));
		} catch (e) {
			app.toast(`${t("저장하지 못했습니다")}: ${errorText(e)}`, "error");
		} finally {
			saving = false;
		}
	}

	const displaySize = $derived(mediaSize ?? currentFileData?.size);

	// Publish file controls & metadata to the topmost Header bar so desktop needs zero extra nav rows.
	$effect(() => {
		const path = selectedPath;
		if (!path) {
			workspaceViewer.paneControl = null;
			return;
		}
		workspaceViewer.paneControl = {
			path,
			size: displaySize,
			imgDims,
			editing,
			editDirty,
			editSaving,
			canEdit: canEditText,
			canCopy: canCopyCurrentFile,
			copied,
			saving,
			fileCommentOpen: selection?.kind === "file",
			modeOptions,
			activeModeId,
			showChangeNav: workspaceViewer.viewMode === "diff" && !!selectedChange && changeAnchors.length > 1,
			changeCount: changeAnchors.length,
			activeChangeIdx,
			onModeChange,
			onStartEdit: () => startEdit(),
			onCommitEdit: () => void commitEdit(),
			onCancelEdit: cancelEdit,
			onToggleFileComment: toggleFileComment,
			onCopy: () => void copyFileText(),
			onDownload: () => void downloadCurrentFile(),
			onJumpChange: jumpToChange,
		};
	});

	onDestroy(() => {
		stopPopoverDrag?.();
		clearTimeout(copiedTimer);
		workspaceViewer.paneControl = null;
	});
	const hideMbarForBinary = $derived(
		!isMediaKind &&
			Boolean(currentFileData?.binary) &&
			!editing &&
			modeOptions.length === 0 &&
			!(workspaceViewer.viewMode === "diff" && selectedChange && changeAnchors.length > 1),
	);
</script>

<section class="fpane" data-part="workspace-file-pane" aria-label={selectedPath ?? t("파일 뷰어")}>
	{#if selectedPath}
		<!-- Compact action strip shown on phones (<=640px) and narrow panes; omitted for standalone binary cards whose buttons already cover every action -->
		{#if !hideMbarForBinary || workspaceViewer.splitEdge}
		<div class="mbar" class:docked={!!workspaceViewer.splitEdge}>
			{#if workspaceViewer.splitEdge}
				<div class="split-title">
					<span class="split-name" data-tip={selectedPath}>{fileName}</span>
					<IconButton icon="x" size="sm" label={t("닫기")} tip disabled={editing} onclick={() => workspaceViewer.deactivateFile()} />
				</div>
			{/if}
			{#if editing}
				<div class="mtools">
					<Button size="sm" variant="primary" disabled={editSaving} onclick={() => void commitEdit()}>
						{t("저장")}
					</Button>
					<Button size="sm" variant="default" disabled={editSaving} onclick={cancelEdit}>
						{t("취소")}
					</Button>
				</div>
			{:else}
				{#if modeOptions.length > 0}
					<div class="mleft">
						<Segmented
							label={t("보기 모드")}
							options={modeOptions}
							value={activeModeId}
							size="toolbar"
							full={false}
							onchange={onModeChange}
						/>
						{#if workspaceViewer.viewMode === "diff" && selectedChange && changeAnchors.length > 1}
							<div class="cnav">
								<IconButton icon="arrow-up" size="sm" label={t("이전 변경")} tip onclick={() => jumpToChange(activeChangeIdx - 1)} />
								<span class="cidx mono">{activeChangeIdx + 1}/{changeAnchors.length}</span>
								<IconButton icon="arrow-down" size="sm" label={t("다음 변경")} tip onclick={() => jumpToChange(activeChangeIdx + 1)} />
							</div>
						{/if}
					</div>
				{/if}
				<div class="fact">
					{#if canEditText}
						<IconButton
							icon="pencil"
							size="sm"
							label={t("직접 수정 (더블클릭)")}
							tip
							onclick={() => startEdit()}
						/>
					{/if}
					<span data-file-comment-btn="true">
						<IconButton
							icon="chat"
							size="sm"
							label={t("이 파일에 코멘트")}
							tip
							class={{ on: selection?.kind === "file" }}
							onclick={toggleFileComment}
						/>
					</span>
					{#if canCopyCurrentFile}
						<IconButton
							icon={copied ? "check" : "copy"}
							size="sm"
							label={canCopyText ? t("복사") : kind === "image" ? t("이미지 복사") : t("파일 복사")}
							tip
							disabled={copyingFile}
							onclick={copyFileText}
						/>
					{/if}
					<IconButton icon="download" size="sm" label={t("저장")} tip disabled={saving} onclick={downloadCurrentFile} />
				</div>
			{/if}
		</div>
		{/if}

		{#if editing}
			<div class="editor-wrap">
				<div class="egutter mono" bind:this={editGutter} aria-hidden="true">
					{#each Array(editLineCount) as _, i (i)}
						<div class="eln">{i + 1}</div>
					{/each}
				</div>
				<textarea
					class="earea mono"
					bind:this={editArea}
					bind:value={editDraft}
					readonly={editSaving}
					spellcheck="false"
					onkeydown={onEditorKey}
					onscroll={() => {
						if (editGutter && editArea) editGutter.scrollTop = editArea.scrollTop;
					}}
					aria-label={selectedPath}
				></textarea>
			</div>
		{:else}
			<!-- Return focus to the scroller after a keyboard-opened dialog, including from plain text. -->
			<div class="cscroll" tabindex="-1" bind:this={scrollHost} class:media-bg={isMediaKind || showRichPreview || Boolean(currentFileData?.binary)}>
				{#if workspaceViewer.viewMode === "diff" && selectedChange}
					{#if (workspaceViewer.fileLoading && !currentFileData) || !workspaceViewer.diffData}
						<div class="stage"><EmptyState tone="plain" loading compact>{t("Diff를 불러오는 중…")}</EmptyState></div>
					{:else if workspaceViewer.diffData.binary}
						<div class="stage"><EmptyState tone="plain" compact>{t("바이너리 파일은 Diff로 표시할 수 없습니다.")}</EmptyState></div>
					{:else if fullDiffRows.length === 0}
						<div class="stage"><EmptyState tone="plain" compact>{t("표시할 변경 라인이 없습니다.")}</EmptyState></div>
					{:else}
						{#if workspaceViewer.diffData.isRepo && !workspaceViewer.diffData.untracked && (workspaceViewer.diffData.hasStaged || workspaceViewer.diffData.scope === "staged")}
							<div class="diff-scope-bar">
								<Segmented
									size="sm"
									full={false}
									label={t("Diff 범위")}
									value={workspaceViewer.diffScope ?? workspaceViewer.diffData.scope ?? "unstaged"}
									onchange={(v) => {
										if (hunkBusyIndex !== null) return;
										void workspaceViewer.setDiffScope(v as "unstaged" | "staged");
									}}
									options={[
										{ id: "unstaged", label: tc("diff", "스테이지 전") },
										{ id: "staged", label: t("스테이지됨") },
									]}
								/>
							</div>
						{/if}
						{#if currentFileData?.truncated}
							<div class="trunc">{t("파일이 커서 앞부분만 표시합니다 (읽기 전용).")}</div>
						{/if}
						<div class="lines mono" class:selecting={draggingRange}>
							{#each fullDiffRows as dl, idx (idx)}
								{@const html = highlightedDiffLines?.[idx]}
								{@const inRange = selection?.kind === "lines" && selection.mode === "diff" && selectedIndexSet.has(idx)}
								{@const ln = dl.newLine ?? dl.oldLine ?? idx + 1}
								{#if dl.hunkStart}
									{@const hunkIdx = dl.hunkStart.index}
									{@const hunkObj = workspaceViewer.diffData.hunks[hunkIdx]}
									{@const canAct = !!(
										workspaceViewer.diffData.isRepo &&
										!workspaceViewer.diffData.untracked &&
										!workspaceViewer.diffData.binary &&
										!workspaceViewer.diffData.structural &&
										!workspaceViewer.diffData.truncated &&
										hunkObj?.patch
									)}
									<div class="hunk-bar" data-hunk-index={hunkIdx}>
										<span class="hunk-hdr">{dl.hunkStart.header}</span>
										{#if canAct && hunkObj?.patch}
											{#key hunkObj.patch}
												<div class="hunk-acts">
													{#if workspaceViewer.diffData.scope === "staged"}
														<Button
															size="sm"
															variant="ghost"
															class="hunk-btn"
															disabled={hunkBusyIndex !== null}
															onclick={() => void runHunkAction(hunkIdx, "unstage", hunkObj.patch!)}
														>
															{t("스테이지 해제")}
														</Button>
													{:else}
														<Button
															size="sm"
															variant="ghost"
															class="hunk-btn"
															disabled={hunkBusyIndex !== null}
															onclick={() => void runHunkAction(hunkIdx, "stage", hunkObj.patch!)}
														>
															{t("스테이지")}
														</Button>
														<ConfirmButton
															size="sm"
															class="hunk-btn hunk-revert"
															confirmLabel={tc("hunk", "되돌리기 확인")}
															disabled={hunkBusyIndex !== null}
															onconfirm={() => void runHunkAction(hunkIdx, "revert", hunkObj.patch!)}
														>
															{tc("hunk", "되돌리기")}
														</ConfirmButton>
													{/if}
												</div>
											{/key}
										{/if}
									</div>
								{/if}
								<!-- svelte-ignore a11y_no_static_element_interactions -->
								<div
									class="row d-{dl.type}"
									class:picked={inRange}
									data-drow={idx}
									data-change-start={dl.changeStart ? "true" : undefined}
									onpointerenter={() => onLinePointerEnter("diff", idx)}
									ondblclick={() => canEditText && startEdit(ln)}
								>
									<button
										type="button"
										class="lnbtn diff-ln"
										aria-label={t("{line}번 줄에 코멘트 달기", { line: ln })}
										data-tip={t("{line}번 줄에 코멘트 달기", { line: ln })}
										onpointerdown={(e) => onLinePointerDown(e, "diff", idx)}
										onkeydown={(e) => onLineKeyClick(e, "diff", idx)}
									>
										<span class="lplus" aria-hidden="true">+</span>
										<span class="dln">{dl.oldLine ?? ""}</span>
										<span class="dln">{dl.newLine ?? ""}</span>
									</button>
									<span class="dsig" aria-hidden="true">{dl.type === "add" ? "+" : dl.type === "del" ? "-" : " "}</span>
									{#if html}
										<span class="txt">{@html html}</span>
									{:else}
										<span class="txt">{dl.text}</span>
									{/if}
								</div>
							{/each}
						</div>
					{/if}
				{:else if isMediaKind}
					{#if mediaLoading}
						<div class="stage"><EmptyState tone="plain" loading compact>{t("파일을 불러오는 중…")}</EmptyState></div>
					{:else if mediaError}
						<div class="stage"><Notice tone="danger" size="sm" onretry={() => workspaceViewer.bumpMediaRefresh()}>{mediaError}</Notice></div>
					{:else if kind === "asset" && mediaUrl}
						<div class="stage">{#key mediaUrl}<AssetPreview url={mediaUrl} name={fileName} />{/key}</div>
					{:else if kind === "image" && mediaFailed}
						<div class="stage"><EmptyState tone="plain" compact>{t("미리보기를 표시할 수 없습니다. 저장해서 열어 보세요.")}</EmptyState></div>
					{:else if kind === "image" && mediaUrl}
						<div class="stage">
							<div class="pic-stage" bind:this={picStage}>
							<button
								type="button"
								class="pic"
								onclick={openViewer}
								aria-label={t("이미지 크게 보기")}
							>
								<img
									bind:this={picImg}
									src={mediaUrl}
									onerror={() => (mediaFailed = true)}
									alt={fileName}
									draggable="false"
									onload={(e) => {
										const el = e.currentTarget as HTMLImageElement;
										if (el.naturalWidth && el.naturalHeight) imgDims = { w: el.naturalWidth, h: el.naturalHeight };
									}}
								/>
							</button>
							{#if picScale > 1}
								<button type="button" class="pic-zoom tap" onclick={() => picZoom?.reset()} aria-label={t("원래 크기로")} data-tip={t("맞춤")}>{Math.round(picScale * 100)}%</button>
							{/if}
							</div>
						</div>
					{:else if kind === "pdf" && mediaUrl}
						{#key mediaUrl}<PdfPreview url={mediaUrl} name={fileName} mime={mediaMime} />{/key}
					{:else if (kind === "audio" || kind === "video") && mediaFailed}
						<div class="stage">
							<EmptyState tone="plain" compact>{t("재생할 수 없는 파일입니다. 파일이 깨졌거나 이 기기가 지원하지 않는 코덱일 수 있습니다. 저장해서 열어 보세요.")}</EmptyState>
						</div>
					{:else if kind === "audio" && mediaUrl}
						<div class="stage">
							<div class="audiohost" bind:this={audioHost}></div>
						</div>
					{:else if kind === "video" && mediaUrl}
						<div class="stage video">
							<div class="videohost" bind:this={videoHost}></div>
						</div>
					{/if}
				{:else if workspaceViewer.fileLoading && !currentFileData}
					<div class="stage"><EmptyState tone="plain" loading compact>{t("파일을 불러오는 중…")}</EmptyState></div>
				{:else if workspaceViewer.fileError}
					<div class="stage">
						<Notice tone="danger" size="sm" onretry={() => selectedPath && workspaceViewer.loadFile(selectedPath)}>
							{workspaceViewer.fileError}
						</Notice>
					</div>
				{:else if currentFileData?.binary}
					<div class="stage">
						<div class="bcard">
							<span class="binary-note">{t("미리볼 수 없는 형식입니다. 저장해서 열어 보세요.")}</span>
							<div class="bact">
								<Button size="sm" variant="primary" disabled={saving} onclick={downloadCurrentFile}>{t("저장")}</Button>
								{#if canCopyCurrentFile}
									<Button size="sm" variant="default" disabled={copyingFile} onclick={copyFileText}>{copied ? t("복사됨") : t("복사")}</Button>
								{/if}
								<span data-file-comment-btn="true">
									<Button size="sm" variant="default" onclick={toggleFileComment}>{t("이 파일에 코멘트")}</Button>
								</span>
							</div>
						</div>
					</div>
				{:else if currentFileData?.content === "" && !currentFileData.truncated}
					<div class="stage"><EmptyState tone="plain" compact>{t("빈 파일입니다")}</EmptyState></div>
				{:else if currentFileData}
					{#if currentFileData.truncated}
						<div class="trunc">{t("파일이 커서 앞부분만 표시합니다 (읽기 전용).")}</div>
					{/if}
					{#if kind === "markdown" && showRichPreview}
						<div class="md-wrap">
							<Markdown text={currentFileData.content} sessionId={sessionId ?? undefined} />
						</div>
					{:else if kind === "html" && showRichPreview && htmlUrl}
						<!-- fully sandboxed: no scripts, no same-origin, no forms, no navigation -->
						<iframe class="html" src={htmlUrl} sandbox="" referrerpolicy="no-referrer" title="" aria-label={fileName}></iframe>
					{:else if table}
						<div class="tablewrap">
							<table>
								<tbody>
									{#each table.rows as r, ri (ri)}
										<tr>
											{#each r as c, ci (ci)}
												{#if ri === 0}<th>{c}</th>{:else}<td>{c}</td>{/if}
											{/each}
										</tr>
									{/each}
								</tbody>
							</table>
						</div>
					{:else}
						<div class="lines mono" class:selecting={draggingRange}>
							{#each rawLines as line, idx (idx)}
								{@const ln = idx + 1}
								{@const html = highlightedLines?.[idx]}
								{@const inRange = selection?.kind === "lines" && selection.mode === "file" && selectedIndexSet.has(idx)}
								<!-- svelte-ignore a11y_no_static_element_interactions -->
								<div
									class="row"
									class:picked={inRange}
									data-frow={idx}
									onpointerenter={() => onLinePointerEnter("file", idx)}
									ondblclick={() => canEditText && startEdit(ln)}
								>
									<button
										type="button"
										class="lnbtn"
										aria-label={t("{line}번 줄에 코멘트 달기", { line: ln })}
										data-tip={t("{line}번 줄에 코멘트 달기", { line: ln })}
										onpointerdown={(e) => onLinePointerDown(e, "file", idx)}
										onkeydown={(e) => onLineKeyClick(e, "file", idx)}
									>
										<span class="lnum">{ln}</span>
										<span class="lplus" aria-hidden="true">+</span>
									</button>
									{#if html}
										<span class="txt">{@html html}</span>
									{:else}
										<span class="txt">{line}</span>
									{/if}
								</div>
							{/each}
						</div>
					{/if}
				{/if}
			</div>
		{/if}
	{/if}

	<!-- Comment surface: shared Modal bottom sheet on phones (<=640px), draggable popover anchored to line/button on desktop -->
	{#if selection && popoverOpen && !editing}
		{@const commentHeading = selection.kind === "lines" ? t("선택한 줄에 코멘트") : t("이 파일에 코멘트")}
		{#if phone}
			<Modal
				sheet
				safeArea
				compact
				portal
				width="m"
				layer={1}
				title={commentHeading}
				sub="{commentParts.path}{commentParts.suffix}"
				subMono
				onclose={clearSelection}
			>
				<div class="sheet-body">
					<textarea
						class="field sheet-ta"
						rows="3"
						bind:value={commentText}
						onkeydown={onCommentKey}
						aria-label={commentHeading}
						placeholder={t("수정 요청을 적어 주세요. 비우면 위치만 넣습니다.")}
					></textarea>
				</div>
				<DialogFooter fill>
					<Button variant="primary" onclick={insertToComposer}>{t("입력창에 넣기")}</Button>
					<Button variant="default" disabled={sending || !commentText.trim()} onclick={sendNow}>{t("바로 보내기")}</Button>
				</DialogFooter>
			</Modal>
		{:else}
			<div
				class="float-pop"
				class:moving={draggingPopover}
				bind:this={popoverEl}
				style:top="{popoverPos.top}px"
				style:left="{popoverPos.left}px"
				role="dialog"
				tabindex="-1"
				onkeydown={(e) => { if (e.key === "Escape" && !e.defaultPrevented) onCommentKey(e); }}
				aria-label={commentHeading}
				in:surfaceIn={{ y: 6 }}
				out:surfaceOut={{ y: 6 }}
			>
				<div class="fcard">
					<!-- svelte-ignore a11y_no_static_element_interactions -->
					<div class="chead" onpointerdown={startPopoverDrag} data-tip={t("드래그하여 이동")}>
						<span class="cgrip" aria-hidden="true">
							<svg viewBox="0 0 10 14" fill="currentColor">
								<circle cx="2.5" cy="3" r="1.2" /><circle cx="7.5" cy="3" r="1.2" />
								<circle cx="2.5" cy="7" r="1.2" /><circle cx="7.5" cy="7" r="1.2" />
								<circle cx="2.5" cy="11" r="1.2" /><circle cx="7.5" cy="11" r="1.2" />
							</svg>
						</span>
						<span class="cloc mono" data-tip="{commentParts.path}{commentParts.suffix}">
							<span class="cpath">{commentParts.path}</span>{#if commentParts.suffix}<span class="clines">{commentParts.suffix}</span>{/if}
						</span>
						<IconButton icon="x" size="sm" label={t("닫기")} tip onclick={dismissComment} />
					</div>
					<!-- svelte-ignore a11y_autofocus -->
					<textarea
						class="cta"
						rows="2"
						autofocus
						bind:value={commentText}
						onkeydown={onCommentKey}
						aria-label={commentHeading}
						placeholder={t("수정 요청을 적어 주세요. 비우면 위치만 넣습니다.")}
					></textarea>
					<div class="cfoot">
						<div class="cact">
							<Button size="sm" variant="primary" onclick={insertToComposer}>{t("입력창에 넣기")}</Button>
							<Button size="sm" variant="default" disabled={sending || !commentText.trim()} onclick={sendNow}>{t("바로 보내기")}</Button>
						</div>
						<span class="chint">
							{selection.kind === "lines"
								? t("Shift·{mod}+클릭·드래그로 다중 선택", { mod: formatCombo("Mod") })
								: t("Enter 입력창에 넣기 · {key} 바로 보내기", { key: formatCombo("Mod+Enter") })}
						</span>
					</div>
				</div>
			</div>
		{/if}
	{/if}
</section>

<style>
	.fpane {
		position: relative;
		flex: 1;
		min-width: 0;
		min-height: 0;
		display: flex;
		flex-direction: column;
		background: var(--bg);
		container: file-pane / inline-size;
	}
	.mbar {
		display: none;
		flex: none;
		flex-wrap: wrap;
		align-items: center;
		gap: 4px 8px;
		padding: 4px 12px;
		min-height: 40px;
		border-bottom: 1px solid var(--border);
		background: var(--bg-side);
	}
	@media (max-width: 640px) {
		.mbar {
			display: flex;
		}
	}
	.split-title {
		display: flex;
		align-items: center;
		gap: 4px;
		flex: 1 1 96px;
		min-width: 0;
	}
	.split-name {
		flex: 1;
		line-height: 20px;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-size: var(--fs-sm);
	}
	.mbar.docked,
	:global(main.narrow-main) .mbar {
		display: flex;
	}
	.mleft { flex-wrap: wrap; }
	.mleft,
	.mtools {
		display: inline-flex;
		align-items: center;
		gap: 8px;
		min-width: 0;
	}
	.fact {
		margin-left: auto;
		display: inline-flex;
		align-items: center;
		gap: 4px;
		flex: none;
	}
	@container file-pane (max-width: 380px) {
		.split-title { flex-basis: 100%; }
		.split-title :global(.iconbtn) { margin-right: -8px; /* align with the download glyph below */ }
		.mleft { flex: 1 1 auto; }
	}
	@container file-pane (max-width: 300px) {
		.mleft, .mtools { flex: 1 1 100%; flex-wrap: wrap; }
		.mleft :global(.seg) { width: 100%; grid-auto-columns: minmax(0, 1fr); }
		.mleft :global(.seg > button) { white-space: normal; padding-inline: 4px; height: auto; min-height: 32px; overflow-wrap: anywhere; }
		.fact { gap: 0; }
	}
	/* Pull only the final action button's 8px right inset outside the 12px gutter; `>` prevents matching nested wrapper spans like `[data-file-comment-btn]` */
	.mbar .fact > :global(.iconbtn:last-child) {
		margin-right: -8px;
	}
	.mbar :global(.iconbtn:focus-visible) {
		outline-offset: -2px;
	}
	.cnav {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		flex: none;
	}
	.cidx {
		font-size: var(--fs-2xs);
		color: var(--text-faint);
		line-height: 16px;
	}
	.cscroll {
		flex: 1;
		min-height: 0;
		overflow: auto;
		background: var(--bg-code);
	}
	.cscroll.media-bg {
		background: var(--bg);
	}
	.trunc {
		padding: 8px 12px;
		font-size: var(--fs-xs);
		line-height: 20px;
		color: var(--warn);
		background: var(--warn-soft);
		border-bottom: 1px solid var(--border);
	}
	.diff-scope-bar {
		display: flex;
		align-items: center;
		padding: 8px 12px;
		border-bottom: 1px solid var(--border);
		background: var(--bg-side);
	}
	.hunk-bar {
		display: flex;
		align-items: center;
		gap: 8px;
		flex-wrap: wrap;
		min-height: 28px;
		padding: 0 12px;
		border-top: 1px solid var(--border);
		border-bottom: 1px solid var(--border);
		background: var(--bg-side);
		font-family: var(--mono);
		font-size: var(--fs-xs);
		line-height: 20px;
		color: var(--text-faint);
	}
	.hunk-hdr {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-variant-numeric: tabular-nums;
	}
	.hunk-acts {
		margin-left: auto;
		display: inline-flex;
		align-items: center;
		gap: 4px;
		flex: none;
		font-family: var(--font);
	}
	.hunk-acts :global(.hunk-btn) {
		height: 24px;
		min-height: 24px;
		padding: 0 8px;
		font-size: var(--fs-xs);
		line-height: 20px;
		border-color: transparent;
		background: transparent;
		color: var(--text-dim);
	}
	.hunk-acts :global(.hunk-btn:disabled) {
		color: var(--disabled-fg);
	}
	@media (hover: hover) {
		.hunk-acts :global(.hunk-btn:hover:not(:disabled)) {
			background: var(--bg-hover);
			color: var(--text);
		}
		.hunk-acts :global(.hunk-revert:hover:not(:disabled)) {
			background: var(--danger-soft);
			color: var(--danger);
		}
	}
	.hunk-acts :global(.hunk-revert.armed) {
		background: var(--danger-soft);
		color: var(--danger);
	}

	/* Direct inline editor */
	.editor-wrap {
		flex: 1;
		min-height: 0;
		display: flex;
		background: var(--bg-code);
	}
	.egutter {
		flex: none;
		width: 56px; /* same number column in read and edit mode */
		padding: 8px 8px 8px 4px;
		overflow: hidden;
		text-align: right;
		font-size: var(--fs-xs);
		line-height: 20px;
		color: var(--text-faint);
		background: var(--bg-side);
		border-right: 1px solid var(--border);
		user-select: none;
	}
	.eln {
		line-height: 20px;
	}
	.earea {
		flex: 1;
		min-width: 0;
		min-height: 0;
		padding: 8px 12px 8px 4px; /* code starts after the same 4px gap in both modes */
		border: 0;
		resize: none;
		background: transparent;
		color: var(--text);
		font-size: var(--fs-xs);
		line-height: 20px;
		tab-size: 4;
		white-space: pre;
		overflow: auto;
	}

	.earea:focus-visible, .lnbtn:focus-visible {
		outline-offset: -2px; /* stay inside the scrolling code surface */
	}
	.lines {
		padding: 8px 0;
		font-size: var(--fs-xs);
		line-height: 20px;
	}
	.lines.selecting {
		user-select: none;
		-webkit-user-select: none;
	}
	.row {
		display: flex;
		align-items: stretch;
		min-width: max-content;
		line-height: 20px;
		content-visibility: auto;
		contain-intrinsic-size: auto 20px;
	}
	@media (hover: hover) {
		.row:hover {
			background: var(--bg-hover);
		}
	}
	.row.picked {
		background: var(--accent-soft);
		box-shadow: inset 2px 0 0 var(--accent);
	}
	.row.d-add {
		background: var(--ok-soft);
	}
	.row.d-del {
		background: var(--danger-soft);
	}
	.row.d-add.picked,
	.row.d-del.picked {
		background: var(--accent-soft);
		box-shadow: inset 2px 0 0 var(--accent);
	}
	.lnbtn {
		position: relative;
		width: 56px;
		padding: 0 8px 0 16px;
		border: 0;
		border-right: 1px solid var(--border);
		background: transparent;
		color: var(--text-faint);
		font: inherit;
		text-align: right;
		cursor: pointer;
		flex: none;
		user-select: none;
		line-height: 20px;
	}
	@media (hover: hover) {
		.lnbtn:hover {
			background: var(--bg-active);
			color: var(--text);
		}
	}
	.lnbtn.diff-ln {
		width: 88px;
		display: inline-flex;
		align-items: center;
		justify-content: flex-end;
		gap: 4px;
		padding: 0 8px 0 16px;
	}
	.dln {
		width: 30px;
		text-align: right;
		flex: none;
	}
	.dsig {
		width: 16px;
		text-align: center;
		flex: none;
		user-select: none;
		color: var(--text-faint);
		line-height: 20px;
	}
	.row.d-add .dsig {
		color: var(--ok);
	}
	.row.d-del .dsig {
		color: var(--danger);
	}
	.lplus {
		position: absolute;
		left: 4px;
		top: 0;
		color: var(--accent);
		font-weight: 700;
		opacity: 0;
	}
	@media (hover: hover) {
		.row:hover .lplus,
		.lnbtn:hover .lplus {
			opacity: 1;
		}
	}
	.lnbtn:focus-visible .lplus,
	.row.picked .lplus {
		opacity: 1;
	}
	.txt {
		padding: 0 12px 0 4px;
		white-space: pre;
		color: var(--text);
		line-height: 20px;
	}
	/* A narrow split should still show the whole change without panning past the line numbers. */
	@container file-pane (max-width: 560px) {
		.row { min-width: 0; align-items: flex-start; contain-intrinsic-size: auto 24px; }
		.txt { min-width: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
		.lnbtn, .egutter { width: 44px; padding-left: 4px; }
		.row, .lnbtn, .dsig, .txt { line-height: 24px; }
		.lines { font-size: var(--fs-sm); }
		.lnbtn.diff-ln { width: 76px; padding: 0 4px; }
		.hunk-acts { flex-wrap: wrap; min-width: 0; max-width: 100%; }
		.hunk-acts :global(.hunk-btn) { min-height: 32px; }
	}

	/* Reuse app syntax palette tokens from Markdown.svelte */
	.txt :global(:is(.hljs-keyword, .hljs-doctag, .hljs-template-tag, .hljs-template-variable, .hljs-type, .hljs-variable.language_, .hljs-meta .hljs-keyword)) {
		color: var(--syn-keyword);
	}
	.txt :global(:is(.hljs-title, .hljs-title.class_, .hljs-title.function_)) {
		color: var(--syn-title);
	}
	.txt :global(:is(.hljs-attr, .hljs-attribute, .hljs-literal, .hljs-meta, .hljs-number, .hljs-operator, .hljs-variable, .hljs-selector-attr, .hljs-selector-class, .hljs-selector-id, .hljs-section)) {
		color: var(--syn-number);
	}
	.txt :global(:is(.hljs-string, .hljs-regexp, .hljs-meta .hljs-string)) {
		color: var(--syn-string);
	}
	.txt :global(:is(.hljs-built_in, .hljs-symbol)) {
		color: var(--syn-builtin);
	}
	.txt :global(:is(.hljs-comment, .hljs-code, .hljs-formula)) {
		color: var(--syn-comment);
	}
	.txt :global(:is(.hljs-name, .hljs-quote, .hljs-selector-tag, .hljs-selector-pseudo, .hljs-addition)) {
		color: var(--syn-name);
	}
	.txt :global(:is(.hljs-bullet, .hljs-link)) {
		color: var(--syn-bullet);
	}
	.txt :global(.hljs-deletion) {
		color: var(--syn-keyword);
	}

	/* Rich media, document, binary card, and loading/error/empty stage: optical center (2:3 vertical split so items sit slightly above geometric midpoint and never jump between loading and loaded) */
	.stage {
		min-height: 100%;
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		grid-template-rows: minmax(0, 2fr) auto minmax(0, 3fr);
		justify-items: center;
		padding: 24px;
	}
	.stage > :global(*) {
		grid-row: 2;
	}
	.stage > :global(.es.card),
	.stage > :global(.notice) {
		width: 100%;
		max-width: 420px;
	}
	.pic-stage {
		position: relative;
		display: grid;
		place-items: center;
		width: fit-content;
		min-width: min(88px, 100%); /* gives the .pic-zoom reset badge room on tiny icons/images */
		min-height: 44px;
		max-width: 100%;
		overflow: hidden;
		border-radius: var(--radius);
		touch-action: pan-x pan-y; /* 1x: one finger scrolls, two fingers pinch (lib/media-zoom.ts) */
	}
	.pic-stage :global(img) {
		transform-origin: center center;
		will-change: transform;
	}
	.pic-stage :global(img.snap) {
		transition: transform var(--motion-fast) var(--ease);
	}
	.pic-stage :global(img.zoomed) {
		cursor: grab;
	}
	@media (prefers-reduced-motion: reduce) {
		.pic-stage :global(img.snap) {
			transition: none;
		}
	}
	.pic {
		display: inline-flex;
		padding: 0;
		border: 1px solid var(--border);
		border-radius: var(--radius);
		background: var(--bg-side);
		overflow: hidden;
		cursor: zoom-in;
		max-width: 100%;
	}
	.pic-stage:has(.pic:focus-visible) {
		outline: 2px solid var(--accent);
		outline-offset: 2px;
	}
	.pic:focus-visible { outline: none; /* the clipping stage draws the ring */ }
	.pic img {
		display: block;
		max-width: 100%;
		max-height: calc(var(--dvh) - 180px);
		object-fit: contain;
		user-select: none;
		-webkit-user-drag: none;
	}
	.html {
		display: block;
		width: 100%;
		height: 100%;
		min-height: min(480px, 100%);
		border: 0;
		background: #fff;
	}
	.audiohost {
		width: min(520px, 100%);
	}
	.audiohost :global(.wd-audio-wrap) {
		margin: 0;
	}
	.stage.video { touch-action: none; overflow: hidden; }
	.videohost {
		display: grid;
		justify-items: center;
		width: min(960px, 100%);
	}
	.videohost :global(.wd-video) {
		max-width: 100%;
		max-height: calc(var(--dvh) - 180px);
	}
	.md-wrap {
		max-width: 820px;
		margin: 0 auto;
		padding: 24px 24px 32px;
	}
	.tablewrap {
		padding: 12px 16px;
		overflow: auto;
	}
	.tablewrap table {
		border-collapse: collapse;
		font-size: var(--fs-xs);
		line-height: 20px;
	}
	.tablewrap th,
	.tablewrap td {
		padding: 4px 12px;
		border: 1px solid var(--border);
		text-align: left;
		white-space: nowrap;
	}
	.tablewrap th {
		background: var(--bg-side);
		font-weight: 600;
	}
	.bcard {
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 4px;
		text-align: center;
	}
	.binary-note {
		font-size: var(--fs-sm);
		line-height: 20px;
		color: var(--text-dim);
	}
	.bact {
		display: flex;
		flex-wrap: wrap;
		justify-content: center;
		gap: 8px;
		padding-top: 8px;
	}

	/* Floating comment popover (desktop) & Modal bottom sheet body (phones) */
	.float-pop {
		position: fixed;
		z-index: var(--z-popover);
		width: min(var(--modal-w-m), calc(var(--vw) - 24px));
		border-radius: var(--radius);
		border: 1px solid var(--border-strong);
		background: var(--bg-elev);
		box-shadow: var(--shadow-overlay);
	}
	.float-pop.moving {
		user-select: none;
		-webkit-user-select: none;
	}
	.fcard {
		display: flex;
		flex-direction: column;
		gap: 8px;
		padding: 12px;
	}
	.chead {
		display: flex;
		align-items: center;
		gap: 8px;
		line-height: 20px;
		cursor: grab;
		user-select: none;
		-webkit-user-select: none;
	}
	/* Pull the 32px sm close button's 8px right inset outside the 12px card padding so the 16px glyph aligns with .fcard's right content edge */
	.chead :global(.iconbtn:last-child) {
		margin-right: -8px;
	}
	.float-pop.moving .chead {
		cursor: grabbing;
	}
	.cgrip {
		width: 10px;
		height: 14px;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		color: var(--text-faint);
		flex: none;
	}
	.cgrip svg {
		width: 10px;
		height: 14px;
	}
	.cloc {
		flex: 1;
		min-width: 0;
		display: inline-flex;
		align-items: baseline;
		font-size: var(--fs-xs);
		font-weight: 600;
		color: var(--accent);
		line-height: 16px;
	}
	.cpath {
		flex: 0 1 auto;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.clines {
		flex: 0 0 auto;
		white-space: nowrap;
	}
	.cfoot {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 8px;
		flex-wrap: wrap;
	}
	.chint {
		font-size: var(--fs-2xs);
		color: var(--text-faint);
		line-height: 16px;
	}
	.cta {
		display: block;
		width: 100%;
		padding: 8px;
		border-radius: var(--radius-control);
		border: 1px solid var(--border-strong);
		background: var(--bg);
		color: var(--text);
		font-size: var(--fs-sm);
		line-height: 20px;
		resize: vertical;
	}
	.cact {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
	}
	.sheet-body {
		padding: 8px var(--dlg-px) 0;
	}
	.sheet-ta {
		display: block;
		width: 100%;
		height: auto;
		padding: 8px 12px;
		font-size: var(--fs-lg); /* 16px prevents iOS Safari auto-zoom on textarea focus */
		line-height: 24px;
		resize: vertical;
	}
	@media (max-width: 640px) {
		.stage {
			padding: 16px;
		}
		.md-wrap {
			padding: 16px 16px 24px;
		}
		.earea {
			font-size: var(--fs-lg); /* prevent iOS Safari auto-zoom on textarea focus */
			line-height: 24px;
		}
		.egutter,
		.eln {
			line-height: 24px; /* match mobile .earea line height so line numbers stay aligned */
		}
	}
</style>
