<script lang="ts">
	import { onDestroy, tick, untrack } from "svelte";
	import { SvelteMap } from "svelte/reactivity";
	import { ApiError, errorText, type ChatMedia } from "../../lib/api";
	import { dayLabel, dayStart } from "../../lib/format";
	import { gridStep } from "../../lib/grid-nav";
	import { localeTag, t } from "../../lib/i18n";
	import { MediaUrls, SharedMediaCache, sharedMedia } from "../../lib/media-urls";
	import { sessionTitle } from "../../lib/session-title";
	import { app } from "../../lib/store.svelte";
	import type { MediaFilter, MessageTarget } from "../../lib/store/ui-overlay.svelte";
	import { today } from "../../lib/today.svelte";
	import Button from "../ui/Button.svelte";
	import DialogBody from "../ui/DialogBody.svelte";
	import EmptyState from "../ui/EmptyState.svelte";
	import Icon from "../ui/Icon.svelte";
	import Modal from "../ui/Modal.svelte";
	import Notice from "../ui/Notice.svelte";
	import Segmented from "../ui/Segmented.svelte";

	/** Every picture and video of one conversation, newest first: a tile goes to where it was sent, its corner button opens the viewer. */
	let { target, onclose }: { target: { serverId: string; id: string; at?: MessageTarget }; onclose: () => void } = $props();
	const { serverId, id, at } = untrack(() => target);
	const link = $derived(app.links[serverId]);
	const THUMB_MAX = 480;

	let items = $state.raw<ChatMedia[]>([]);
	let cursor = $state<number | null>(null);
	let loading = $state(false);
	let error = $state("");
	/** `null` = the file could not be loaded (deleted, moved) */
	const thumbs = new SvelteMap<string, string | null>();
	// The dialog's own URLs: a long gallery must not push the open chats' pictures out of the shared cache.
	const urls = new MediaUrls();
	// Like message uploads, keep loaded tiles until the dialog closes. Only working files can change.
	const files = new SharedMediaCache(Infinity);
	const off = sharedMedia.onSessionInvalidate(id, () => files.invalidateSession(id));
	const ctl = new AbortController();
	onDestroy(() => {
		ctl.abort();
		off();
		files.dispose();
		urls.dispose();
	});

	const snapshotOf = (m: ChatMedia) => m.role === "assistant" && m.kind === "image" ? `${m.seq}-${m.ts ?? 0}` : undefined;
	const keyOf = (m: Pick<ChatMedia, "seq" | "path" | "image">) => `${m.seq}:${m.path ?? m.image}`;
	let filter = $state<MediaFilter>(at?.gallery ?? "all");
	const mixed = $derived(items.some((m) => m.kind === "image") && items.some((m) => m.kind === "video"));
	const shown = $derived(filter === "all" ? items : items.filter((m) => m.kind === filter));
	let list = $state<HTMLElement>();
	const days = $derived.by(() => {
		const out: { day: number; items: ChatMedia[] }[] = [];
		for (const m of shown) {
			const day = m.ts ? dayStart(m.ts) : 0;
			const group = out[out.length - 1];
			if (group?.day === day) group.items.push(m);
			else out.push({ day, items: [m] });
		}
		return out;
	});

	/** `until`: keep paging back until this message is listed. */
	async function load(before?: number, until?: number) {
		const api = link?.api;
		if (!api || loading) return;
		loading = true;
		error = "";
		try {
			let next = before;
			for (;;) {
				const page = await api.chatMedia(id, next, ctl.signal);
				if (ctl.signal.aborted) return;
				items = [...items, ...page.items];
				cursor = page.before;
				// a long stretch without media comes back empty: keep looking
				const enough = until === undefined ? page.items.length > 0 : (items.at(-1)?.seq ?? Infinity) <= until;
				if (enough || cursor === null || (next !== undefined && cursor >= next)) break;
				next = cursor;
			}
		} catch (e) {
			if (!ctl.signal.aborted) error = e instanceof ApiError && e.status === 404 ? t("이 서버는 아직 이 기능을 지원하지 않습니다. 서버를 업데이트하세요") : errorText(e);
		} finally {
			loading = false;
		}
	}
	untrack(() => void load(undefined, at?.seq).then(async () => {
		if (!at || ctl.signal.aborted) return;
		await tick();
		const tile = list?.querySelector<HTMLElement>(`[data-key="${CSS.escape(keyOf(at))}"]`);
		tile?.scrollIntoView({ block: "center" });
		tile?.focus({ preventScroll: true });
	}));

	/** Calls `run` once when `node` comes near the visible part of the dialog's scrolling body. */
	function whenNear(node: HTMLElement, run: () => void) {
		const io = new IntersectionObserver((entries) => {
			if (!entries.some((e) => e.isIntersecting)) return;
			io.disconnect();
			run();
		}, { root: node.closest(".dbody"), rootMargin: "300px 0px" });
		io.observe(node);
		return { destroy: () => io.disconnect() };
	}

	function onkeydown(e: KeyboardEvent) {
		if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || !(e.target as Element).matches(".open")) return;
		const tiles = Array.from(list!.querySelectorAll<HTMLElement>(".open"));
		const next = gridStep(e.key, tiles.indexOf(e.target as HTMLElement), tiles.map((el) => el.getBoundingClientRect()));
		if (next === null) return;
		e.preventDefault();
		tiles[next]!.focus();
	}

	function urlOf(m: ChatMedia, max?: number, signal?: AbortSignal): Promise<string> {
		const api = link?.api;
		if (!api) return Promise.reject(new Error("offline"));
		const { path } = m;
		if (path === undefined) {
			return urls.get(`${max ?? "full"}:${keyOf(m)}`, async (s) => {
				const blob = await api.messageImage(id, m.seq, m.image ?? 0, s, max);
				if (!blob.type.startsWith("image/")) throw new Error("Not an image");
				return blob;
			});
		}
		const snapshot = snapshotOf(m);
		const key = `${api.baseUrl}\0${id}\0${max ?? "full"}\0${path}\0${snapshot ?? ""}`;
		return files.get(key, async (s, etag) => {
			const res = await api.fetchFileChecked(id, path, s, { max, ifNoneMatch: etag, snapshot });
			if (res.status === "not_modified" || res.blob.type.startsWith(`${m.kind}/`)) return res;
			if (m.kind === "image") throw new Error("Not an image");
			return { ...res, blob: new Blob([res.blob], { type: m.mimeType }) };
		}, signal);
	}

	/** Re-arm lazy loading after a write so a long gallery only rechecks nearby tiles. */
	function lazyThumb(node: HTMLElement, m: ChatMedia) {
		if (m.kind === "video") return;
		const observe = () => whenNear(node, () => {
			urlOf(m, THUMB_MAX).then((url) => thumbs.set(keyOf(m), url), () => { if (!ctl.signal.aborted) thumbs.set(keyOf(m), null); });
		});
		let observer = observe();
		const stop = m.path && !snapshotOf(m) && files.onSessionInvalidate(id, () => {
			observer.destroy();
			observer = observe();
		});
		return { destroy() { observer.destroy(); if (stop) stop(); } };
	}

	function locate(m: ChatMedia) {
		app.viewer = null;
		onclose();
		void app.jumpToMessage(serverId, id, { seq: m.seq, path: m.path, image: m.image, gallery: filter });
	}

	function open(m: ChatMedia) {
		app.openImage(shown.map((x) => ({
			kind: x.kind,
			src: thumbs.get(keyOf(x)) ?? "",
			mimeType: x.mimeType,
			...(x.path !== undefined ? { name: x.name, fileSessionId: snapshotOf(x) ? undefined : id } : {}),
			loadFull: (signal?: AbortSignal) => urlOf(x, undefined, signal),
			onLocate: () => locate(x),
		})), shown.indexOf(m));
	}
</script>

<Modal {onclose} closeShortcut="chatMedia" width="xl" roomy safeArea title={t("미디어 모아보기")} sub={sessionTitle(link?.sessionById.get(id)?.title)}>
	<DialogBody busy={loading}>
		{#if mixed}
			<div class="filter">
				<Segmented size="sm" full={false} label={t("미디어 종류")} value={filter} options={[{ id: "all", label: t("전체") }, { id: "image", label: t("이미지만") }, { id: "video", label: t("동영상만") }]} onchange={(v) => (filter = v)} />
			</div>
		{/if}
		<!-- arrow keys move between the tiles, which are buttons of their own -->
		<!-- svelte-ignore a11y_no_static_element_interactions -->
		<div bind:this={list} {onkeydown}>
		{#each days as group (group.items[0] && keyOf(group.items[0]))}
			{#if group.day}<h3>{dayLabel(group.day, localeTag(), today.day)}</h3>{/if}
			<ul>
				{#each group.items as m (keyOf(m))}
					{@const thumb = thumbs.get(keyOf(m))}
					{@const locateLabel = t("대화에서 보기: {name}", { name: m.name })}
					<li use:lazyThumb={m}>
						<button
							type="button" class="open" data-key={keyOf(m)} onclick={() => locate(m)} data-tip={m.name}
							aria-label={thumb === null ? `${locateLabel} · ${t("불러오지 못함")}` : locateLabel}
						>
							{#if thumb}
								<img src={thumb} alt="" decoding="async" onerror={() => thumbs.set(keyOf(m), null)} />
							{:else if m.kind === "video" || thumb === null}
								{@const suffix = m.name.match(/\.[a-z0-9]{1,12}$/i)?.[0] ?? ""}
								<span class="ph">
									{#if thumb === null}
										<span class="unavailable">{t("불러오지 못함")}</span>
									{:else}
										<Icon name="play" />
									{/if}
									<span class="name"><span class="stem">{m.name.slice(0, m.name.length - suffix.length)}</span>{suffix}</span>
								</span>
							{/if}
						</button>
						<button type="button" class="wd-media-dl tap" onclick={() => open(m)} aria-label={t("{name} 크게 보기", { name: m.name })} data-tip={t("크게 보기")}><Icon name="expand" /></button>
					</li>
				{/each}
			</ul>
		{/each}
		</div>
		{#if error}
			<Notice tone="danger" role="alert">
				{error}
				{#snippet action()}<Button size="sm" onclick={() => void load(cursor ?? undefined)}>{t("다시 시도")}</Button>{/snippet}
			</Notice>
		{:else if loading}
			<EmptyState loading tone="plain" />
		{:else if cursor !== null}
			<div class="more" use:whenNear={() => void load(cursor!)}><Button size="sm" onclick={() => void load(cursor!)}>{t("더 보기")}</Button></div>
		{:else if !items.length}
			<EmptyState>{t("이 대화에는 이미지나 동영상이 없습니다")}</EmptyState>
		{/if}
	</DialogBody>
</Modal>

<style>
	.filter {
		display: flex;
		margin-bottom: 16px;
	}
	h3 {
		margin: 0 0 8px;
		font-size: var(--fs-sm);
		font-weight: 500;
		line-height: 20px;
		color: var(--text-dim);
	}
	ul {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(132px, 1fr));
		gap: 8px;
		margin: 0 0 16px;
		padding: 0;
		list-style: none;
	}
	li {
		position: relative;
		min-width: 0;
		aspect-ratio: 1;
	}
	.open {
		display: block;
		width: 100%;
		height: 100%;
		padding: 0;
		overflow: hidden;
		border: 1px solid var(--border);
		border-radius: var(--radius-sm);
		background: var(--bg-elev);
		cursor: pointer;
	}
	.open:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: -2px;
	}
	img {
		display: block;
		width: 100%;
		height: 100%;
		object-fit: cover;
	}
	.ph {
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 8px;
		height: 100%;
		padding: 8px;
		color: var(--text-dim);
	}
	.ph :global(svg) {
		width: 24px;
		height: 24px;
		flex: none;
		color: var(--text-dim);
	}
	.unavailable {
		color: var(--danger);
		font-weight: 500;
	}
	.name, .unavailable {
		max-width: 100%;
		font-size: var(--fs-xs);
		line-height: 16px;
		white-space: nowrap;
	}
	.name { display: flex; }
	.stem, .name, .unavailable {
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.more {
		display: flex;
		justify-content: center;
	}
	@media (hover: hover) {
		li:hover > .wd-media-dl {
			opacity: 1;
		}
	}
	@media (hover: none) and (max-width: 640px) {
		/* Keep the filename below the always-visible expand target on small touch tiles. */
		.ph { padding: 44px 4px 4px; gap: 4px; }
		.ph :global(svg) { width: 16px; height: 16px; }
	}
	@media (max-width: 640px) {
		ul {
			grid-template-columns: repeat(3, minmax(0, 1fr));
			gap: 4px;
		}
	}
</style>
