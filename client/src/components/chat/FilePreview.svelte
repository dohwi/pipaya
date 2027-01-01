<script lang="ts">
	import PdfPreview from "../PdfPreview.svelte";
	import AssetPreview from "../AssetPreview.svelte";
	import FileIcon from "../workspace/FileIcon.svelte";
	import Notice from "../ui/Notice.svelte";
	import ListItem from "../ui/ListItem.svelte";
	import Button from "../ui/Button.svelte";
	import EmptyState from "../ui/EmptyState.svelte";
	import IconButton from "../ui/IconButton.svelte";
	import Spinner from "../ui/Spinner.svelte";
	import DOMPurify from "dompurify";
	import { highlightCode, languageFromPath, onHighlightReady, splitHighlightedLines } from "../../lib/code-highlight";
	import { onDestroy, onMount, tick, untrack } from "svelte";
	import { t } from "../../lib/i18n";
	import { app } from "../../lib/store.svelte";
	import { type Api, ApiError, errorText } from "../../lib/api";
	import { canInterceptCopyKey, copyFile, copyImage, copyText, fileCopyMessage, supportsFileClipboard } from "../../lib/clipboard";
	import { topLayer } from "../../lib/dialog";
	import { mergeEntries } from "../../lib/tree-actions";
	import { backTrail } from "../../lib/back-steps.svelte";
	import { PREVIEW_TEXT_LIMIT as MAX_TEXT, draftBlob, formatFileLine, parseTable, previewKind, previewText, sizeLabel } from "../../lib/files";
	import { isDesktopTauri } from "../../lib/tauri";
	import Markdown from "./Markdown.svelte";
	import Modal from "../ui/Modal.svelte";
	import { downloadSessionFile } from "../../lib/session-download.svelte";
	import { saveFile } from "../../lib/save-file";
	import { attachInlineMediaZoom, type InlineMediaZoom } from "../../lib/media-zoom";
	import { sharedMedia } from "../../lib/media-urls";
	import { audioPlayer, disposeAudioPlayer } from "../../lib/audio-view";
	import { applyVideoState, disposeVideoPlayer, isVideoFullscreen, readVideoState, videoOf, videoPlayer } from "../../lib/video-view";

	/** Preview of a file in the session's working directory: an image, PDF, audio, video, Markdown, CSV table, text, or just a download for anything else. */
	const open = $derived(app.filePreview);
	const close = () => (app.filePreview = null);
	type Listing = Awaited<ReturnType<Api["workspaceTree"]>>;
	let folder = $state.raw<Listing | null>(null);
	let paging = $state.raw<AbortController | null>(null);
	async function moreEntries() {
		const api = app.api, current = open, listing = folder;
		if (!current || !api || !listing?.nextOffset || paging) return;
		const ctl = (paging = new AbortController());
		try {
			const next = await api.workspaceTree(current.sessionId, { dir: listing.dir, offset: listing.nextOffset, includeChanges: false }, ctl.signal);
			if (ctl.signal.aborted || api !== app.api || current !== open || folder !== listing) return;
			if (next.workDir !== listing.workDir || next.dir !== listing.dir) return;
			folder = { ...next, entries: mergeEntries(listing.entries, next.entries) };
		} catch (e) {
			if (!ctl.signal.aborted) app.toast(errorText(e), "error");
		} finally { if (paging === ctl) paging = null; }
	}
	/** Files and folders opened from inside the preview (a folder's entry, a link in a document). */
	const trail = backTrail({
		place: () => open,
		key: (p) => JSON.stringify([p.sessionId, p.file.path, p.file.line, p.file.endLine]),
		restore: (p) => (app.filePreview = p),
	});
	function enter(entry: Listing["entries"][number]) {
		if (!open) return;
		app.openFile(open.sessionId, { name: entry.name, path: entry.path + (entry.dir ? "/" : "") });
	}

	const FILE_PREVIEW_IMAGE_MAX = 1600;
	let url = $state<string | null>(null);
	let text = $state<string | null>(null);
	const local = $derived(isDesktopTauri() && app.usingBundledServer);
	let localPath = $state<string>();
	async function reveal() {
		const path = localPath;
		if (!local || !path) return;
		try {
			const { revealItemInDir } = await import("@tauri-apps/plugin-opener");
			if (local && path === localPath) await revealItemInDir(path);
		} catch {
			app.toast(t("파일 위치를 열 수 없습니다"), "error");
		}
	}
	let truncated = $state(false);
	let tooLarge = $state(false);
	let failed = $state<string | null>(null);
	let loading = $state(true);
	let saving = $state(false);
	let copying = $state(false);
	let copyGen = 0;
	let size = $state<number | undefined>(undefined);
	let copied = $state(false);
	let copiedTimer: ReturnType<typeof setTimeout> | undefined;
	/** HTML shows as a page by default; this flips it to the source */
	let source = $state(false);
	let htmlUrl = $state<string | null>(null);
	/** The browser could not decode the image, audio or video. */
	let mediaFailed = $state(false);

	/** where the video player (lib/video-view.ts) is drawn: it has a full-screen button of its own, which a phone WebView lacks natively */
	let videoHost = $state<HTMLElement>();
	let audioHost = $state<HTMLElement>();
	let bodyEl = $state<HTMLElement>();
	let linesHost = $state<HTMLElement>();
	$effect(() => {
		const target = open;
		if (kind !== "video" || !url || mediaFailed || !videoHost || !target) return;
		const src = url;
		const name = target.file.name;
		const player: HTMLDivElement = videoPlayer(src, {
			filename: name,
			download: false,
			plainWheel: true,
			gestureHost: videoHost.parentElement ?? videoHost,
			mimeType: loadedMime || target.file.mimeType,
			onError: () => (mediaFailed = true),
			onExpand: () =>
				app.openImage([
					{
						kind: "video",
						src,
						mimeType: loadedMime || target.file.mimeType || "video/*",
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

	$effect(() => {
		const target = open;
		if (kind !== "audio" || !url || mediaFailed || !audioHost || !target) return;
		const player = audioPlayer(url, {
			filename: target.file.name,
			download: false,
			copy: false,
			onError: () => (mediaFailed = true),
		});
		audioHost.replaceChildren(player);
		return () => disposeAudioPlayer(player);
	});

	let grammarVersion = $state(0);
	onMount(() => onHighlightReady(() => grammarVersion++));
	const highlighted = $derived.by(() => {
		if (!text || !open || (kind === "markdown" && !targetLine) || (kind === "html" && !source)) return null;
		void grammarVersion;
		const html = highlightCode(text.replace(/\r\n?/g, "\n"), languageFromPath(open.file.name));
		if (!html || html === "wait") return null;
		return DOMPurify.sanitize(html, { ALLOWED_TAGS: ["span"], ALLOWED_ATTR: ["class"], FORCE_BODY: true });
	});
	const coloredLines = $derived(highlighted ? splitHighlightedLines(highlighted) : null);

	const MAX_NUMBERED_LINES = 2000;
	const LINE_WINDOW_PAD = 300;
	let loadedMime = $state("");
	const kind = $derived(open ? previewKind(open.file.name, loadedMime || open.file.mimeType) : "other");
	// Keep the file name in the title only. A link can have a display name unlike its actual path.
	const details = $derived.by(() => {
		if (!open) return "";
		const { path, name, line, endLine } = open.file;
		const shown = path.replace(/\/$/, "");
		const parent = name && (shown === name || shown.endsWith(`/${name}`) || shown.endsWith(`\\${name}`))
			? shown.slice(0, -name.length) : path;
		return [formatFileLine(line, endLine), size !== undefined ? sizeLabel(size) : "", parent].filter(Boolean).join(" · ");
	});
	const targetLine = $derived(open?.file.line && open.file.line >= 1 ? open.file.line : null);
	const targetEnd = $derived(targetLine ? Math.max(targetLine, open?.file.endLine ?? targetLine) : null);
	const lineView = $derived.by(() => {
		if (text === null || targetLine === null || !(kind === "text" || kind === "other" || kind === "markdown" || (kind === "html" && source))) return null;
		const all = text.split(/\r\n?|\n/);
		const total = all.length;
		if (total <= MAX_NUMBERED_LINES) return { start: 1, total, rows: all };
		const start = Math.max(1, targetLine - LINE_WINDOW_PAD);
		const end = Math.min(total, (targetEnd ?? targetLine) + LINE_WINDOW_PAD);
		return { start, total, rows: all.slice(start - 1, end) };
	});
	$effect(() => {
		const host = linesHost;
		const line = targetLine;
		if (!host || !line || !lineView) return;
		void tick().then(() => {
			host.querySelector<HTMLElement>(`[data-ln="${line}"]`)?.scrollIntoView({ block: "center" });
		});
	});

	const table = $derived(kind === "table" && text !== null ? parseTable(text, /\.tsv$/i.test(open?.file.name ?? "") ? "\t" : ",") : null);

	function revoke() {
		if (url) URL.revokeObjectURL(url);
		url = null;
		if (htmlUrl) URL.revokeObjectURL(htmlUrl);
		htmlUrl = null;
	}
	onDestroy(() => {
		clearTimeout(copiedTimer);
		revoke();
	});

	let previewRefreshTick = $state(0);
	let previewEtag: string | null = null;
	let loadedPreviewTarget = "";

	$effect(() => {
		const f = open;
		if (!f || f.draft) return;
		const reqKind = previewKind(f.file.name, f.file.mimeType);
		if (reqKind !== "image") return;
		return sharedMedia.onSessionInvalidate(f.sessionId, () => {
			previewRefreshTick += 1;
		});
	});

	// Clear the previous blob before the next file's renderer can mount with its URL.
	$effect.pre(() => {
		const f = open;
		const api = f?.draft ? null : app.api;
		void previewRefreshTick;
		if (!f || (!f.draft && !api)) {
			loadedPreviewTarget = "";
			previewEtag = null;
			return;
		}
		const targetKey = api ? `${api.baseUrl}\0${f.sessionId}\0${f.file.path}` : "";
		const isSameTarget = !f.draft && targetKey === loadedPreviewTarget;
		const reqKind = previewKind(f.file.name, f.file.mimeType);
		const ctl = new AbortController();

		if (!isSameTarget) {
			loadedPreviewTarget = targetKey;
			previewEtag = null;
			untrack(revoke);
			loadedMime = "";
			folder = null;
			untrack(() => bodyEl?.scrollTo(0, 0));
			localPath = undefined;
			text = null;
			failed = null;
			truncated = false;
			source = false;
			mediaFailed = false;
			saving = false;
			copyGen += 1;
			copying = false;
			copied = false;
			clearTimeout(copiedTimer);
			size = f.file.size;
		}

		const hasExistingPreview = isSameTarget && untrack(() => url !== null);
		if (!hasExistingPreview) {
			loading = true;
			tooLarge = false;
			failed = null;
		}
		const { sessionId, file: { path } } = f;
		const explicitFolder = path.endsWith("/");
		const load = async () => {
			// Drafts have no session path. Use a fresh blob owned by the viewer, never the strip's thumbnail URL.
			if (f.draft) return { status: "ok" as const, blob: draftBlob(f.draft), etag: null, localPath: undefined };
			if (!api) return;
			if (!explicitFolder) {
				try {
					return await api.fetchFileChecked(sessionId, path, ctl.signal, {
						...(reqKind === "image" ? { max: FILE_PREVIEW_IMAGE_MAX } : {}),
						location: local,
						ifNoneMatch: hasExistingPreview ? previewEtag : null,
					});
				} catch (e) {
					// Markdown links need not include a trailing slash.
					if (!(e instanceof ApiError && e.status === 404) || ctl.signal.aborted) throw e;
				}
			}
			const listing = await api.workspaceTree(sessionId, { dir: path, includeChanges: false }, ctl.signal);
			if (ctl.signal.aborted) return;
			if (listing.dirExists ?? listing.entries.length > 0) folder = listing;
			else failed = explicitFolder ? t('"{path}" 폴더를 찾을 수 없습니다', { path }) : t("파일이나 폴더를 찾을 수 없습니다");
		};
		load()
			.then(async (res) => {
				if (!res || ctl.signal.aborted) return;
				if (res.status === "not_modified") {
					if (res.etag) previewEtag = res.etag;
					return;
				}
				const blob = res.blob;
				localPath = local ? res.localPath : undefined;
				previewEtag = res.etag;
				// Keep the known original file size when loading a downscaled image preview.
				if (reqKind !== "image") size = blob.size;
				// the server names the type; trust the file name for the preview kind, and always hand the browser the right type
				const k = previewKind(f.file.name, blob.type || f.file.mimeType);
				if (k === "text" || k === "markdown" || k === "table" || k === "html" || k === "other") {
					const raw = await previewText(blob, MAX_TEXT, k === "other");
					if (ctl.signal.aborted) return;
					if (raw !== null) {
						truncated = raw.length > MAX_TEXT;
						text = truncated ? raw.slice(0, MAX_TEXT) : raw;
					}
				}
				// the server sends html as text/plain; the frame needs the real type
				const nextHtmlUrl = k === "html" ? URL.createObjectURL(new Blob(f.draft ? [
					`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">`,
					// Decode before prepending the policy: a UTF-16 BOM only works at byte zero.
					await previewText(blob, blob.size, false) ?? "",
				] : [blob], { type: "text/html;charset=utf-8" })) : null;
				if (ctl.signal.aborted) {
					if (nextHtmlUrl) URL.revokeObjectURL(nextHtmlUrl);
					return;
				}
				const prevUrl = untrack(() => url);
				const prevHtmlUrl = untrack(() => htmlUrl);
				failed = null;
				mediaFailed = false;
				loadedMime = blob.type;
				url = URL.createObjectURL(blob);
				if (nextHtmlUrl) htmlUrl = nextHtmlUrl;
				if (prevUrl) URL.revokeObjectURL(prevUrl);
				if (prevHtmlUrl && nextHtmlUrl) URL.revokeObjectURL(prevHtmlUrl);
			})
			.catch((e) => {
				if (!ctl.signal.aborted && (e as Error).name !== "AbortError" && !hasExistingPreview) {
					tooLarge = e instanceof ApiError && e.status === 413;
					failed = errorText(e);
				}
			})
			.finally(() => {
				if (!ctl.signal.aborted) loading = false;
			});
		return () => {
			ctl.abort();
			paging?.abort();
			paging = null;
		};
	});


	/** Pinch / Ctrl+wheel zoom of the picture; reset when another file is shown */
	let picStage = $state<HTMLElement>();
	let picImg = $state<HTMLImageElement>();
	let picScale = $state(1);
	let picZoom: InlineMediaZoom | undefined;
	$effect(() => {
		const host = picStage;
		const target = picImg;
		void url;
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

	/** the viewer opens on the preview (or cached full-res) and swaps in the revalidated full-resolution file; its save writes the original under the file's name */
	function openViewer() {
		const target = open;
		const api = target?.draft ? null : app.api;
		if (!target || !url) return;
		const fullKey = api ? `${api.baseUrl}\0${target.sessionId}\0image-full\0${target.file.path}` : "";
		const cachedFull = fullKey ? sharedMedia.peek(fullKey) : null;
		app.openImage([
			{
				src: cachedFull ?? url,
				mimeType: target.file.mimeType ?? "image/png",
				name: target.file.name,
				...(api
					? {
							loadFull: (signal?: AbortSignal) =>
								sharedMedia.revalidate(
									fullKey,
									(s, etag) => api.fetchFileChecked(target.sessionId, target.file.path, s, { ifNoneMatch: etag }),
									signal,
									{ minIntervalMs: 0 },
								),
						}
					: {}),
			},
		]);
	}

	async function save() {
		const target = open;
		if (!target || saving) return;
		saving = true;
		try {
			if (!target.draft && app.api && (tooLarge || kind === "image")) {
				await downloadSessionFile(app.api, target.sessionId, target.file.path, target.file.name);
			} else if (url) await saveFile(url, target.file.name);
		} catch (e) {
			app.toast(`${t("저장하지 못했습니다")}: ${errorText(e)}`, "error");
		} finally {
			saving = false;
		}
	}

	const canCopyFile = $derived(supportsFileClipboard() && text === null && kind !== "image");
	const canCopyImage = $derived(text === null && kind === "image" && !mediaFailed);

	function flashCopied() {
		copied = true;
		clearTimeout(copiedTimer);
		copiedTimer = setTimeout(() => (copied = false), 1400);
	}

	async function copy() {
		const target = open;
		if (!target || copying) return;
		if (text !== null) {
			if (await copyText(text)) flashCopied();
			return;
		}
		if (!url) return;
		const gen = ++copyGen;
		copying = true;
		try {
			if (kind === "image") {
				let src: Blob | string = url;
				if (!target.draft && app.api) {
					try {
						src = await app.api.fetchFile(target.sessionId, target.file.path);
					} catch {
						/* fall back to the loaded preview blob */
					}
				}
				if (gen !== copyGen || open !== target) return;
				if (await copyImage(src)) {
					flashCopied();
					app.toast(t("이미지를 복사했습니다"), "ok");
				} else {
					app.toast(t("복사하지 못했습니다"), "error");
				}
				return;
			}
			const res = await copyFile(url, target.file.name, { knownSize: size });
			if (gen !== copyGen || open !== target) return;
			const msg = fileCopyMessage(res);
			if (res === "ok") flashCopied();
			app.toast(msg.text, msg.ok ? "ok" : "error");
		} finally {
			if (gen === copyGen) copying = false;
		}
	}

	function onkey(e: KeyboardEvent) {
		if (!open || isVideoFullscreen() || !bodyEl || !topLayer()?.contains(bodyEl)) return;
		if (!canInterceptCopyKey(e)) return;
		if (!url || loading || failed || text !== null) return;
		if (!canCopyImage && !canCopyFile) return;
		e.preventDefault();
		e.stopPropagation();
		void copy();
	}
</script>

<svelte:window onkeydowncapture={onkey} />

{#if open}
	<Modal class="file-preview" onclose={close} onback={trail.depth ? trail.back : undefined} title={open.file.name} sub={details} subMono divider width="xl" maxHeight="calc(var(--dvh) * 0.85)" layer={app.queueDialog ? 5 : 2} portal safeArea>
		{#snippet headerActions()}
			{#if url}
				{#if kind === "html"}
					<IconButton icon="terminal" label={t("소스 보기")} tip class={{ on: source }} onclick={() => (source = !source)} aria-pressed={source} />
				{/if}
				{#if text !== null}
					<IconButton icon={copied ? "check" : "copy"} label={t("복사")} tip onclick={copy} />
				{:else if canCopyImage}
					<IconButton icon={copied ? "check" : "copy"} label={t("이미지 복사")} tip onclick={copy} disabled={!url || copying} />
				{:else if canCopyFile}
					<IconButton icon={copied ? "check" : "copy"} label={t("파일 복사")} tip onclick={copy} disabled={!url || copying} />
				{/if}
				{#if local && localPath}
					<IconButton icon="folder" label={t("파일 위치 열기")} tip onclick={reveal} />
				{/if}
				{#if kind !== "other" || text !== null}
					<IconButton icon="download" label={t("저장")} tip onclick={save} disabled={!url || saving} />
				{/if}
			{/if}
		{/snippet}
		<div class="body" class:video={kind === "video" && !!url && !mediaFailed} class:document={kind === "pdf" && !!url} bind:this={bodyEl}>
			{#if loading}
				<div class="note"><Spinner /></div>
			{:else if tooLarge}
				<div class="note">
					{t("50 MB를 초과한 파일은 미리볼 수 없습니다.")}
					<Button size="sm" variant="primary" disabled={saving} onclick={save}>{t("파일 다운로드")}</Button>
				</div>
			{:else if failed}
				<Notice tone="danger" size="sm" onretry={() => previewRefreshTick++}>{failed}</Notice>
			{:else if folder}
				<div class="entries">
					{#each folder.entries as entry (entry.path)}
						<ListItem onopen={() => enter(entry)}>
							{#snippet lead()}<FileIcon name={entry.name} dir={entry.dir} />{/snippet}
							{#snippet title()}{entry.name}{/snippet}
						</ListItem>
					{:else}
						<EmptyState tone="plain">{t("빈 폴더입니다")}</EmptyState>
					{/each}
					{#if folder.nextOffset}
						<Button variant="ghost" size="sm" busy={!!paging} onclick={moreEntries}>{t("항목 더 보기")}</Button>
					{:else if folder.truncated}
						<div class="note">{t("항목이 많아 일부만 표시합니다")}</div>
					{/if}
				</div>
			{:else if kind === "asset" && url}
				{#key url}<AssetPreview url={url} name={open.file.name} />{/key}
			{:else if kind === "image" && mediaFailed}
				<EmptyState tone="plain" compact>{t("미리보기를 표시할 수 없습니다. 저장해서 열어 보세요.")}</EmptyState>
			{:else if kind === "image" && url}
				<div class="pic-stage" bind:this={picStage}>
					<button type="button" class="pic" onclick={() => openViewer()} aria-label={t("이미지 크게 보기")}>
						<img bind:this={picImg} src={url} alt={open.file.name} draggable="false" onerror={() => (mediaFailed = true)} />
					</button>
					{#if picScale > 1}
						<button type="button" class="pic-zoom tap" onclick={() => picZoom?.reset()} aria-label={t("원래 크기로")} data-tip={t("맞춤")}>{Math.round(picScale * 100)}%</button>
					{/if}
				</div>
			{:else if kind === "pdf" && url}
				{#key url}<PdfPreview {url} name={open.file.name} mime={loadedMime} />{/key}
			{:else if (kind === "audio" || kind === "video") && mediaFailed}
				<div class="note">{t("재생할 수 없는 파일입니다. 파일이 깨졌거나 이 기기가 지원하지 않는 코덱일 수 있습니다. 저장해서 열어 보세요.")}</div>
			{:else if kind === "audio" && url}
				<div class="audiohost" bind:this={audioHost}></div>
			{:else if kind === "video" && url}
				<div class="videohost" bind:this={videoHost}></div>
			{:else if text === "" && !truncated}
				<EmptyState tone="plain" compact>{t("빈 파일입니다")}</EmptyState>
			{:else if kind === "html" && htmlUrl && !source}
				<!-- fully sandboxed: no scripts, no same-origin, no forms, no navigation -->
				<iframe class="html" src={htmlUrl} sandbox="" referrerpolicy="no-referrer" title="" aria-label={open.file.name}></iframe>
			{:else if lineView}
				{@const endLineNum = lineView.start + lineView.rows.length - 1}
				<div class="lines" style:--lno-w={`${Math.max(3, String(endLineNum).length)}ch`} bind:this={linesHost}>
					{#if lineView.start > 1}
						<div class="winnote">{t("앞부분 {n}줄 생략", { n: lineView.start - 1 })}</div>
					{/if}
					{#each lineView.rows as ln, idx}
						{@const n = lineView.start + idx}
						{@const isHl = targetLine !== null && targetEnd !== null && n >= targetLine && n <= targetEnd}
						{@const colored = ln && coloredLines?.[n - 1]}
						<div class="line" data-ln={n} class:hl={isHl} aria-current={isHl ? "location" : undefined}>
							<span class="lno" aria-hidden="true">{n}</span>
							<span class="ltxt">{#if colored}{@html colored}{:else}{ln || " "}{/if}</span>
						</div>
					{/each}
					{#if endLineNum < lineView.total}
						<div class="winnote">{t("뒷부분 {n}줄 생략", { n: lineView.total - endLineNum })}</div>
					{/if}
				</div>
				{#if truncated}<div class="note">{t("파일이 커서 앞부분만 보여 줍니다")}</div>{/if}
			{:else if kind === "markdown" && text !== null}
				<Markdown {text} sessionId={open.draft ? null : open.sessionId} />
				{#if truncated}<div class="note">{t("파일이 커서 앞부분만 보여 줍니다")}</div>{/if}
			{:else if table}
				<div class="tablewrap">
					<table>
						<tbody>
							{#each table.rows as r, i}
								<tr>{#each r as c}{#if i === 0}<th>{c}</th>{:else}<td>{c}</td>{/if}{/each}</tr>
							{/each}
						</tbody>
					</table>
				</div>
				{#if truncated || table.more}<div class="note">{t("파일이 커서 앞부분만 보여 줍니다")}</div>{/if}
			{:else if text !== null}
				<pre>{#if highlighted}{@html highlighted}{:else}{text}{/if}</pre>
				{#if truncated}<div class="note">{t("파일이 커서 앞부분만 보여 줍니다")}</div>{/if}
			{:else}
				<div class="unsupported">
					<EmptyState tone="plain" compact>{t("미리볼 수 없는 형식입니다. 저장해서 열어 보세요.")}</EmptyState>
					<Button size="sm" variant="primary" disabled={!url || saving} onclick={save}>{t("저장")}</Button>
				</div>
			{/if}
		</div>
	</Modal>
{/if}

<style>
	.body {
		overflow-x: hidden;
		overflow-y: auto;
		padding: var(--dlg-body-t) var(--dlg-px) var(--dlg-body-b);
		min-height: 120px;
	}
	.body.video {
		touch-action: none;
		overflow: hidden;
	}
	.body.document {
		height: calc(var(--dvh) * 0.75);
		min-height: 0;
	}
	:global(.modal.file-preview .mh-title) { align-items: center; }
	:global(.modal.file-preview .mh-title h2) {
		white-space: normal;
		overflow-wrap: anywhere;
		display: -webkit-box;
		-webkit-box-orient: vertical;
		-webkit-line-clamp: 2;
		line-clamp: 2;
	}
	@media (max-width: 640px) {
		/* Wrap the tools only if the name would lose space. Reserve 38px + 8px for Back. */
		:global(.modal.file-preview .mh) {
			flex-wrap: wrap;
			row-gap: 4px;
		}
		:global(.modal.file-preview .mh-title) { flex-basis: max-content; max-width: 100%; }
		:global(.modal.file-preview .mh-title .mh-sub) { flex-basis: 100%; }
		:global(.modal.file-preview [data-back] + .mh-title) { max-width: calc(100% - 46px); }
		:global(.file-preview .mh-acts) { margin-left: auto; }
	}
	.entries {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		--item-bg: transparent;
		--item-border: transparent;
	}
	.entries :global(.item.clickable) { padding: 4px 0; border: 0; }
	.entries :global(.expand:focus-visible) { outline-offset: -2px; }
	@media (hover: hover) {
		.entries :global(.item.clickable:hover) { background: var(--bg-hover); }
	}
	.lines {
		margin-inline: -8px; /* bleed the 8px .line horizontal padding so code text lands flush on the --dlg-px gutter */
		font-family: var(--mono);
		font-size: var(--fs-sm);
		line-height: 20px;
		tab-size: 2;
	}
	.line {
		display: grid;
		grid-template-columns: var(--lno-w, 4ch) minmax(0, 1fr);
		gap: 12px;
		padding: 0 8px;
	}
	.line.hl {
		background: color-mix(in srgb, var(--mark-header) 14%, transparent);
		box-shadow: inset 2px 0 0 var(--mark-header); /* crisp amber left hairline marks the target line range cleanly */
	}
	.winnote {
		padding: 4px 8px;
		font-family: var(--font);
		font-size: var(--fs-xs);
		line-height: 16px;
		color: var(--text-faint);
	}
	.lno {
		text-align: right;
		color: var(--text-faint);
		font-variant-numeric: tabular-nums;
		user-select: none;
	}
	.ltxt {
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}
	.pic-stage {
		position: relative;
		display: grid;
		place-items: center;
		width: fit-content;
		min-width: min(88px, 100%); /* gives the .pic-zoom reset badge room on tiny icons/images */
		min-height: 44px;
		max-width: 100%;
		margin: 0 auto;
		overflow: hidden;
		border-radius: var(--radius);
		touch-action: pan-x pan-y; /* 1x: one finger scrolls, two fingers pinch (lib/media-zoom.ts) */
	}
	/* .pic-stage clips zoomed images with overflow: hidden, so draw the keyboard focus ring on the stage itself */
	.pic-stage:has(.pic:focus-visible) {
		outline: 2px solid var(--accent);
		outline-offset: 2px;
	}
	.pic:focus-visible {
		outline: none;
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
		display: block;
		max-width: 100%;
		margin: 0 auto;
		padding: 0;
		cursor: zoom-in;
	}
	.pic img {
		display: block;
		max-width: 100%;
		max-height: min(calc(var(--dvh) * 0.70), max(120px, calc(var(--dvh) * 0.85 - 112px)));
		border-radius: var(--radius);
		user-select: none;
		-webkit-user-drag: none;
	}
	.html {
		display: block;
		width: 100%;
		/* a page's height is unknown (no script can measure it), so keep the frame modest and let long pages scroll inside */
		height: clamp(240px, calc(var(--dvh) * 0.48), 460px);
		border: 1px solid var(--border);
		border-radius: var(--radius);
		background: #fff;
	}
	.audiohost :global(.wd-audio-wrap) {
		margin: 0 auto;
	}
	.videohost {
		display: grid;
		justify-items: center;
	}
	.videohost :global(.wd-video) {
		max-height: min(calc(var(--dvh) * 0.70), max(120px, calc(var(--dvh) * 0.85 - 112px)));
	}
	.tablewrap {
		overflow: auto;
		max-height: min(calc(var(--dvh) * 0.70), max(120px, calc(var(--dvh) * 0.85 - 112px)));
	}
	table {
		border-collapse: collapse;
		font-size: var(--fs-sm);
	}
	th,
	td {
		padding: 4px 8px;
		border: 1px solid var(--border);
		text-align: left;
		white-space: nowrap;
	}
	th {
		position: sticky;
		top: 0;
		background: var(--bg-elev);
		font-weight: 600;
	}
	pre {
		margin: 0;
		font-family: var(--mono);
		font-size: var(--fs-sm);
		line-height: 20px;
		tab-size: 2;
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}
	.unsupported {
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 8px;
		padding: 16px 0;
	}
	.note {
		gap: 12px;
		display: grid;
		place-items: center;
		padding: 24px;
		color: var(--text-dim);
		font-size: var(--fs-sm);
		text-align: center;
	}
</style>
