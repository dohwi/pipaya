<script lang="ts">
	import type { Snippet } from "svelte";
	import { app } from "../../../lib/store.svelte";
	import { type DropOpts } from "../../../lib/dnd.svelte";
	import { schedule, unschedule } from "../../../lib/frame";
	import { onFontsLoaded } from "../../../lib/text-measure";
	import { getSidebarCtx, type MenuTarget, type SidebarNode } from "../../../lib/sidebar-ctx";
	import RowFold from "./RowFold.svelte";
	import RowOpen from "./RowOpen.svelte";
	import RowShell from "./RowShell.svelte";

	/**
	 * One tab of a folder: a conversation or a terminal (a split tab's header is `GroupRow`). The `body` fills the open
	 * button (icon, label, title); `tip` is its tooltip. A `member` is a pane inside a split tab and hangs off its tree line.
	 * `under`: listed under the conversation that made it, on the same tree line; its menu stays a lone tab's.
	 * `foldKey`: others are listed under this one, so it gets a chevron (`holdsOpen`: one of them is open).
	 * What rows share (the open menu, drag highlights, renaming) comes from the sidebar's context.
	 */
	let {
		n,
		x,
		target,
		tip,
		drop,
		member = false,
		under = false,
		foldKey,
		holdsOpen = false,
		body,
	}: {
		n: SidebarNode;
		x: { id: string; title: string };
		target: MenuTarget;
		tip: string;
		drop: DropOpts;
		member?: boolean;
		under?: boolean;
		foldKey?: string;
		holdsOpen?: boolean;
		body: Snippet<[boolean]>;
	} = $props();

	const sb = getSidebarCtx();
	/** A pinned tab sits at the top of its folder; the panes of a split tab are pinned with it, so only a lone tab shows the mark */
	const pinned = $derived(!member && !under && app.sidebar.isTabPinned(n.server.id, x.id));
	const folded = $derived(!!foldKey && sb.isFolded(foldKey));
	const interactive = $derived(n.state === "online" && !n.stale);
	const active = $derived(!app.graphOpen && n.current && x.id === app.activeId);

	/** Fit the paint target, never the button. Measure only the selected tab, including when a title
	 * changes in place or the menu takes its column. A scrolling title uses its stationary viewport. */
	function fitSelection(mark: HTMLElement) {
		const row = mark.parentElement!;
		function measure() {
			const box = row.getBoundingClientRect();
			const lead = row.querySelector(".lead")?.getBoundingClientRect();
			if (!lead?.width || !box.width) return;
			const scale = box.width / row.offsetWidth;
			const title = row.querySelector(".title");
			const text = title?.hasAttribute("data-over") ? title : title?.querySelector(".mq");
			const end = Math.max(lead.right, text?.getBoundingClientRect().right ?? 0,
				row.querySelector(".who")?.getBoundingClientRect().right ?? 0,
				row.querySelector(".inline-rename")?.getBoundingClientRect().right ?? 0);
			const left = (lead.left - box.left) / scale - 8;
			const right = Math.max(0, (box.right - end) / scale - 8);
			return () => {
				mark.style.left = `${left}px`;
				mark.style.right = `${right}px`;
			};
		}
		const update = () => schedule(mark, measure);
		const resize = new ResizeObserver(update);
		// The open button shrinks for hover and keyboard actions and is replaced during rename.
		function watchButton() {
			resize.disconnect();
			resize.observe(row.querySelector(".open") ?? row);
		}
		watchButton();
		const changes = new MutationObserver(records => {
			if (records.some(record => record.type === "childList" && record.target === row)) watchButton();
			update();
		});
		changes.observe(row, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["class", "data-over"] });
		const stop = onFontsLoaded(update);
		// Give the slider a nonempty destination on the first frame of a switch.
		measure()?.();
		return () => {
			resize.disconnect();
			changes.disconnect();
			stop();
			unschedule(mark);
		};
	}
</script>

<RowShell
	id={x.id}
	{n}
	renaming={sb.rename.is(x.id)}
	draft={sb.rename.draft}
	ondraft={(v) => (sb.rename.draft = v)}
	oncommit={() => sb.commitRename()}
	oncancel={() => sb.rename.cancel()}
	{target}
	{drop}
	over={sb.marks.over(x.id)}
	{member}
	class={["tab", target.kind === "terminal" && "term", (member || under) && "member", foldKey && "grprow", folded && "gfolded", folded && holdsOpen && "cur", active && "active"]}
>
	{#if foldKey}<RowFold {foldKey} />{/if}
	{#if member || under}<span class="branch" aria-hidden="true"></span>{/if}
	<RowOpen renaming={interactive && sb.rename.is(x.id)} onopen={() => app.openSidebarTab(n.server.id, x.id)} onintent={interactive ? (phase) => app.prefetchChat(n.server.id, x.id, phase) : undefined} title={tip}>
		{@render body(pinned)}
	</RowOpen>
	<span class="selection" aria-hidden="true" {@attach active ? fitSelection : undefined}></span>
</RowShell>

<style>
	.selection {
		position: absolute;
		inset-block: 0;
		pointer-events: none;
	}
	/* tree line: a rule down from the book's centre; each pane gets a short elbow with a 3px corner (near right angle) (the last one ends the rule) */
	.branch {
		position: absolute;
		left: 26.25px; /* centre the 1.5px stroke on the fold control at x 48 */
		top: 0;
		bottom: 0;
		width: 12px;
		pointer-events: none;
	}
	.branch::before {
		content: "";
		position: absolute;
		left: 0;
		top: -1px; /* rows are 1px apart (their margin): run the rule across that gap so it never breaks */
		bottom: -1px;
		border-left: 1.5px solid var(--tree-line);
	}
	.branch::after {
		content: "";
		position: absolute;
		left: 0;
		top: calc(50% - 8px);
		width: 100%;
		height: 8px;
		border-left: 1.5px solid var(--tree-line);
		border-bottom: 1.5px solid var(--tree-line);
		border-bottom-left-radius: 3px;
	}
</style>
