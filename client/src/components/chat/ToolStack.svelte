<script lang="ts" module>
	/** At most this many marks overlap in front of a work box's summary; the summary's words already count the rest. */
	export const STACK_MAX = 3;
</script>

<script lang="ts">
	import { getPane } from "../../lib/pane";
	import { app } from "../../lib/store.svelte";
	import { itemIcons } from "../../lib/item-icon-source.svelte";
	import { stackMarks, type StackCall } from "../../lib/tool-stack";
	import Icon, { type IconName } from "../ui/Icon.svelte";

	/**
	 * The icon slot of a work box's summary line. Two or more different marks (role or MCP pictures, tool glyphs) overlap
	 * as small circles, the first one on top; one mark stands alone as the plain 16px icon the slot always had (its
	 * picture, else `fallback`: the kind the summary names first).
	 */
	let { calls, fallback }: { calls: StackCall[]; fallback: IconName } = $props();
	const pane = getPane();
	const serverId = $derived(pane.server ?? app.serverId);
	const cwd = $derived(app.sessionAny(pane.id, serverId)?.cwd);
	const icons = itemIcons(() => ({ serverId, cwd }));
	const chat = $derived(pane.chat ?? app.chatOf(pane.id));
	let broken = $state<ReadonlySet<string>>(new Set());
	const marks = $derived(stackMarks(calls, icons(), (id) => chat?.tools[id]?.details?.acp, broken, STACK_MAX));
	const fail = (src: string) => (broken = new Set([...broken, src]));
</script>

{#if marks.length > 1}
	<span class="stack" style:--n={marks.length}>
		{#each marks as m (m.key)}
			<span class="dot"><span class="face" class:pic={!!m.src}>
				{#if m.src}<img src={m.src} alt="" width="16" height="16" onerror={() => fail(m.src!)} />{:else}<Icon name={m.glyph} />{/if}
			</span></span>
		{/each}
	</span>
{:else if marks[0]?.src}
	<img class="tool-mark" src={marks[0].src} alt="" width="16" height="16" onerror={() => fail(marks[0]!.src!)} />
{:else}
	<Icon name={fallback} />
{/if}

<style>
	.tool-mark {
		display: block;
		flex: none;
		object-fit: contain;
		border-radius: var(--radius-xs);
	}
	/* 16px circles 12px apart (4px overlap): the first sits where the single icon sits, so the guide line below stays on its centre */
	.stack {
		display: flex;
		flex: none;
		width: calc(16px + (var(--n) - 1) * 12px);
		height: 16px;
	}
	/* each circle takes a 12px step and draws 16px wide, so the next one covers its last 4px; the last step is a full 16 */
	.dot {
		position: relative;
		flex: none;
		width: 12px;
		height: 16px;
	}
	.dot:last-child {
		width: 16px;
	}
	.face {
		position: absolute;
		inset: 0 auto 0 0;
		display: grid;
		place-items: center;
		width: 16px;
		height: 16px;
		border-radius: 50%;
		background: var(--bg-active);
		color: var(--text-faint);
		overflow: hidden;
	}
	/* a 1.5px moat around the circle on the left, cut out of this one so it reads on any row background (hover included) */
	.dot + .dot .face {
		mask-image: radial-gradient(circle at -4px 50%, transparent 9.5px, #000 10px);
	}
	.dot:nth-child(1) {
		z-index: 3;
	}
	.dot:nth-child(2) {
		z-index: 2;
	}
	/* a glyph inside a 16px circle: 11px, the stroke a bit heavier so it reads as the same weight as the 16px icons around it
	   (`.stack` in the selector: the summary slot's own 16px svg rule must not win) */
	.stack .face :global(svg) {
		width: 11px;
		height: 11px;
		stroke-width: 2;
	}
	.face.pic {
		background: none;
	}
	.face img {
		display: block;
		width: 16px;
		height: 16px;
		object-fit: cover;
	}
</style>
