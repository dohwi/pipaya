<script lang="ts">
	import { chatIntent, type ChatIntent } from "../../../lib/chat-intent";
	import type { Snippet } from "svelte";

	/**
	 * The wide part of a sidebar row that opens it. While the row is renamed it holds the rename field, and a button cannot
	 * hold an input, so it is a plain box then (nothing to click, nothing announced as a button). The look is the sidebar's
	 * `.open` / `.wide` rules either way.
	 * `onintent`: the row is about to be opened (the pointer rests on it, or is pressed), so what it shows can be read ahead.
	 */
	let { renaming, onopen, onintent, title, children }: { renaming: boolean; onopen: () => void; onintent?: ChatIntent; title: string; children: Snippet } = $props();
</script>

{#if renaming}
	<div class="open wide">{@render children()}</div>
{:else}
	<button class="open wide" onclick={onopen} use:chatIntent={onintent} data-tip={title}>{@render children()}</button>
{/if}
