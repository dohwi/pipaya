<script lang="ts" module>
	/** At most this many marks overlap in front of a work box's summary; the summary's words already count the rest. */
	export const STACK_MAX = 3;
</script>

<script lang="ts">
	import { getPane } from "../../lib/pane";
	import { app } from "../../lib/store.svelte";
	import { itemIcons } from "../../lib/item-icon-source.svelte";
	import { skillOf } from "../../lib/tools";
	import { stackMarks, type StackCall } from "../../lib/tool-stack";
	import Icon, { type IconName } from "../ui/Icon.svelte";

	/**
	 * The icon slot of a work box's summary line. Two or more different marks (role or MCP pictures, tool glyphs) overlap
	 * as small circles, the first one on top; one mark stands alone as the plain 16px icon the slot always had (its
	 * picture, else `fallback`: the kind the summary names first).
	 */
	// A graph card belongs to its own server and workspace, not to the chat behind the graph.
	let { calls, fallback, source }: {
		calls: StackCall[];
		fallback: IconName;
		source?: { serverId: string; cwd: string };
	} = $props();
	const pane = getPane();
	const icons = itemIcons(() => {
		if (source) {
			// No additional project icon requests for ordinary file and shell operations across the graph.
			if (!calls.some(c => c.name === "delegate" || c.name === "subagent" || c.name.startsWith("mcp_") || skillOf(c.name, c.args))) return { serverId: null };
			return source;
		}
		const serverId = pane.server ?? app.serverId;
		return { serverId, cwd: app.sessionAny(pane.id, serverId)?.cwd };
	});
	const chat = $derived(source ? undefined : pane.chat ?? app.chatOf(pane.id));
	let broken = $state<ReadonlySet<string>>(new Set());
	const marks = $derived(stackMarks(calls, icons(), (id) => chat?.tools[id]?.details?.acp, broken, STACK_MAX));
	const fail = (src: string) => (broken = new Set([...broken, src]));
</script>

{#if marks.length > 1}
	<span class="stack" class:compact={!!source} style:--n={marks.length}>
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
	/* Chat lines start at the guide; graph cards centre up to three marks in the identity column. */
	.stack {
		--diameter: 16px;
		--step: 12px;
		--moat: 9.5px;
		display: flex;
		flex: none;
		width: calc(var(--diameter) + (var(--n) - 1) * var(--step));
		height: var(--diameter);
	}
	.stack.compact {
		--diameter: 12px;
		--step: 10px; /* 2px overlap fits all three marks in 32px */
		--moat: 6.5px;
	}
	.stack.compact .face { color: var(--text-dim); }
	.dot {
		position: relative;
		flex: none;
		width: var(--step);
		height: var(--diameter);
	}
	.dot:last-child { width: var(--diameter); }
	.face {
		position: absolute;
		inset: 0 auto 0 0;
		display: grid;
		place-items: center;
		width: var(--diameter);
		height: var(--diameter);
		border-radius: 50%;
		background: var(--bg-active);
		color: var(--text-faint);
		overflow: hidden;
	}
	/* The prior circle's centre is 4px before this one starts, in both sizes. */
	.dot + .dot .face {
		mask-image: radial-gradient(circle at -4px 50%, transparent var(--moat), #000 calc(var(--moat) + 0.5px));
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
	.stack.compact .face :global(svg) {
		width: 10px;
		height: 10px;
	}
	.face.pic {
		background: none;
	}
	.face img {
		display: block;
		width: var(--diameter);
		height: var(--diameter);
		object-fit: cover;
	}
</style>
