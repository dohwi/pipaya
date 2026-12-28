<script lang="ts">
	import type { ActionId } from "../../lib/keys";
	import Button from "./Button.svelte";
	import DialogFooter from "./DialogFooter.svelte";
	import EmptyState from "./EmptyState.svelte";
	import Icon from "./Icon.svelte";
	import type { Snippet } from "svelte";
	import { recentreOn } from "../../lib/dialog";
	import { verticalFade } from "../../lib/edge-fade";
	import { t } from "../../lib/i18n";
	import { isPhone } from "../../lib/motion";
	import Modal from "./Modal.svelte";

	/**
	 * The shell every "search, then pick one from a grouped list" dialog shares (model picker, OpenRouter match, ...):
	 * the shared header, a search field, a scrolling list, an optional block under it, and a footer with Close.
	 *
	 * Keys: ↓ from the search field enters the list, ↑/↓ move between lines, ←/→ within a line, ↑ on the first goes back
	 * to the search field, Home/End jump, Enter/Space pick (they are buttons). A pick is applied at once by the
	 * caller's own `onclick` and the dialog stays open (try another, compare), so the footer only closes it.
	 */
	let {
		title,
		closeShortcut,
		onclose,
		query = $bindable(""),
		placeholder,
		width = "m",
		maxHeight,
		layer = 4,
		minList = "120px",
		list,
		empty,
		after,
		footerStart,
		doneLabel,
	}: {
		title: string;
		closeShortcut?: ActionId;
		onclose: () => void;
		query?: string;
		placeholder?: string;
		width?: string;
		/** the dialog's height cap (Modal's default otherwise) */
		maxHeight?: string;
		layer?: 1 | 2 | 3 | 4;
		/** the list never shrinks below this, so a filter with few hits does not collapse the dialog */
		minList?: string;
		list: Snippet;
		/** the one "nothing matches" line, drawn under the list; pass it only when the filter has no hits */
		empty?: string;
		/** below the list, above the footer (e.g. the reasoning strength row) */
		after?: Snippet;
		/** the footer's left side (e.g. "manage connections") */
		footerStart?: Snippet;
		/** An explicit finish action for pickers that save changes as they happen. */
		doneLabel?: string;
	} = $props();

	const phone = isPhone();
	let search = $state<HTMLInputElement | null>(null);
	let listEl = $state<HTMLElement | null>(null);
	// Filtering or switching model options can change the picker height long after it opened.
	let bodyHeight = $state(0);

	const options = () => Array.from(listEl?.querySelectorAll<HTMLElement>(".pk-opt:not([aria-disabled='true'])") ?? []);
	function move(to: HTMLElement | undefined) {
		if (!to) return;
		to.focus();
		to.scrollIntoView({ block: "nearest" });
	}
	function searchKeys(e: KeyboardEvent) {
		if (e.isComposing || e.keyCode === 229 || e.key !== "ArrowDown") return;
		e.preventDefault();
		const opts = options();
		move(opts.find((o) => o.getAttribute("aria-pressed") === "true") ?? opts[0]);
	}
	function listKeys(e: KeyboardEvent) {
		const opts = options();
		const i = opts.indexOf(document.activeElement as HTMLElement);
		if (i < 0) return;
		// Use the row bounds: an option with a second line can be taller than its neighbour.
		const bounds = (index: number) => opts[index]?.closest(".pk-row")?.getBoundingClientRect();
		const here = bounds(i);
		if (e.key === "Home") move(opts[0]);
		else if (e.key === "End") move(opts[opts.length - 1]);
		else if (!here) {
			// Bare options (e.g. icon cells) retain their linear navigation.
			if (e.key === "ArrowDown") move(opts[i + 1]);
			else if (e.key === "ArrowUp") i === 0 ? search?.focus() : move(opts[i - 1]);
			else return;
		} else if (!e.altKey && !e.metaKey && !e.ctrlKey && (e.key === "ArrowRight" || e.key === "ArrowLeft")) {
			const j = i + (e.key === "ArrowRight" ? 1 : -1);
			if (bounds(j)?.top !== here.top) return;
			move(opts[j]);
		} else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
			// In a two-column list prefer the same column on the next enabled line.
			const dir = e.key === "ArrowDown" ? 1 : -1;
			let j = i + dir;
			while (bounds(j)?.top === here.top) j += dir;
			const next = bounds(j);
			if (next && next.left !== here.left && bounds(j + dir)?.top === next.top) j += dir;
			if (opts[j]) move(opts[j]);
			else if (dir < 0) search?.focus();
		} else return;
		e.preventDefault();
	}
	function focusFirst(node: HTMLInputElement) {
		if (!phone) node.focus();
	}
</script>

<Modal roomy {closeShortcut} {onclose} {title} compact {width} {maxHeight} {layer} elevated portal>
	<div class="pk-body" bind:clientHeight={bodyHeight} use:recentreOn={bodyHeight}>
		<div class="pk-search-wrap">
			<Icon name="search" />
			<input bind:this={search} class="field pk-search" placeholder={placeholder ?? t("검색")} aria-label={placeholder ?? t("검색")} bind:value={query} onkeydown={searchKeys} use:focusFirst autocomplete="off" spellcheck="false" />
		</div>
		<div class="pk-viewport vfade" style:min-height={minList}>
			<!-- Arrow keys typed in the search field or the list move the highlight (searchKeys / listKeys); the rows are buttons. -->
			<!-- svelte-ignore a11y_no_static_element_interactions -->
			<div class="pk-list" bind:this={listEl} use:verticalFade onkeydown={listKeys}>
				<div class="pk-items">
					{@render list()}
					{#if empty}<EmptyState tone="plain" compact>{empty}</EmptyState>{/if}
				</div>
			</div>
		</div>
		{@render after?.()}
	</div>
	<DialogFooter rule compact safe start={footerStart}>
		<Button size="sm" variant={doneLabel ? "primary" : "default"} onclick={onclose}>{doneLabel ?? t("닫기")}</Button>
	</DialogFooter>
</Modal>

<style>
	.pk-body {
		display: flex;
		flex-direction: column;
		gap: 12px;
		flex: 1;
		min-height: 0;
		overflow-x: hidden;
		overflow-y: auto; /* short or zoomed screens: keep options reachable below the minimum list height */
		padding: 4px 16px 12px; /* the compact header's and footer's fixed 16px gutter: search field, rows and Close share one left and one right line */
	}
	.pk-search-wrap {
		position: relative;
		display: flex;
		align-items: center;
		flex: none;
	}
	.pk-search-wrap :global(svg) {
		position: absolute;
		left: 12px;
		width: 16px;
		height: 16px;
		stroke: var(--text-faint);
		stroke-width: 2;
		pointer-events: none;
	}
	.pk-search {
		width: 100%;
		height: 38px;
		padding: 0 12px 0 36px;
	}
	.pk-viewport {
		flex: 1 1 auto;
		container-type: inline-size;
		--fade-bg: var(--bg-elev);
		--fade-h: 48px; /* about one row: the last label still fades when a whole row just fits */
	}
	.pk-list {
		flex: 1 1 auto;
		overflow-x: hidden;
		overflow-y: auto;
		scroll-padding-block: var(--fade-h);
		/* Let the scrollbar use the dialog gutter, not the rows' right edge. */
		margin-inline-end: -12px;
	}
	.pk-items {
		/* Match the search field with classic or overlay scrollbars; fit narrower if the OS bar exceeds the gutter. */
		width: min(100%, 100cqi);
	}
	/* group labels are plain text headings from the caller: separated by a hairline so sections read apart from icon-led rows */
	.pk-list :global(.pk-group) {
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 4px 12px;
		font-size: var(--fs-xs);
		line-height: 16px; /* whole pixels: keeps each group heading on the 4px grid */
		font-weight: 600;
		color: var(--text-dim);
	}
	.pk-list :global(.pk-group:not(:first-child)) {
		margin-top: 8px;
		padding-top: 12px;
		border-top: 1px solid var(--border);
	}
	@media (max-width: 640px) {
		.pk-search {
			font-size: var(--fs-lg); /* below 16px iOS zooms the page when the field is focused */
		}
	}
</style>
