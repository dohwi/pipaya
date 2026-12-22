<script lang="ts">
	import { onMount, tick, untrack } from "svelte";
	import { t } from "../../lib/i18n";
	import { findRanges, MAX_MATCHES } from "../../lib/find";
	import { app } from "../../lib/store.svelte";
	import Icon from "../ui/Icon.svelte";

	/** Search inside one conversation (Ctrl+F). Highlights with the CSS Custom Highlight API, so the message DOM is never touched. */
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
	let scanning = $state(false);
	let generation = 0;
	$effect(() => {
		paneId;
		query;
		open;
		return () => { generation++; scanning = false; };
	});
	async function earlier() {
		if (!chat || scanning) return;
		const target = chat;
		const run = ++generation;
		scanning = true;
		try {
			while (target.hasEarlier && run === generation && target === chat && open) {
				const before = target.earlierRevision;
				await target.loadEarlier();
				await tick();
				if (before === target.earlierRevision || target.earlierFailed) break;
				await new Promise(resolve => setTimeout(resolve, 32));
			}
			if (run === generation && open && target === chat) search();
		} finally {
			if (run === generation) scanning = false;
		}
	}

	function step(d: 1 | -1) {
		if (!ranges.length) return;
		index = (index + d + ranges.length) % ranges.length;
		paint();
		reveal();
	}

	function close() {
		open = false;
		ranges = [];
		paint();
		// give the keyboard back to the composer
		bar?.closest(".pane")?.querySelector<HTMLElement>("[data-composer], textarea")?.focus();
	}

	// Ctrl+F: the focused pane opens or closes its bar.
	let seen = untrack(() => app.findTick);
	$effect(() => {
		const n = app.findTick;
		if (n === seen) return;
		seen = n;
		if (!untrack(() => focused)) return;
		if (untrack(() => open)) return close();
		open = true;
		void tick().then(() => {
			input?.focus();
			input?.select();
			if (query) search();
		});
	});

	$effect(() => {
		query;
		if (open) untrack(() => search());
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

	function onKey(e: KeyboardEvent) {
		if (e.isComposing || e.keyCode === 229) return;
		if (e.key === "Escape") {
			e.preventDefault();
			e.stopPropagation();
			close();
		} else if (e.key === "Enter") {
			e.preventDefault();
			step(e.shiftKey ? -1 : 1);
		}
	}

	const count = $derived(ranges.length >= MAX_MATCHES ? `${MAX_MATCHES}+` : String(ranges.length));
</script>

<div bind:this={bar} class="slot">
	{#if open}
		<div class="find" role="search">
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
			{#if chat?.hasEarlier && query.trim()}
				<button class="b tap" disabled={chat.loadingEarlier && !scanning} aria-label={scanning ? t("중지") : t("이전 메시지까지 검색")} title={scanning ? t("중지") : t("이전 메시지까지 검색")} onclick={() => { if (scanning) { generation++; scanning = false; } else void earlier(); }}><Icon name={scanning ? "stop" : "clock"} /></button>
			{/if}
			<span class="n mono" class:none={!!query.trim() && !ranges.length}>{query.trim() ? (ranges.length ? `${index + 1}/${count}` : chat?.hasEarlier ? "0+" : "0") : ""}</span>
			<button class="b tap" onclick={() => step(-1)} disabled={!ranges.length} aria-label={t("이전 결과")} title={t("이전 결과 (Shift+Enter)")}>
				<Icon name="chevron-left" />
			</button>
			<button class="b tap" onclick={() => step(1)} disabled={!ranges.length} aria-label={t("다음 결과")} title={t("다음 결과 (Enter)")}>
				<Icon name="chevron-right" />
			</button>
			<button class="b tap" onclick={close} aria-label={t("닫기")} title={t("닫기 (Esc)")}><Icon name="x" /></button>
		</div>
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
	.b:disabled {
		color: var(--disabled-fg);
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
