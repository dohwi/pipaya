<script lang="ts">
	import { tabTree, type Tab, type DirBlock } from "../../../lib/nav";
	import { getSidebarCtx, type SidebarNode } from "../../../lib/sidebar-ctx";
	import type { Session } from "../../../lib/types";
	import type { TerminalInfo } from "../../../lib/terminal";
	import GroupBlock from "./GroupBlock.svelte";
	import NestBlock from "./NestBlock.svelte";
	import SessionRow from "./SessionRow.svelte";
	import TerminalRow from "./TerminalRow.svelte";

	/** A folder and a repository with one checkout share exactly the same session rows. */
	let { n, d }: { n: SidebarNode; d: DirBlock } = $props();
	const sb = getSidebarCtx();
	const dropOf = (tab: Tab) => ({ accepts: (id: string) => n.current && id !== tab.id, hover: sb.tabHover(n, d, tab), drop: sb.tabDropAt(n, d, tab) });
</script>

{#each tabTree(d.tabs) as { tab, nested } (tab.id)}
	{@const drop = dropOf(tab)}
	{#if tab.kind === "session" && nested.length}
		<NestBlock {n} x={tab} {nested} {dropOf} />
	{:else if tab.kind === "session"}
		<SessionRow {n} x={tab.session} {drop} />
	{:else if tab.kind === "terminal"}
		<TerminalRow {n} x={tab.terminal} {drop} />
	{:else}
		<GroupBlock {n} g={tab.group} members={tab.members as (Session | TerminalInfo)[]} {drop} {nested} {dropOf} />
	{/if}
{/each}
