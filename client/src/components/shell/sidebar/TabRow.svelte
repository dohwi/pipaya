<script lang="ts">
	import type { Snippet } from "svelte";
	import { app } from "../../../lib/store.svelte";
	import { type DropOpts } from "../../../lib/dnd.svelte";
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
	class={["tab", target.kind === "terminal" && "term", (member || under) && "member", foldKey && "grprow", folded && "gfolded", folded && holdsOpen && "cur", !app.graphOpen && n.current && x.id === app.activeId && "active"]}
>
	{#if foldKey}<RowFold {foldKey} />{/if}
	{#if member || under}<span class="branch" aria-hidden="true"></span>{/if}
	<RowOpen renaming={interactive && sb.rename.is(x.id)} onopen={() => app.openSidebarTab(n.server.id, x.id)} onintent={interactive ? (phase) => app.prefetchChat(n.server.id, x.id, phase) : undefined} title={tip}>
		{@render body(pinned)}
	</RowOpen>
	<span class="selection" aria-hidden="true"></span>
</RowShell>

<style>
	.selection {
		position: absolute;
		inset: 0 0 0 31px; /* icon inset (39px) minus 8px; keep the ⋯ column even when hidden */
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
