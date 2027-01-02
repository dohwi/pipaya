<script module lang="ts">
	import { canInterceptCopyKey, copyFile, fileCopyMessage, supportsFileClipboard } from "../../lib/clipboard";
	import { modalCount } from "../../lib/dialog";
	import { baseName } from "../../lib/files";
	import { app as globalApp } from "../../lib/store.svelte";
	import { isVideoFullscreen } from "../../lib/video-view";
	import { watchCompactPicture } from "../../lib/media-zoom";

	type MarkdownCopyEntry = {
		getContext: () => { sessionId: string | null; mentions: boolean };
	};
	const markdownCopyRoots = new Map<HTMLElement, MarkdownCopyEntry>();
	let markdownCopyAttached = false;
	let markdownCopying = false;

	function findCopyTarget(root: HTMLElement, selector: string): HTMLElement | null {
		const active = typeof document !== "undefined" && document.activeElement instanceof HTMLElement ? document.activeElement : null;
		if (active && root.contains(active)) {
			const hit = active.closest<HTMLElement>(selector);
			if (hit && root.contains(hit)) return hit;
		}
		try {
			const hovered = root.querySelectorAll<HTMLElement>(selector);
			for (const el of hovered) {
				if (el.matches(":hover")) return el;
			}
		} catch {
			/* ignore environments without :hover support */
		}
		return null;
	}

	function onMarkdownCopyKey(e: KeyboardEvent) {
		if (!supportsFileClipboard() || modalCount() > 0 || isVideoFullscreen() || !canInterceptCopyKey(e)) return;
		for (const [root, entry] of markdownCopyRoots) {
			if (!root.isConnected) continue;
			const ctx = entry.getContext();
			const selector = ctx.mentions ? ".wd-audio-wrap[data-wd-copy-src], a[data-file], .wd-file[role=button][data-file]" : ".wd-audio-wrap[data-wd-copy-src], a[data-file]";
			const target = findCopyTarget(root, selector);
			if (!target) continue;
			e.preventDefault();
			e.stopPropagation();
			if (markdownCopying) return;
			const audioSrc = target.dataset.wdCopySrc;
			if (audioSrc) {
				const audioPath = target.dataset.wdSrc;
				const name = target.dataset.wdCopyName || (audioPath ? baseName(audioPath) : "audio");
				const api = globalApp.api;
				markdownCopying = true;
				void copyFile(audioSrc, name)
					.then(async (res) => {
						if (res === "error" && audioPath && ctx.sessionId && api) {
							const blob = await api.fetchFile(ctx.sessionId, audioPath);
							return copyFile(blob, name);
						}
						return res;
					})
					.then((res) => {
						const msg = fileCopyMessage(res, res === "ok" ? name : undefined);
						globalApp.toast(msg.text, msg.ok ? "ok" : "error");
					})
					.catch(() => {
						globalApp.toast(fileCopyMessage("error").text, "error");
					})
					.finally(() => (markdownCopying = false));
				return;
			}
			const path = target.dataset.file;
			const api = globalApp.api;
			if (!ctx.sessionId || !path || !api) return;
			const name = baseName(path);
			markdownCopying = true;
			void api
				.fetchFile(ctx.sessionId, path)
				.then((blob) => copyFile(blob, name))
				.then((res) => {
					const msg = fileCopyMessage(res, res === "ok" ? name : undefined);
					globalApp.toast(msg.text, msg.ok ? "ok" : "error");
				})
				.catch(() => {
					globalApp.toast(fileCopyMessage("error").text, "error");
				})
				.finally(() => (markdownCopying = false));
			return;
		}
	}

	function attachMarkdownCopy(root: HTMLElement, getContext: MarkdownCopyEntry["getContext"]) {
		if (!supportsFileClipboard()) return () => {};
		markdownCopyRoots.set(root, { getContext });
		if (!markdownCopyAttached && typeof window !== "undefined") {
			window.addEventListener("keydown", onMarkdownCopyKey, true);
			markdownCopyAttached = true;
		}
		return () => {
			markdownCopyRoots.delete(root);
			if (markdownCopyAttached && markdownCopyRoots.size === 0 && typeof window !== "undefined") {
				window.removeEventListener("keydown", onMarkdownCopyKey, true);
				markdownCopyAttached = false;
			}
		};
	}
</script>

<script lang="ts">
	import { onDestroy, tick, untrack } from "svelte";
	import { getLang, t } from "../../lib/i18n";
	import { settingsLink } from "../../lib/settings-link";
	import { app } from "../../lib/store.svelte";
	import { awaitsHighlight, isSafeExternalUrl, renderMarkdown, renderStreamingParts } from "../../lib/markdown";
	import { onHighlightReady } from "../../lib/code-highlight";
	import { markdownFrames } from "../../lib/markdown-frames";
	import { copyText } from "../../lib/clipboard";
	import { ICON_PATHS } from "../../lib/icons";
	import { ApiError, errorText } from "../../lib/api";
	import { saveFile, sourceBlob } from "../../lib/save-file";
	import { openExternal } from "../../lib/tauri";
	import { sharedMedia, type MediaLoader } from "../../lib/media-urls";
	import { patchHtml, type PatchInput } from "../../lib/patch-html";
	import { decorateMarkdownTokens, mentionSignature } from "../../lib/markdown-tokens";
	import type { ViewerImage } from "../../lib/store/ui-overlay.svelte";
	import { audioPlayer, disposeAudioPlayer } from "../../lib/audio-view";
	import { applyVideoState, disposeVideoPlayer, readVideoState, videoOf, videoPlayer } from "../../lib/video-view";
	import { getPane } from "../../lib/pane";
	import type { MentionTarget } from "../../lib/peers";
	import { hideMentionHover, scheduleMentionHoverHide, showMentionHover } from "../../lib/mention-hover.svelte";
	import { chatPath } from "../../lib/chat-path";
	import { contextPoint, delegatePressMenu, recentTouch, type Point } from "../../lib/press-menu";
	import { openMentionMenu } from "../../lib/mention-menu";

	const INLINE_IMAGE_MAX = 1280;
	const REVALIDATE_MIN_INTERVAL_MS = 1500;
	const LIVE_REVALIDATE_DEBOUNCE_MS = 250;

	let {
		text,
		streaming = false,
		sessionId = null,
		mentions = false,
		snapshot,
	}: { text: string; streaming?: boolean; sessionId?: string | null; mentions?: boolean; snapshot?: string } = $props();
	let root: HTMLElement | undefined = $state();
	const pane = getPane();
	const paneServer = $derived(pane.server ?? app.serverId);
	const mentionIdx = $derived(app.mentionIndexOf(paneServer));

	let shown = $state("");
	let frames: ReturnType<typeof markdownFrames> | undefined;
	$effect(() => {
		if (!streaming) {
			frames?.cancel();
			frames = undefined;
			// A tool pause can resume this same paragraph. Keep the DOM and text selection
			// intact until the first new stream frame is ready.
			shown = text;
			return;
		}
		frames ??= markdownFrames(next => { shown = next; });
		// Read only the last rendered tail. A frame arriving must not queue another one.
		frames.push(text, untrack(() => rendered.tailChars));
	});

	// A code block whose grammar was still loading is drawn plain; when the grammar arrives, draw the text again in colour.
	let hlTick = $state(0);
	// While streaming, only the block being written is parsed again; the blocks above it come from the cache.
	const rendered = $derived.by(() => {
		void hlTick;
		if (!streaming) {
			// Reinstall image slots if a previously live block becomes a stored message.
			if (text.includes("](")) void snapshot;
			return { html: renderMarkdown(text), settled: "", tailChars: 0 };
		}
		const start = performance.now();
		const result = renderStreamingParts(shown);
		frames?.parsed(performance.now() - start);
		return result;
	});
	const html = $derived(rendered.html);
	const waiting = $derived(awaitsHighlight(html));
	$effect(() => {
		if (!waiting) return;
		return onHighlightReady(() => hlTick++);
	});

	// Assistant replies highlight known @session / @group mentions, /skill:name, /prompt:name, #path, and repo-relative
	// file paths in inline `<code>` into clickable chips, matching TokenText. `mentionSig` narrows reactivity to targets
	// that actually appear in this message so unrelated session changes never re-patch the DOM or reset loaded media.
	let patchTick = $state(0);
	const mentionSig = $derived(mentions ? mentionSignature(html, mentionIdx, sessionId, paneServer) : "");
	const patchInput = $derived.by((): PatchInput => {
		const raw = html;
		if (!mentions) return rendered;
		const sig = mentionSig;
		const hasSkill = raw.includes("/skill:");
		const hasPrompt = raw.includes("/prompt:");
		const hasFiles = !!sessionId && paneServer === app.serverId && (raw.includes("<code>") || /(?:^|[\s>])#[^\s#&]/.test(raw));
		const cards = !streaming && raw.includes('class="wd-file"');
		if (!sig && !hasSkill && !hasPrompt && !hasFiles && !cards) return rendered;
		const lang = getLang(); // re-apply tooltips when the UI language switches
		const mentionMode = app.prefs.mentionClick;
		const index = untrack(() => mentionIdx);
		const selfId = sessionId;
		const selfServerId = paneServer;
		const labels = {
			openSession: (name: string) => (mentionMode === "open" ? t("{name} 대화 열기", { name }) : t("{name} 대화 미리 보기", { name })),
			openClosedSession: (name: string) => t("{name} 닫은 대화 보기", { name }),
			openGroup: (name: string) => t("{name} 그룹 열기", { name }),
			selfSession: t("현재 대화"),
			openSkill: (name: string) => t("스킬 {name} 보기", { name }),
			openPrompt: (name: string) => t("프롬프트 {name} 보기", { name }),
			openFile: (name: string) => name,
		};
		return {
			...rendered,
			decorationKey: JSON.stringify([lang, sig, mentionMode, selfId, selfServerId, hasSkill, hasPrompt, hasFiles, cards]),
			decorate: (frag) => {
				decorateMarkdownTokens(frag, { index, selfId, selfServerId, skills: hasSkill, prompts: hasPrompt, files: hasFiles, labels });
				// A link alone in its own paragraph is a handoff. Keep prose, lists and source citations compact.
				if (cards) for (const a of frag.querySelectorAll<HTMLAnchorElement>("p > a.wd-file:only-child[data-file]:not([data-line])")) {
					const path = a.dataset.file!;
					if (a.parentNode?.childNodes.length !== 1 || !path || !a.textContent || a.textContent === path) continue;
					a.classList.add("result-card");
					const sub = a.ownerDocument.createElement("span");
					sub.className = "result-path mono";
					sub.textContent = path;
					a.appendChild(sub);
				}
			},
			after: (node) => {
				// Apply initial activity dots synchronously before paint, then nudge the reactive effect outside the render pass.
				untrack(() => syncActivityDots(node));
				queueMicrotask(() => { patchTick++; });
			},
		};
	});

	function mentionTargetFrom(btn: HTMLButtonElement): MentionTarget {
		if (btn.dataset.mentionKind === "group") return { kind: "group", id: btn.dataset.mentionId! };
		const server = btn.dataset.mentionServer || (paneServer && paneServer !== app.serverId ? paneServer : undefined);
		return {
			kind: "session",
			id: btn.dataset.mentionId!,
			...(btn.dataset.mentionClosed ? { closed: true } : {}),
			...(server ? { server } : {}),
		};
	}

	function syncActivityDots(host: HTMLElement) {
		const buttons = host.querySelectorAll<HTMLButtonElement>("button.wd-mention[data-mention-id]");
		for (const btn of buttons) {
			const act = app.mentionActivity(mentionTargetFrom(btn));
			if (act === "idle") btn.removeAttribute("data-activity");
			else btn.dataset.activity = act;
		}
	}

	// Sync live activity dots on mention chips in place (outside patchHtml) so status changes never re-patch loaded media.
	$effect(() => {
		if (!mentions || !root) return;
		void patchTick;
		syncActivityDots(root);
	});

	// Pictures the agent wrote into the working directory (`![](out/chart.png)`) are fetched with the token and shown inline.
	// Blob URLs live in the app-wide LRU cache (`sharedMedia`) so switching tabs or remounting after a stream settles
	// displays already-fetched pictures immediately without downloading them again.
	let media = $derived.by(() => {
		const api = (paneServer ? app.links[paneServer]?.api : null) ?? app.api;
		const id = sessionId;
		return api && id ? { api, id, base: api.baseUrl, snap: snapshot } : null;
	});
	/** the video players this message drew: a player left on the whole screen goes away with the message */
	const videos: HTMLDivElement[] = [];
	const audios: HTMLDivElement[] = [];
	const compactPictures: Array<{ wrap: HTMLElement; dispose: () => void }> = [];
	const mediaSubs: Array<{ el: HTMLElement; dispose: () => void }> = [];
	function pruneDetachedPlayers() {
		for (let i = videos.length - 1; i >= 0; i--) {
			if (!videos[i].isConnected) {
				disposeVideoPlayer(videos[i]);
				videos.splice(i, 1);
			}
		}
		for (let i = audios.length - 1; i >= 0; i--) {
			if (!audios[i].isConnected) {
				disposeAudioPlayer(audios[i]);
				audios.splice(i, 1);
			}
		}
		for (let i = compactPictures.length - 1; i >= 0; i--) {
			if (!compactPictures[i].wrap.isConnected) {
				compactPictures[i].dispose();
				compactPictures.splice(i, 1);
			}
		}
		for (let i = mediaSubs.length - 1; i >= 0; i--) {
			if (!mediaSubs[i].el.isConnected) {
				mediaSubs[i].dispose();
				mediaSubs.splice(i, 1);
			}
		}
	}
	$effect(() => {
		// read `patchInput` for real: a bare `html;` is not a dependency, and a mention re-patch restores cached images synchronously
		const input = patchInput;
		const host = root;
		const owner = media;
		const live = streaming;
		if (!input || !host || !owner) return;
		const ctl = new AbortController();
		// the new HTML is put into the page after this effect runs: look for the picture slots once it is there
		void tick().then(() => {
			if (ctl.signal.aborted) return;
			pruneDetachedPlayers();
			if (!live) fillPictures(host, owner, ctl.signal);
		});
		return () => ctl.abort();
	});
	function mediaKey(owner: NonNullable<typeof media>, kind: "image" | "image-full" | "audio" | "video", path: string): string {
		const base = `${owner.base}\0${owner.id}\0${kind === "image" ? INLINE_IMAGE_MAX : kind}\0${path}`;
		const snap = kind === "image" || kind === "image-full" ? owner.snap : undefined;
		return snap ? `${base}\0${snap}` : base;
	}
	function loadSlotChecked(owner: NonNullable<typeof media>, kind: "image" | "audio" | "video", path: string): MediaLoader {
		return async (signal, etag) => {
			const res = await owner.api.fetchFileChecked(owner.id, path, signal, {
				...(kind === "image" ? { max: INLINE_IMAGE_MAX, snapshot: owner.snap } : {}),
				ifNoneMatch: etag,
			});
			if (res.status === "not_modified") return res;
			const blob = res.blob;
			if (blob.type.startsWith(`${kind}/`)) return res;
			if (kind === "image") throw new Error("Not an image");
			// Some servers return application/octet-stream; players need a media type to pick a decoder.
			return { status: "ok", blob: new Blob([blob], { type: kind === "video" ? "video/mp4" : "audio/mpeg" }), etag: res.etag };
		};
	}
	function loadFullImageChecked(owner: NonNullable<typeof media>, path: string): MediaLoader {
		return async (signal, etag) => {
			const res = await owner.api.fetchFileChecked(owner.id, path, signal, { ifNoneMatch: etag, snapshot: owner.snap });
			if (res.status === "not_modified") return res;
			if (res.blob.type.startsWith("image/")) return res;
			throw new Error("Not an image");
		};
	}
	// When workspace files change or a run finishes for this session, quietly revalidate visible images immediately and
	// defer off-screen images until they scroll into view via IntersectionObserver. A finished reply reads its own
	// snapshot, whose bytes cannot change, so nothing there is worth asking for again.
	$effect(() => {
		const host = root;
		const owner = media;
		if (!host || !owner || owner.snap) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let ctl: AbortController | undefined;
		const dirtyPaths = new Set<string>();

		const revalidatePath = (path: string, signal?: AbortSignal) => {
			const key = mediaKey(owner, "image", path);
			void sharedMedia.revalidate(key, loadSlotChecked(owner, "image", path), signal, { minIntervalMs: 0 }).catch(() => {});
		};

		const observer =
			typeof IntersectionObserver !== "undefined"
				? new IntersectionObserver(
						(entries) => {
							for (const entry of entries) {
								if (!entry.isIntersecting) continue;
								const img = entry.target as HTMLImageElement;
								const path = img.dataset.wdSrc;
								observer?.unobserve(img);
								if (path && dirtyPaths.delete(path)) {
									revalidatePath(path, ctl?.signal);
								}
							}
						},
						{ rootMargin: "200px 0px" },
					)
				: null;

		const off = sharedMedia.onSessionInvalidate(owner.id, () => {
			if (timer) clearTimeout(timer);
			timer = setTimeout(() => {
				timer = undefined;
				ctl?.abort();
				ctl = new AbortController();
				const seen = new Set<string>();
				for (const img of host.querySelectorAll<HTMLImageElement>("img.wd-pic[data-wd-src]")) {
					const path = img.dataset.wdSrc;
					if (!path || seen.has(path)) continue;
					seen.add(path);
					const rect = img.getBoundingClientRect();
					const laidOut = rect.width > 0 || rect.height > 0;
					const vh = typeof window !== "undefined" ? window.innerHeight : 900;
					const nearViewport = !laidOut || (rect.bottom >= -200 && rect.top <= vh + 200);
					if (nearViewport || !observer) {
						dirtyPaths.delete(path);
						revalidatePath(path, ctl.signal);
					} else {
						dirtyPaths.add(path);
						observer.observe(img);
					}
				}
			}, LIVE_REVALIDATE_DEBOUNCE_MS);
		});
		return () => {
			off();
			if (timer) clearTimeout(timer);
			ctl?.abort();
			observer?.disconnect();
			dirtyPaths.clear();
		};
	});
	$effect(() => {
		if (!root) return;
		return attachMarkdownCopy(root, () => ({ sessionId, mentions }));
	});
	function iconSvg(name: "download" | "copy" | "check"): SVGSVGElement {
		const el = document.createElementNS("http://www.w3.org/2000/svg", "svg");
		el.setAttribute("viewBox", "0 0 24 24");
		el.setAttribute("aria-hidden", "true");
		const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
		path.setAttribute("d", ICON_PATHS[name]);
		el.append(path);
		return el;
	}
	function setIcon(btn: HTMLElement, name: "download" | "copy" | "check") {
		btn.querySelector("path")?.setAttribute("d", ICON_PATHS[name]);
	}
	/** A save button: one save at a time, the glyph turns into a check for a moment, a failure is toasted. `save` resolves false when the dialog was cancelled. */
	function saveButton(className: string, save: () => Promise<boolean | void>): HTMLButtonElement {
		const btn = document.createElement("button");
		btn.type = "button";
		btn.className = `${className} tap`;
		btn.append(iconSvg("download"));
		const text = t("저장");
		btn.setAttribute("aria-label", text);
		btn.dataset.tip = text;
		let saving = false;
		let resetTimer: ReturnType<typeof setTimeout> | undefined;
		btn.addEventListener("click", async (e) => {
			e.stopPropagation(); // never opens the viewer
			e.preventDefault();
			if (saving || destroyed) return;
			saving = true;
			btn.disabled = true;
			btn.classList.add("saving");
			if (resetTimer) {
				clearTimeout(resetTimer);
				copyTimers.delete(resetTimer);
				resetTimer = undefined;
			}
			try {
				if ((await save()) !== false && !destroyed && btn.isConnected) {
					setIcon(btn, "check");
					btn.classList.add("done");
					const timer = setTimeout(() => {
						copyTimers.delete(timer);
						if (resetTimer === timer) resetTimer = undefined;
						setIcon(btn, "download");
						btn.classList.remove("done");
					}, 1400);
					resetTimer = timer;
					copyTimers.add(timer);
				}
			} catch (err) {
				if (!destroyed) app.toast(`${t("저장하지 못했습니다")}: ${errorText(err)}`, "error");
			} finally {
				saving = false;
				btn.disabled = false;
				btn.classList.remove("saving");
			}
		});
		return btn;
	}
	function remoteName(href: string, mimeType?: string): string {
		let name = "";
		try {
			const raw = decodeURIComponent(new URL(href).pathname.split("/").pop() ?? "");
			// Strip path separators, traversal segments, and control characters from untrusted URLs.
			const cleaned = raw.replace(/[/\\\x00-\x1f\x7f]/g, "").trim();
			if (cleaned && cleaned !== "." && cleaned !== "..") name = cleaned;
		} catch {
			/* fall through */
		}
		if (!name) name = "image";
		if (!/\.[a-z0-9]{1,8}$/i.test(name) && mimeType?.startsWith("image/")) {
			const ext = mimeType.split("/")[1]?.replace("jpeg", "jpg").replace(/[^a-z0-9].*$/i, "");
			if (ext) name = `${name}.${ext}`;
		}
		return name;
	}
	/** An <img> inside a wrapper that carries the save button; `save` gets the picture's current src. */
	function pictureWrap(img: HTMLImageElement, save: () => Promise<boolean | void>): HTMLSpanElement {
		const wrap = document.createElement("span");
		wrap.className = "wd-pic-wrap";
		wrap.append(img, saveButton("wd-media-dl", save));
		compactPictures.push({ wrap, dispose: watchCompactPicture(wrap, img) });
		return wrap;
	}
	async function savePicture(owner: NonNullable<typeof media>, path: string) {
		const full = await sharedMedia.revalidate(mediaKey(owner, "image-full", path), loadFullImageChecked(owner, path), undefined, { minIntervalMs: 0 });
		return saveFile(full, baseName(path));
	}
	function applyLoadedSlot(slot: HTMLElement, kind: "image" | "audio" | "video", src: string) {
		const path = slot.dataset.wdSrc ?? "";
		if (kind === "video") {
			const player: HTMLDivElement = videoPlayer(src, {
				filename: path ? baseName(path) : undefined,
				onExpand: () => openMessageMedia(player),
			});
			videos.push(player);
			if (path) player.dataset.wdSrc = path;
			slot.replaceWith(player);
		} else if (kind === "audio") {
			const name = path ? baseName(path) : "audio.mp3";
			const wrap = audioPlayer(src, {
				filename: name,
				onFeedback: (text, ok) => app.toast(text, ok ? "ok" : "error"),
			});
			audios.push(wrap);
			wrap.dataset.wdCopySrc = src;
			if (path) wrap.dataset.wdSrc = path;
			wrap.dataset.wdCopyName = name;
			slot.replaceWith(wrap);
		} else {
			const img = document.createElement("img");
			img.alt = slot.dataset.alt ?? "";
			img.decoding = "async";
			img.src = src;
			img.className = "wd-pic";
			if (slot.dataset.wdSrc) img.dataset.wdSrc = slot.dataset.wdSrc;
			const owner = media;
			if (owner && path) {
				const imgKey = mediaKey(owner, "image", path);
				const unsub = sharedMedia.subscribe(imgKey, (nextUrl) => {
					if (img.isConnected && img.src !== nextUrl) img.src = nextUrl;
				});
				mediaSubs.push({ el: img, dispose: unsub });
			}
			slot.replaceWith(
				pictureWrap(img, async () => {
					// the inline picture is downscaled: save the full version of the same picture
					if (owner && path) return savePicture(owner, path);
					return await saveFile(img.src, remoteName(img.src));
				}),
			);
		}
	}
	function loadSlot(slot: HTMLElement, owner: NonNullable<typeof media>, signal?: AbortSignal) {
		const path = slot.dataset.wdSrc!;
		const kind = slot.classList.contains("wd-img") ? "image" : slot.dataset.kind === "audio" ? "audio" : "video";
		const key = mediaKey(owner, kind, path);
		const cached = sharedMedia.peek(key);
		if (cached) {
			applyLoadedSlot(slot, kind, cached);
			// Revalidate in the background via ETag (304 = zero bytes, zero flicker; 200 = updates `img.src` / cache entry).
			void sharedMedia
				.revalidate(key, loadSlotChecked(owner, kind, path), signal, { minIntervalMs: REVALIDATE_MIN_INTERVAL_MS })
				.catch(() => {});
			return;
		}
		slot.classList.remove("missing");
		slot.classList.add("loading");
		slot.removeAttribute("role");
		slot.removeAttribute("tabindex");
		delete slot.dataset.tip;
		delete slot.dataset.tooLarge;
		void sharedMedia.get(key, loadSlotChecked(owner, kind, path), signal).then((src) => {
			if (signal?.aborted || !slot.isConnected) return;
			applyLoadedSlot(slot, kind, src);
		}).catch((error) => {
			if (signal?.aborted || !slot.isConnected) return;
			slot.classList.remove("loading");
			slot.classList.add("missing");
			slot.setAttribute("role", "button");
			slot.setAttribute("tabindex", "0");
			if (error instanceof ApiError && error.status === 413) {
				slot.dataset.tooLarge = "1";
				slot.dataset.tip = t("50 MB를 초과한 파일은 미리볼 수 없습니다.");
				slot.textContent = `${baseName(path)} · ${slot.dataset.tip}`;
			} else slot.dataset.tip = t("미디어를 불러오지 못했습니다 · 눌러서 다시 시도");
		});
	}
	/** More than four pictures: the fourth cell shows how many more there are (the rest are hidden until opened). */
	function setupGalleries(host: HTMLElement) {
		for (const g of host.querySelectorAll<HTMLElement>(".gallery:not([data-ready])")) {
			g.dataset.ready = "1";
			const more = (Number(g.dataset.count) || g.children.length) - 4;
			if (more <= 0) continue;
			const badge = document.createElement("span");
			badge.className = "gallery-more";
			badge.textContent = `+${more}`;
			g.append(badge);
		}
	}
	function fillPictures(host: HTMLElement, owner: NonNullable<typeof media>, signal: AbortSignal) {
		setupGalleries(host);
		for (const slot of host.querySelectorAll<HTMLElement>("span.wd-media[data-wd-src], span.wd-img[data-wd-src]")) {
			loadSlot(slot, owner, signal);
		}
	}
	const copyTimers = new Set<ReturnType<typeof setTimeout>>();
	let destroyed = false;
	onDestroy(() => {
		frames?.cancel();
		destroyed = true;
		for (const id of copyTimers) clearTimeout(id);
		copyTimers.clear();
		for (const player of videos) disposeVideoPlayer(player);
		videos.length = 0;
		for (const player of audios) disposeAudioPlayer(player);
		audios.length = 0;
		for (const pic of compactPictures) pic.dispose();
		compactPictures.length = 0;
		for (const sub of mediaSubs) sub.dispose();
		mediaSubs.length = 0;
	});

	/** Every picture and video of this message in one viewer, in document order, opened at `target`; full resolution is fetched/revalidated on demand. */
	function openMessageMedia(target: Element) {
		if (!root) return;
		const all = [...root.querySelectorAll<HTMLElement>("img.wd-pic, .wd-video-wrap")];
		const owner = media;
		const items = all.map((el): ViewerImage => {
			if (el instanceof HTMLImageElement) {
				const path = el.dataset.wdSrc;
				if (!owner || !path) {
					const rname = remoteName(el.src);
					return { src: el.src, mimeType: "image/*", ...(rname !== "image" ? { name: rname } : {}) };
				}
				const name = baseName(path);
				const fullKey = mediaKey(owner, "image-full", path);
				return {
					src: el.src,
					mimeType: "image/*",
					name,
					fileSessionId: owner.snap ? undefined : owner.id,
					loadFull: (signal?: AbortSignal) =>
						sharedMedia.revalidate(fullKey, loadFullImageChecked(owner, path), signal, { minIntervalMs: 0 }),
				};
			}
			const wrap = el as HTMLDivElement;
			const video = videoOf(wrap);
			const path = wrap.dataset.wdSrc;
			return {
				kind: "video",
				src: video?.src ?? "",
				mimeType: "video/*",
				name: path ? baseName(path) : undefined,
				getVideoState: () => {
					const st = readVideoState(wrap);
					video?.pause();
					return st;
				},
				syncVideoState: (st) => applyVideoState(wrap, st),
			};
		});
		const at = all.findIndex((el) => el === target);
		app.openImage(items, Math.max(0, at));
	}

	function pathMenus(host: HTMLElement) {
		const selector = "a.wd-file[data-file], .wd-file[role=button][data-file], img.wd-pic[data-wd-src], .wd-audio-wrap[data-wd-src], .wd-video-wrap[data-wd-src], .missing[data-wd-src]";
		return delegatePressMenu(host, (target) => {
			if (!mentions || !sessionId || pane.readonly || paneServer !== app.serverId || app.chatPeek) return;
			if (target.closest("input, button, select, [role=slider]")) return;
			const node = target.closest<HTMLElement>(selector);
			const sid = sessionId;
			if (!node) return;
			const owner = media;
			const path = node.dataset.wdSrc;
			const picture = owner?.snap && path && node.matches("img.wd-pic") ? {
				preview: () => openMessageMedia(node),
				save: async () => { await savePicture(owner, path); },
			} : undefined;
			return (pt: Point) => { void chatPath(node, pane, sid, pt, true, picture); };
		}, (target) => target.closest(selector) ?? target);
	}

	function onClick(e: MouseEvent) {
		const el = e.target as HTMLElement;
		if (mentions) {
			const mention = el.closest<HTMLButtonElement>("button[data-mention-id]");
			if (mention) {
				hideMentionHover();
				app.openMention(mentionTargetFrom(mention), { mod: e.ctrlKey || e.metaKey });
				return;
			}
			const skill = el.closest<HTMLButtonElement>("button[data-skill]");
			if (skill) {
				const name = skill.dataset.skill ?? "";
				if (/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) app.openSkills(sessionId, name);
				return;
			}
			const prompt = el.closest<HTMLButtonElement>("button[data-prompt]");
			if (prompt) {
				const name = prompt.dataset.prompt ?? "";
				if (/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) app.openTemplates(sessionId);
				return;
			}
		}
		const link = el.closest<HTMLAnchorElement>("a[data-settings]");
		if (link) {
			e.preventDefault();
			const to = settingsLink(link.dataset.settings ?? "");
			if (to) app.openSettings(to.tab, paneServer, to.focus);
			return;
		}
		const file = el.closest<HTMLElement>(mentions ? "a[data-file], .wd-file[role=button][data-file]" : "a[data-file]");
		if (file) {
			e.preventDefault();
			const path = file.dataset.file;
			if (sessionId && path && paneServer === app.serverId) {
				if (mentions && !pane.readonly && !app.chatPeek && !modalCount()) {
					const pt = contextPoint(e, file);
					void chatPath(file, pane, sessionId, { ...pt, touch: pt.touch || recentTouch() }, false);
					return;
				}
				const line = Number(file.dataset.line);
				const endLine = Number(file.dataset.endLine);
				app.openFile(sessionId, {
					path,
					name: baseName(path),
					...(Number.isSafeInteger(line) && line >= 1 ? { line } : {}),
					...(Number.isSafeInteger(endLine) && endLine >= line ? { endLine } : {}),
				});
			}
			return;
		}
		const copy = el.closest<HTMLButtonElement>("[data-copy]");
		if (copy) {
			const code = copy.closest(".codeblock")?.querySelector("code")?.textContent ?? "";
			void copyText(code).then((ok) => {
				copy.textContent = ok ? t("복사됨") : t("실패");
				const timer = setTimeout(() => {
					copyTimers.delete(timer);
					copy.textContent = t("복사");
				}, 1400);
				copyTimers.add(timer);
			});
			return;
		}
		const pic = el.closest<HTMLImageElement>("img.wd-pic");
		if (pic && root) {
			openMessageMedia(pic);
			return;
		}
		const retry = el.closest<HTMLElement>(".wd-img.missing[data-wd-src], .wd-media.missing[data-wd-src]");
		if (retry && media) {
			if (retry.dataset.tooLarge && mentions && !pane.readonly && !app.chatPeek && !modalCount()) {
				void chatPath(retry, pane, media.id, contextPoint(e, retry), true);
				return;
			}
			loadSlot(retry, media);
			return;
		}
		const remote = el.closest<HTMLButtonElement>("button[data-img-src]");
		if (remote) {
			const remoteSrc = remote.dataset.imgSrc?.trim();
			if (!remoteSrc) return;
			// Explicit consent: only now is the remote image requested.
			const img = document.createElement("img");
			img.referrerPolicy = "no-referrer";
			img.alt = remote.dataset.alt ?? "";
			img.decoding = "async";
			img.src = remoteSrc;
			img.className = "wd-pic";
			// saving fetches the URL again without referrer/credentials: a server that blocks CORS ends in the error toast
			remote.replaceWith(
				pictureWrap(img, async () => {
					const blob = await sourceBlob(remoteSrc);
					return await saveFile(blob, remoteName(remoteSrc, blob.type));
				}),
			);
			return;
		}
		const a = el.closest<HTMLAnchorElement>("a[data-ext]");
		if (a) {
			e.preventDefault();
			if (isSafeExternalUrl(a.href)) void openExternal(a.href);
		}
	}
	function onContextMenu(e: MouseEvent) {
		if (!mentions) return;
		const mention = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>("button[data-mention-id]");
		if (!mention) return;
		openMentionMenu(e, mentionTargetFrom(mention), {
			label: mention.textContent?.trim() || "",
			currentSessionId: sessionId,
		});
	}
	function onPointerOver(e: PointerEvent) {
		if (!mentions || e.pointerType !== "mouse") return;
		const mention = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>("button[data-mention-id]");
		if (!mention) return;
		showMentionHover(mention, mentionTargetFrom(mention), mention.textContent?.trim() || "");
	}
	function onPointerOut(e: PointerEvent) {
		if (!mentions || e.pointerType !== "mouse") return;
		const from = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>("button[data-mention-id]");
		if (!from) return;
		const to = (e.relatedTarget as HTMLElement | null)?.closest<HTMLButtonElement>("button[data-mention-id]");
		if (to !== from) scheduleMentionHoverHide();
	}
	function onKeyDown(e: KeyboardEvent) {
		if (e.key !== "Enter" && e.key !== " ") return;
		const fileChip = mentions ? (e.target as HTMLElement | null)?.closest<HTMLElement>(".wd-file[role=button]") : null;
		if (fileChip) {
			e.preventDefault();
			fileChip.click();
			return;
		}
		const retry = (e.target as HTMLElement | null)?.closest<HTMLElement>(".wd-img.missing[data-wd-src], .wd-media.missing[data-wd-src]");
		if (retry && media) {
			e.preventDefault();
			retry.click();
		}
	}
</script>

<!-- Delegated click/hover/context-menu for the links and buttons inside the rendered HTML: those are focusable and keyboard-activated themselves. -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="md" class:streaming bind:this={root} onclick={onClick} oncontextmenu={onContextMenu} onpointerover={onPointerOver} onpointerout={onPointerOut} onkeydown={onKeyDown} use:pathMenus use:patchHtml={patchInput}></div>

<style>
	/* A message body fills its line: Korean breaks between syllables (not app.css keep-all, which left a long Korean word's
	   width empty at the right edge), and a word wider than the line breaks anywhere */
	.md {
		min-width: 0;
		word-break: normal;
		overflow-wrap: anywhere;
		line-height: 24px; /* whole-pixel line box (vs body's 23.25px) so streaming growth keeps scroll heights integer */
	}
	.md :global(> :first-child),
	.md :global(:is(li, blockquote) > :first-child) {
		margin-top: 0;
	}
	.md :global(> :last-child),
	.md :global(:is(li, blockquote) > :last-child) {
		margin-bottom: 0;
	}
	.md :global(a) {
		color: var(--primary);
		text-decoration: underline;
		text-decoration-color: color-mix(in srgb, currentColor 55%, transparent);
		text-underline-offset: 3px;
		transition: text-decoration-color var(--motion-fast) var(--ease-std);
	}
	@media (hover: hover) {
		.md :global(a:hover) {
			text-decoration-color: currentColor;
		}
	}
	/* Block rhythm in px on the 4px scale: 12 between blocks, a heading 24 above / 8 below (em values gave 12.75 / 14.25 / 23.8 / 9.1). */
	.md :global(p) {
		margin: 0 0 12px;
	}
	.md :global(:is(h1, h2, h3, h4, h5, h6)) {
		margin: 24px 0 8px;
		font-size: 1em;
		line-height: 24px;
		font-weight: 650;
	}
	.md :global(h1) {
		font-size: 1.4em;
		line-height: 28px;
	}
	.md :global(h2) {
		font-size: 1.22em;
	}
	.md :global(h3) {
		font-size: 1.08em;
	}
	.md :global(ul),
	.md :global(ol) {
		margin: 0 0 12px;
		padding-left: 24px;
	}
	.md :global(li),
	.md :global(li > :is(p, ul, ol)) {
		margin: 4px 0;
	}
	.md :global(blockquote) {
		margin: 0 0 12px;
		padding-left: 12px;
		border-left: 4px solid var(--border-strong);
		color: var(--text-dim);
	}
	.md :global(hr) {
		border: 0;
		border-top: 1px solid var(--border);
		margin: 24px 0;
	}
	.md :global(:not(pre) > code) {
		font-family: var(--mono);
		font-size: 0.88em;
		padding: 0.15em 0.4em; /* inline code: sized with the surrounding text (a heading's code grows with it) */
		border-radius: var(--radius-xs);
		background: var(--bg-elev);
		border: 1px solid var(--border);
		line-height: 1.4; /* keep the mono baseline within a 24px prose line */
		/* Leave box-decoration-break at slice as on .wd-file: cloned padding overflowed by 5px. */
	}
	.md :global(.codeblock) {
		margin: 0 0 12px;
		border: 1px solid var(--border);
		border-radius: var(--radius);
		background: var(--bg-code);
		overflow: hidden;
	}
	.md :global(.codehead) {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 8px;
		padding: 4px 4px 4px 12px;
		font-size: var(--fs-xs);
		line-height: 20px;
		color: var(--text-dim);
		border-bottom: 1px solid var(--border);
		font-family: var(--mono);
	}
	.md :global(.codehead > span) {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.md :global(.copy) {
		flex: none;
		min-width: 56px; /* keep the language label still when Copy becomes Copied */
		text-align: right; /* 8px + header inset = the same 12px as the language on the left */
		white-space: nowrap;
		font-family: var(--font);
		font-size: var(--fs-xs);
		padding: 4px 8px;
		border-radius: var(--radius-sm);
		color: var(--text-dim);
	}
	@media (pointer: coarse) {
		.md :global(.copy) {
			position: relative;
			padding-block: 8px;
		}
		.md :global(.copy::after) {
			content: "";
			position: absolute;
			inset: -4px 0; /* 36px plus the two 4px header insets: 44px without reaching the code */
		}
	}
	@media (hover: hover) {
		.md :global(.copy:hover) {
			color: var(--text);
			background: var(--bg-hover);
		}
	}
	.md :global(.copy:is(:active, [data-touch-press])) {
		background: var(--bg-active);
	}
	.md :global(:is(pre, .tablewrap):focus-visible) {
		outline-offset: -2px; /* the code block clips outside focus rings */
	}
	.md :global(.codeblock > pre) {
		/* Follow the clipping edge at both lower corners of the keyboard focus ring. */
		border-radius: 0 0 calc(var(--radius) - 1px) calc(var(--radius) - 1px);
	}
	.md :global(pre) {
		margin: 0;
		padding: 12px;
		overflow-x: auto;
		overflow-y: hidden;
		-webkit-overflow-scrolling: touch;
		font-family: var(--mono);
		font-size: var(--fs-sm);
		line-height: 20px; /* whole-pixel line box (vs 20.15px at 1.55) so streaming code blocks keep scroll heights integer */
		tab-size: 2;
	}
	.md :global(pre code) {
		font-family: inherit;
		white-space: pre;
	}
	.md :global(.tablewrap) {
		container-type: inline-size;
		overflow-x: auto;
		overflow-y: hidden;
		margin: 0 0 12px;
		border: 1px solid var(--border);
		border-radius: var(--radius);
	}
	.md :global(table) {
		border-collapse: collapse;
		width: max-content;
		min-width: 100%;
		font-size: 0.93em;
		line-height: 20px;
		font-variant-numeric: tabular-nums;
	}
	.md :global(th),
	.md :global(td) {
		padding: 8px 12px;
		text-align: left;
		vertical-align: top;
		border-bottom: 1px solid var(--border);
		/* Keep short values together, but fit a long description inside even a split pane. */
		max-width: min(48ch, 88cqi);
		word-break: keep-all;
	}
	@container (max-width: 480px) {
		.md :global(th),
		.md :global(td) {
			padding-inline: 8px;
		}
	}
	.md :global(tr:last-child td) {
		border-bottom: 0;
	}
	.md :global(th) {
		background: var(--bg-group);
		font-weight: 600;
	}
	.md :global(img) {
		max-width: 100%;
		border-radius: var(--radius);
	}
	/* Matches TokenText's `.tok.file` chip: monochrome file glyph, an inline box that continues the line and wraps its path
	   at the right edge instead of jumping whole to the next line. Sliced, not cloned: Chrome breaks the line without the
	   cloned end padding, so a cloned fragment ran 5px past the column; a sliced one ends flush, open at the break. */
	.md :global(:is(a, span).wd-file) {
		display: inline;
		padding: 1px 0.4em; /* inline box: font content area 18 + 2 = the 20px chip; em sides scale with the text */
		word-break: break-all; /* a path has no word to keep: fill the line, then continue on the next */
		border-radius: var(--radius-xs);
		background: color-mix(in srgb, var(--mark-file) 12%, transparent);
		box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--mark-file) 22%, transparent);
		color: inherit;
		font: inherit;
		text-decoration: none;
		font-size: 0.88em;
		line-height: 18px; /* whole-pixel 20px box (18 + 2 padding), matching TokenText */
		vertical-align: middle; /* box-centred so icon-bearing chips and text-only @mentions share one y-axis */
		position: relative;
		top: -1px; /* measured: lifts middle (x-height/2) onto the 24px line and Hangul ink centre */
		cursor: pointer;
		transition: none; /* instant hover tint avoids GPU background-color layer promotion snapping inline chips by 1px */
	}
	.md :global(.wd-file), .md :global([data-wd-src]) {
		-webkit-touch-callout: none;
	}
	.md :global(:is(a, span).wd-file::before) {
		content: "";
		display: inline-block;
		margin-right: 4px;
		vertical-align: -1px; /* measured: glyph centre on the label's ink */
		width: 12px;
		height: 12px;
		background: currentColor;
		opacity: 0.7;
		-webkit-mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23000' stroke-width='1.9' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M7 3h7l5 5v13H7zM14 3v5h5'/%3E%3C/svg%3E") center / contain no-repeat;
		mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23000' stroke-width='1.9' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M7 3h7l5 5v13H7zM14 3v5h5'/%3E%3C/svg%3E") center / contain no-repeat;
	}
	.md :global(:is(a, span).wd-file[data-file$="/"]::before) {
		mask-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.9' stroke-linejoin='round'%3E%3Cpath d='M2 6a2 2 0 0 1 2-2h5l3 3h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2z'/%3E%3C/svg%3E");
	}
	.md :global(a.wd-file.result-card) {
		display: grid;
		grid-template-columns: 20px minmax(0, 1fr);
		align-items: center;
		gap: 4px 12px;
		width: min(100%, 400px);
		top: 0;
		padding: 12px;
		border: 1px solid var(--border);
		border-radius: var(--radius-sm);
		box-shadow: none;
		background: var(--bg-group);
		font-size: var(--fs-sm);
		line-height: 20px;
		font-weight: 500;
	}
	.md :global(a.wd-file.result-card::before) {
		grid-row: 1 / 3;
		width: 20px;
		height: 20px;
		margin: 0;
		top: 0;
	}
	.md :global(.result-card > span) {
		white-space: nowrap;
		text-overflow: ellipsis;
		overflow: hidden;
	}
	.md :global(.result-card .result-path) {
		color: var(--text-dim);
		font-weight: 400;
		font-size: var(--fs-2xs);
		line-height: 16px;
	}
	.md :global(:is(a, span).wd-file .wd-dir) {
		opacity: 0.68;
	}
	.md :global(a.wd-file code) {
		padding: 0;
		border: 0;
		background: none;
		font-size: inherit;
		line-height: inherit;
	}
	@media (hover: hover) {
		.md :global(:is(a, span).wd-file:hover) {
			background: color-mix(in srgb, var(--mark-file) 22%, transparent);
		}
	}
	/* Matches TokenText's `.tok.mention` and `.tok.skill` chips: neutral @session / @group, sky self @session, and accent /skill: & /prompt: marks. */
	.md :global(.wd-mention),
	.md :global(button.wd-skill),
	.md :global(button.wd-prompt) {
		--hue: var(--mark-mention);
		display: inline-flex;
		align-items: center;
		gap: 4px;
		max-width: 100%;
		padding: 1px 0.4em; /* em sides scale with the text, like inline code and TokenText */
		border-radius: var(--radius-xs);
		background: color-mix(in srgb, var(--hue) 12%, transparent);
		box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--hue) 22%, transparent);
		color: inherit;
		font: inherit;
		font-size: 0.88em;
		font-weight: 600;
		line-height: 18px; /* whole-pixel 20px box (18 + 2 padding), matching TokenText */
		vertical-align: middle; /* box-centred so icon-bearing chips and text-only @mentions share one y-axis */
		position: relative;
		top: -1px; /* measured: lifts middle (x-height/2) onto the 24px line and Hangul ink centre */
		transition: none; /* instant hover tint avoids GPU background-color layer promotion snapping inline chips by 1px */
	}
	.md :global(button.wd-mention),
	.md :global(button.wd-skill),
	.md :global(button.wd-prompt) {
		cursor: pointer;
	}
	.md :global(.wd-mention) {
		color: var(--hue);
	}
	.md :global(.wd-mention.wd-self) {
		--hue: var(--mark-mention-self);
		cursor: default;
	}
	.md :global(.wd-mention.wd-closed) {
		--hue: var(--mark-mention-closed);
		font-weight: 500;
		background: color-mix(in srgb, var(--hue) 8%, transparent);
		box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--hue) 26%, transparent);
	}
	.md :global(button.wd-mention[data-activity]::before) {
		content: "";
		flex: none;
		width: 6px;
		height: 6px;
		border-radius: var(--radius-pill);
	}
	.md :global(button.wd-mention[data-activity="working"]::before) {
		background: var(--working);
		animation: wd-dot-pulse var(--anim-working-duration) var(--anim-working-ease) infinite;
	}
	.md :global(button.wd-mention[data-activity="asking"]::before) {
		background: var(--warn);
		animation: wd-dot-pulse var(--anim-working-duration) var(--anim-working-ease) infinite;
	}
	.md :global(button.wd-mention[data-activity="done"]::before) {
		background: var(--ok);
	}
	.md :global(button.wd-mention[data-activity="failed"]::before) {
		background: var(--danger);
	}
	@keyframes wd-dot-pulse {
		0%, 100% { opacity: 1; }
		50% { opacity: var(--anim-working-dim); }
	}
	@media (prefers-reduced-motion: reduce) {
		.md :global(button.wd-mention[data-activity]::before) {
			animation: none;
		}
	}
	.md :global(button.wd-skill),
	.md :global(button.wd-prompt) {
		--hue: var(--accent);
	}
	.md :global(button.wd-skill::before),
	.md :global(button.wd-prompt::before) {
		content: "";
		flex: none;
		width: 12px;
		height: 12px;
		background: currentColor;
		opacity: 0.7;
	}
	.md :global(button.wd-skill::before) {
		-webkit-mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23000' stroke-width='1.9' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M12 7c-1.6-1.4-3.7-2-7-2v13c3.3 0 5.4.6 7 2 1.6-1.4 3.7-2 7-2V5c-3.3 0-5.4.6-7 2zM12 7v13'/%3E%3C/svg%3E") center / contain no-repeat;
		mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23000' stroke-width='1.9' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M12 7c-1.6-1.4-3.7-2-7-2v13c3.3 0 5.4.6 7 2 1.6-1.4 3.7-2 7-2V5c-3.3 0-5.4.6-7 2zM12 7v13'/%3E%3C/svg%3E") center / contain no-repeat;
	}
	.md :global(button.wd-prompt::before) {
		-webkit-mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23000' stroke-width='1.9' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M5 8l5 4-5 4M12 17h7'/%3E%3C/svg%3E") center / contain no-repeat;
		mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23000' stroke-width='1.9' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M5 8l5 4-5 4M12 17h7'/%3E%3C/svg%3E") center / contain no-repeat;
	}
	.md :global(.wd-mention .wd-lbl),
	.md :global(button.wd-skill .wd-lbl),
	.md :global(button.wd-prompt .wd-lbl) {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	@media (hover: hover) {
		.md :global(button.wd-mention:hover),
		.md :global(button.wd-skill:hover),
		.md :global(button.wd-prompt:hover) {
			background: color-mix(in srgb, var(--hue) 22%, transparent);
		}
	}
	.md :global(.wd-media) {
		color: var(--text-faint);
		font-size: var(--fs-xs);
	}
	/* the video player (lib/video-view.ts) is styled in app.css; a message only gives it room */
	.md :global(.wd-video-wrap) {
		margin: 0 0 12px;
	}
	/* the audio player and its buttons (`.wd-audio-wrap`) are styled in app.css */
	.md :global(.wd-img) {
		color: var(--text-faint);
		font-size: var(--fs-xs);
		line-height: 20px;
	}
	.md :global(.wd-img.loading),
	.md :global(.wd-media.loading) {
		animation: wd-pulse 1.4s ease-in-out infinite;
	}
	.md :global(.wd-img.missing),
	.md :global(.wd-media.missing) {
		color: var(--text-dim);
		text-decoration: underline;
		text-decoration-style: dashed;
		cursor: pointer;
	}
	@keyframes wd-pulse {
		0%,
		100% {
			opacity: 0.55;
		}
		50% {
			opacity: 1;
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.md :global(.wd-img.loading),
		.md :global(.wd-media.loading) {
			animation: none;
		}
	}
	.md :global(.wd-pic) {
		display: block;
		max-height: 420px;
		cursor: zoom-in;
	}
	/* several pictures at a glance, like a social-media post: 2 side by side, 3 = one big + two, 4+ = 2x2 with "+N" */
	.md :global(.gallery) {
		position: relative;
		display: grid;
		grid-template-columns: 1fr 1fr;
		grid-template-rows: 1fr 1fr;
		gap: 4px;
		height: 340px; /* fixed so the grid does not jump while the pictures load */
		margin: 0 0 12px;
		overflow: hidden;
		border-radius: var(--radius);
	}
	.md :global(.gallery[data-count="2"]) {
		grid-template-rows: 1fr;
		height: 260px;
	}
	.md :global(.gallery[data-count="3"] > :first-child) {
		grid-row: 1 / 3;
	}
	.md :global(.gallery > :nth-child(n + 5):not(.gallery-more)) {
		display: none;
	}
	.md :global(.gallery > .wd-pic-wrap) {
		display: block;
		width: 100%;
		height: 100%;
		min-width: 0;
		min-height: 0;
		border-radius: 0;
	}
	.md :global(.gallery > .wd-pic-wrap > .wd-pic) {
		display: block;
		width: 100%;
		height: 100%;
		max-height: none;
		border-radius: 0;
		object-fit: cover;
	}
	/* the "+N" cell covers the fourth picture: its save button would sit under the badge */
	.md :global(.gallery:has(> .gallery-more) > .wd-pic-wrap:nth-child(4) > .wd-media-dl) {
		display: none;
	}
	.md :global(.gallery > .wd-img) {
		display: grid;
		place-items: center;
		min-width: 0;
		min-height: 0;
		width: 100%;
		height: 100%;
		max-height: none;
		background: var(--bg-elev);
		border-radius: 0;
		object-fit: cover;
	}
	.md :global(.gallery > .gallery-more) {
		position: absolute;
		right: 0;
		bottom: 0;
		width: calc(50% - 2px); /* matches the 4px gallery grid gap (gap / 2) */
		height: calc(50% - 2px);
		display: grid;
		place-items: center;
		color: #fff;
		font-size: 1.6em;
		font-weight: 600;
		background: rgba(0, 0, 0, 0.5);
		pointer-events: none;
	}
	.md :global(.remote-img) {
		display: inline-block;
		max-width: 100%;
		height: 28px;
		line-height: 26px; /* 26 + 2 border = 28px single-line pill */
		padding: 0 8px;
		border: 1px dashed var(--border-strong);
		border-radius: var(--radius-pill);
		background: transparent;
		color: var(--text-dim);
		font: inherit;
		font-size: var(--fs-xs);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		vertical-align: middle;
		cursor: pointer;
	}
	@media (hover: hover) {
		.md :global(.remote-img:hover) {
			color: var(--text);
			border-color: var(--text-dim);
		}
	}

	/* Blinking caret at the very end of the text while the model is still writing. It has to sit inline in the last text
	   block: on a list (`ul`/`ol`) as a direct `::after` it became a block of its own under the list, one line taller, and
	   vanished when the next paragraph started (the whole reply jumped by a line). Down to three list levels; the caret is
	   left out where the last thing is a code block or table. Blinking only toggles visibility, so it never moves layout. */
	.md.streaming :global(> :is(p, h1, h2, h3, h4, h5, h6):last-child)::after,
	.md.streaming :global(> blockquote:last-child > p:last-child)::after,
	.md.streaming :global(> :is(ul, ol):last-child > li:last-child:not(:has(> :is(ul, ol, p, pre, table, blockquote, .codeblock, .tablewrap))))::after,
	.md.streaming :global(> :is(ul, ol):last-child > li:last-child > p:last-child)::after,
	.md.streaming :global(> :is(ul, ol):last-child > li:last-child > :is(ul, ol):last-child > li:last-child:not(:has(> :is(ul, ol, p, pre, table, blockquote, .codeblock, .tablewrap))))::after,
	.md.streaming :global(> :is(ul, ol):last-child > li:last-child > :is(ul, ol):last-child > li:last-child > p:last-child)::after,
	.md.streaming :global(> :is(ul, ol):last-child > li:last-child > :is(ul, ol):last-child > li:last-child > :is(ul, ol):last-child > li:last-child:not(:has(> :is(ul, ol, p, pre, table, blockquote, .codeblock, .tablewrap))))::after,
	.md.streaming :global(> :is(ul, ol):last-child > li:last-child > :is(ul, ol):last-child > li:last-child > :is(ul, ol):last-child > li:last-child > p:last-child)::after {
		content: "";
		/* Keep the inline position after the last glyph, without wrapping a full line just for the caret. */
		position: absolute;
		pointer-events: none;
		width: 4px;
		height: 1em;
		margin-top: calc((1lh - 1em) / 2); /* vertically centred within the current line */
		border-radius: 2px;
		background: var(--primary);
		animation: caret 1s steps(2, start) infinite;
	}
	/* `text-wrap: balance` (app.css) re-splits a heading's lines on every token, so its words jump between lines while it is written */
	.md.streaming :global(> :last-child:is(h1, h2, h3, h4)) {
		text-wrap: wrap;
	}
	@keyframes caret {
		to {
			visibility: hidden;
		}
	}
</style>
