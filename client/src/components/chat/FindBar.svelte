<script lang="ts">
	import { onMount, tick, untrack } from "svelte";
	import { t } from "../../lib/i18n";
	import { shortcutTitle } from "../../lib/keys";
	import { loadBackTo, rowOfSeq } from "../../lib/chat-history";
	import { findRanges, MAX_MATCHES } from "../../lib/find";
	import { app } from "../../lib/store.svelte";
	import { ApiError, errorText } from "../../lib/api";
	import Segmented from "../ui/Segmented.svelte";
	import Button from "../ui/Button.svelte";
	import Icon from "../ui/Icon.svelte";
	import { backSteps } from "../../lib/back-steps.svelte";
	import { viewport } from "../../lib/viewport.svelte";

	/** Search inside one conversation. Highlights with the CSS Custom Highlight API, so the message DOM is never touched. */
	let { paneId, focused }: { paneId: string | null; focused: boolean } = $props();

	let open = $state(false);
	let query = $state("");
	let input: HTMLInputElement | undefined = $state();
	let bar: HTMLDivElement | undefined = $state();
	let ranges = $state.raw<Range[]>([]);
	let index = $state(0);

	const scroller = () => bar?.closest(".pane")?.querySelector<HTMLElement>(".scroller") ?? null;
	const supported = typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight !== "undefined";
	const prefix = `find-${Math.random().toString(36).slice(2, 8)}`;
	const ALL = `${prefix}-all`;
	const CURRENT = `${prefix}-current`;
	// The rules join the document as a constructed sheet, not as a <style> element in <head>: that element made the browser
	// restyle the whole page the moment the first conversation mounted, in the middle of the send. Removed with the bar.
	const sheet = supported && "adoptedStyleSheets" in document ? new CSSStyleSheet() : null;
	if (sheet) {
		sheet.replaceSync(`::highlight(${ALL}){background:var(--warn-soft);color:inherit}::highlight(${CURRENT}){background:var(--warn);color:#000}`);
		document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
	}

	function paint() {
		if (!supported) return;
		CSS.highlights.delete(ALL);
		CSS.highlights.delete(CURRENT);
		if (!open || !ranges.length) return;
		CSS.highlights.set(ALL, new Highlight(...ranges));
		const cur = ranges[index];
		if (cur) CSS.highlights.set(CURRENT, new Highlight(cur));
	}

	function reveal() {
		const r = ranges[index];
		const root = scroller();
		if (!r || !root) return;
		// Pinned to the bottom, the list would snap back to the end right after we scroll away.
		root.dispatchEvent(new CustomEvent("unpin"));
		const el = r.startContainer.parentElement;
		el?.scrollIntoView({ block: "center", inline: "nearest" });
	}

	function search(keep = false) {
		const root = scroller();
		const prev = ranges[index];
		ranges = root && query.trim() ? findRanges(root, query) : [];
		if (keep && prev) {
			const same = ranges.findIndex((r) => r.startContainer === prev.startContainer && r.startOffset === prev.startOffset);
			index = same >= 0 ? same : Math.min(index, Math.max(ranges.length - 1, 0));
		} else index = 0;
		paint();
		if (!keep) reveal();
	}

	const chat = $derived(app.chatOf(paneId));
	type Role = "user" | "assistant" | "toolResult";
	const roleLabel = $derived({ user: t("내 메시지"), assistant: t("답변"), toolResult: t("도구") });
	let role = $state<Role | "all">("all");
	let archive = $state(false);
	let scanning = $state(false);
	let loadingHits = $state(false);
	let hits = $state.raw<{ seq: number; role: Role; snippet: string }[]>([]);
	let cursor = $state<number | null>(null);
	let error = $state("");
	let generation = 0;
	let request: AbortController | undefined;

	async function fetchHits(before?: number) {
		const api = app.api;
		const id = paneId;
		if (!api || !id || !query.trim()) return;
		request?.abort();
		const ctrl = request = new AbortController();
		loadingHits = true;
		error = "";
		try {
			let next = before;
			do {
				const page = await api.searchTranscript(id, query, role === "all" ? undefined : role, next, ctrl.signal);
				if (ctrl.signal.aborted || paneId !== id || api !== app.api) return;
				hits = [...hits, ...page.hits];
				cursor = page.before;
				if (page.hits.length || cursor === null || (next !== undefined && cursor >= next)) break;
				next = cursor;
			} while (!ctrl.signal.aborted);
		} catch (e) {
			if (!ctrl.signal.aborted) error = e instanceof ApiError && e.status === 404 ? t("이 서버는 아직 이 기능을 지원하지 않습니다. 서버를 업데이트하세요") : errorText(e);
		} finally { if (request === ctrl) loadingHits = false; }
	}
	$effect(() => {
		paneId; role; query; open; archive; app.serverId;
		const enabled = open && archive && query.trim();
		hits = [];
		cursor = null;
		error = "";
		loadingHits = Boolean(enabled);
		const timer = enabled ? setTimeout(() => void fetchHits(), 220) : undefined;
		return () => {
			clearTimeout(timer);
			request?.abort();
			generation++;
			scanning = false;
		};
	});
	async function jump(seq: number) {
		if (!chat || scanning) return;
		const target = chat;
		const run = ++generation;
		scanning = true;
		error = "";
		try {
			const found = await loadBackTo(target, seq, () => run === generation && target === chat && open);
			await tick();
			if (run !== generation || !open || target !== chat) return;
			const root = scroller();
			const row = root && rowOfSeq(root, seq);
			if (!row || !found) { error = t("메시지 위치를 찾지 못했습니다"); return; }
			root.dispatchEvent(new CustomEvent("unpin"));
			row.scrollIntoView({ block: "center" });
			search(true);
			const match = ranges.findIndex(r => row.contains(r.startContainer));
			if (match >= 0) { index = match; paint(); reveal(); }
			archive = false;
			input?.focus({ preventScroll: true });
		} finally { if (run === generation) scanning = false; }
	}

	function step(d: 1 | -1) {
		if (!ranges.length) return;
		index = (index + d + ranges.length) % ranges.length;
		paint();
		reveal();
	}

	function close(refocus = true) {
		open = false;
		archive = false;
		ranges = [];
		paint();
		// give the keyboard back to the composer
		if (refocus) bar?.closest(".pane")?.querySelector<HTMLElement>("[data-composer], textarea")?.focus();
	}

	// Narrow screens: Back closes the bar (without raising the keyboard). Beside a wide chat it is no page of its own.
	backSteps(() => (open && viewport.narrow ? 1 : 0), () => close(false));

	// findInChat: the focused pane opens or closes its bar.
	let seen = untrack(() => app.findTick);
	$effect(() => {
		const n = app.findTick;
		if (n === seen) return;
		seen = n;
		if (!untrack(() => focused)) return;
		if (untrack(() => open)) return close();
		open = true;
		archive = untrack(() => Boolean(chat?.hasEarlier));
		void tick().then(() => {
			input?.focus();
			input?.select();
			if (query && !archive) search();
		});
	});

	$effect(() => {
		query;
		if (open) untrack(() => search(archive));
	});

	// New text arrives while the bar is open (streaming, expanded cards): refresh the matches, but do not move the view.
	let timer: ReturnType<typeof setTimeout> | undefined;
	$effect(() => {
		if (!open) return;
		const root = scroller();
		if (!root) return;
		const mo = new MutationObserver(() => {
			clearTimeout(timer);
			timer = setTimeout(() => search(true), 250);
		});
		mo.observe(root, { childList: true, subtree: true, characterData: true });
		return () => {
			mo.disconnect();
			clearTimeout(timer);
		};
	});

	$effect(() => {
		paneId;
		return () => {
			if (supported) {
				CSS.highlights.delete(ALL);
				CSS.highlights.delete(CURRENT);
			}
		};
	});

	onMount(() => () => {
		clearTimeout(timer);
		if (sheet) document.adoptedStyleSheets = document.adoptedStyleSheets.filter((x) => x !== sheet);
		if (supported) {
			CSS.highlights.delete(ALL);
			CSS.highlights.delete(CURRENT);
		}
	});

	// Escape belongs to the whole search surface, including the buttons and archive hits.
	function onEscape(e: KeyboardEvent) {
		if (e.key !== "Escape" || e.defaultPrevented) return;
		e.stopPropagation();
		if (e.isComposing || e.keyCode === 229) return;
		e.preventDefault();
		if (archive) {
			archive = false;
			input?.focus({ preventScroll: true });
		} else close();
	}

	function onKey(e: KeyboardEvent) {
		if (e.key !== "Enter" || e.isComposing || e.keyCode === 229) return;
		e.preventDefault();
		if (archive) { if (hits[0]) void jump(hits[0].seq); } else step(e.shiftKey ? -1 : 1);
	}

	const count = $derived(ranges.length >= MAX_MATCHES ? `${MAX_MATCHES}+` : String(ranges.length));
</script>

<div bind:this={bar} class="slot" role={open ? "search" : undefined} onkeydowncapture={onEscape}>
	{#if open}
		<div class="find">
			<Icon name="search" />
			<input
				bind:this={input}
				bind:value={query}
				onkeydown={onKey}
				placeholder={t("대화에서 찾기")}
				aria-label={t("대화에서 찾기")}
				spellcheck="false"
				autocomplete="off"
			/>
			{#if chat}
				<button class="b tap" aria-expanded={archive} aria-label={t("전체 기록 검색")} data-tip={t("전체 기록 검색")} onclick={() => { archive = !archive; input?.focus(); }}><Icon name="clock" /><span>{t("전체 기록 검색")}</span></button>
			{/if}
			{#if !archive}
			<span class="n mono" class:none={!!query.trim() && !ranges.length}>{query.trim() ? (ranges.length ? `${index + 1}/${count}` : "0") : ""}</span>
			<button class="b tap" onclick={() => step(-1)} disabled={!ranges.length} aria-label={t("이전 결과")} data-tip={shortcutTitle(t("이전 결과"), "Shift+Enter")}>
				<Icon name="chevron-left" />
			</button>
			<button class="b tap" onclick={() => step(1)} disabled={!ranges.length} aria-label={t("다음 결과")} data-tip={shortcutTitle(t("다음 결과"), "Enter")}>
				<Icon name="chevron-right" />
			</button>
			{/if}
			<button class="b tap" onclick={() => close()} aria-label={t("닫기")} data-tip={shortcutTitle(t("닫기"), archive ? "" : "Escape")}><Icon name="x" /></button>
		</div>
		{#if archive}
			<div class="results">
				<Segmented size="sm" label={t("검색 범위")} value={role} onchange={(r) => (role = r)} options={[
					{ id: "all" as const, label: t("전체") }, { id: "user" as const, label: roleLabel.user },
					{ id: "assistant" as const, label: roleLabel.assistant }, { id: "toolResult" as const, label: roleLabel.toolResult },
				]} />
				{#if error}<p role="alert">{error}</p>{/if}
				{#if scanning}<Button size="sm" onclick={() => { generation++; scanning = false; }}>{t("중지")}</Button>{/if}
				{#each hits as hit (hit.seq)}
					<button class="hit" disabled={scanning} onclick={() => void jump(hit.seq)}><small>{roleLabel[hit.role]}</small>{hit.snippet}</button>
				{/each}
				{#if loadingHits}<p role="status">{t("불러오는 중…")}</p>
				{:else if cursor !== null}<Button size="sm" onclick={() => void fetchHits(cursor!)}>{t("더 보기")}</Button>
				{:else if !hits.length && query.trim() && !error}<p>{t("일치하는 항목이 없습니다")}</p>{/if}
			</div>
		{/if}
	{/if}
</div>

<style>
	.slot {
		position: absolute;
		top: 8px;
		right: 16px;
		max-width: calc(100% - 32px);
		z-index: 6;
	}
	/* Share spare space, but let longer translations claim their actual width. */
	.results :global(.seg.full) { grid-auto-columns: auto; }
	.results :global(.seg.sm > button) { padding-inline: 4px; }
	.results {
		display: grid;
		gap: 8px;
		padding: 8px;
		margin-top: 4px;
		background: var(--bg-elev);
		border: 1px solid var(--border-strong);
		border-radius: var(--radius);
		max-height: min(calc(var(--dvh) * 0.5), 420px);
		overflow-y: auto;
		font-size: var(--fs-sm);
	}
	.results p { margin: 4px; color: var(--text-dim); }
	.hit { text-align: left; padding: 8px; overflow-wrap: anywhere; line-height: 20px; border-radius: var(--radius-sm); }
	.hit small { display: block; color: var(--text-dim); font-size: var(--fs-xs); }
	@media (hover: hover) { .hit:hover { background: var(--bg-hover); } }
	.slot:has(.results) { width: 400px; }
	.find {
		display: flex;
		align-items: center;
		gap: 4px;
		padding: 4px 4px 4px 8px;
		background: var(--bg-elev);
		border: 1px solid var(--border-strong);
		border-radius: var(--radius);
		box-shadow: var(--shadow-overlay);
	}
	.find :global(svg) {
		width: 16px;
		height: 16px;
		flex: none;
		stroke: currentColor;
		fill: none;
		stroke-width: 2;
		stroke-linecap: round;
		stroke-linejoin: round;
		color: var(--text-dim);
	}
	input {
		flex: 1;
		width: min(220px, 36vw);
		min-width: 0;
		border: 0;
		outline: 0;
		background: transparent;
		color: var(--text);
		font: inherit;
		font-size: var(--fs-sm);
		line-height: 20px;
		padding: 4px 4px;
	}
	/* touch: 16px, or iOS zooms the page in when the field takes focus */
	@media (pointer: coarse) {
		input {
			font-size: var(--fs-lg);
		}
	}
	.n {
		min-width: 44px;
		text-align: right;
		font-size: var(--fs-xs, 12px);
		line-height: 16px;
		font-variant-numeric: tabular-nums;
		color: var(--text-dim);
	}
	.n.none {
		color: var(--danger);
	}
	.b {
		display: grid;
		place-items: center;
		width: 28px;
		height: 28px;
		border-radius: var(--radius-sm);
		color: var(--text);
	}
	@media (hover: hover) {
		.b:hover:not(:disabled) {
			background: var(--accent-soft);
		}
	}
	.b[aria-expanded] {
		display: flex;
		justify-content: center;
		gap: 4px;
		font-size: var(--fs-xs);
		white-space: nowrap;
	}
	.b[aria-expanded="true"] { background: var(--bg-active); }
	@container (width >= 520px) {
		.b[aria-expanded] { width: auto; padding: 0 8px; }
	}
	@container (width < 520px) {
		.b span { display: none; }
	}
	.b:disabled {
		color: var(--disabled-fg);
	}
	/* touch: the 44px hit box fills the 4px gap edge to edge (height stays 44px) without covering a neighbour */
	@media (pointer: coarse) {
		.b.tap::after {
			width: calc(100% + 4px);
		}
	}
</style>
