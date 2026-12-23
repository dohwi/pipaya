<script lang="ts">
	import { onDestroy, untrack } from "svelte";
	import { SvelteMap } from "svelte/reactivity";
	import { ApiError, errorText, type ChatMedia } from "../../lib/api";
	import { dayLabel, dayStart } from "../../lib/format";
	import { localeTag, t } from "../../lib/i18n";
	import { MediaUrls } from "../../lib/media-urls";
	import { sessionTitle } from "../../lib/session-title";
	import { app } from "../../lib/store.svelte";
	import { today } from "../../lib/today.svelte";
	import Button from "../ui/Button.svelte";
	import DialogBody from "../ui/DialogBody.svelte";
	import EmptyState from "../ui/EmptyState.svelte";
	import Icon from "../ui/Icon.svelte";
	import Modal from "../ui/Modal.svelte";
	import Notice from "../ui/Notice.svelte";

	/** Every picture and video of one conversation, newest first: open it in the viewer, or go to where it was sent. */
	let { target, onclose }: { target: { serverId: string; id: string }; onclose: () => void } = $props();
	const { serverId, id } = untrack(() => target);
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
	const ctl = new AbortController();
	onDestroy(() => {
		ctl.abort();
		urls.dispose();
	});

	const keyOf = (m: ChatMedia) => `${m.seq}:${m.path ?? m.image}`;
	const days = $derived.by(() => {
		const out: { day: number; items: ChatMedia[] }[] = [];
		for (const m of items) {
			const day = m.ts ? dayStart(m.ts) : 0;
			const group = out[out.length - 1];
			if (group?.day === day) group.items.push(m);
			else out.push({ day, items: [m] });
		}
		return out;
	});

	async function load(before?: number) {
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
				if (page.items.length || cursor === null || (next !== undefined && cursor >= next)) break;
				next = cursor;
			}
		} catch (e) {
			if (!ctl.signal.aborted) error = e instanceof ApiError && e.status === 404 ? t("이 서버는 아직 이 기능을 지원하지 않습니다. 서버를 업데이트하세요") : errorText(e);
		} finally {
			loading = false;
		}
	}
	untrack(() => void load());

	function urlOf(m: ChatMedia, max?: number): Promise<string> {
		const api = link?.api;
		if (!api) return Promise.reject(new Error("offline"));
		// the same file sent twice is fetched once
		return urls.get(`${max ?? "full"}:${m.path ?? keyOf(m)}`, async (signal) => {
			const blob = m.path !== undefined ? await api.fetchFile(id, m.path, signal, { max }) : await api.messageImage(id, m.seq, m.image ?? 0, signal, max);
			if (blob.type.startsWith(`${m.kind}/`)) return blob;
			if (m.kind === "image") throw new Error("Not an image");
			return new Blob([blob], { type: m.mimeType });
		});
	}

	/** Load a tile's picture once it is near the view. A video keeps its icon: its first frame would cost the whole file. */
	function lazyThumb(node: HTMLElement, m: ChatMedia) {
		if (m.kind === "video") return;
		const io = new IntersectionObserver((entries) => {
			if (!entries.some((e) => e.isIntersecting)) return;
			io.disconnect();
			urlOf(m, THUMB_MAX).then((url) => thumbs.set(keyOf(m), url), () => { if (!ctl.signal.aborted) thumbs.set(keyOf(m), null); });
		}, { rootMargin: "300px 0px" });
		io.observe(node);
		return { destroy: () => io.disconnect() };
	}

	function locate(m: ChatMedia) {
		app.viewer = null;
		onclose();
		void app.jumpToMessage(serverId, id, { seq: m.seq, path: m.path, image: m.image });
	}

	function open(m: ChatMedia) {
		app.openImage(items.map((x) => ({
			kind: x.kind,
			src: thumbs.get(keyOf(x)) ?? "",
			mimeType: x.mimeType,
			...(x.path !== undefined ? { name: x.name } : {}),
			loadFull: () => urlOf(x),
			onLocate: () => locate(x),
		})), items.indexOf(m));
	}
</script>

<Modal {onclose} width="xl" roomy safeArea title={t("미디어 모아보기")} sub={sessionTitle(link?.sessionById.get(id)?.title)}>
	<DialogBody busy={loading}>
		{#each days as group (group.items[0] && keyOf(group.items[0]))}
			{#if group.day}<h3>{dayLabel(group.day, localeTag(), today.day)}</h3>{/if}
			<ul>
				{#each group.items as m (keyOf(m))}
					{@const thumb = thumbs.get(keyOf(m))}
					<li use:lazyThumb={m}>
						<button type="button" class="open" onclick={() => open(m)} title={m.name} aria-label={m.kind === "video" ? t("동영상 보기: {name}", { name: m.name }) : t("이미지 보기: {name}", { name: m.name })}>
							{#if thumb}
								<img src={thumb} alt="" decoding="async" />
							{:else if m.kind === "video" || thumb === null}
								<span class="ph" class:gone={thumb === null}><Icon name={m.kind === "video" ? "play" : "image"} /><span class="name">{m.name}</span></span>
							{/if}
						</button>
						<button type="button" class="wd-media-dl tap" onclick={() => locate(m)} aria-label={t("대화에서 보기")} title={t("대화에서 보기")}><Icon name="chat" /></button>
					</li>
				{/each}
			</ul>
		{/each}
		{#if error}
			<Notice tone="danger" role="alert">
				{error}
				{#snippet action()}<Button size="sm" onclick={() => void load(cursor ?? undefined)}>{t("다시 시도")}</Button>{/snippet}
			</Notice>
		{:else if loading}
			<EmptyState loading tone="plain" />
		{:else if cursor !== null}
			<div class="more"><Button size="sm" onclick={() => void load(cursor!)}>{t("더 보기")}</Button></div>
		{:else if !items.length}
			<EmptyState>{t("이 대화에는 이미지나 동영상이 없습니다")}</EmptyState>
		{/if}
	</DialogBody>
</Modal>

<style>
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
		cursor: zoom-in;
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
	}
	.gone {
		color: var(--text-faint);
	}
	.name {
		max-width: 100%;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-size: var(--fs-xs);
		line-height: 16px;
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
	@media (max-width: 640px) {
		ul {
			grid-template-columns: repeat(3, 1fr);
			gap: 4px;
		}
	}
</style>
