<script lang="ts">
	import type { Snippet } from "svelte";
	import PartFailed from "./PartFailed.svelte";

	/**
	 * One region of the window with its own error boundary: a render error in it leaves the other regions usable.
	 * `floating` / `onclose`: see PartFailed.
	 */
	let { name, floating = false, onclose, children }: { name: string; floating?: boolean; onclose?: () => void; children: Snippet } = $props();

	/** Svelte sends an error of the `failed` snippet back to this same boundary, forever: a burst goes up to the parent instead. */
	const BURST = 5;
	let recent: number[] = [];
	function caught(e: unknown) {
		console.error(`render error in ${name}`, e);
		const now = Date.now();
		recent = [...recent.filter((at) => now - at < 1000), now];
		if (recent.length >= BURST) throw e;
	}
</script>

<svelte:boundary onerror={caught}>
	{@render children()}
	{#snippet failed(error, reset)}<PartFailed {error} {floating} {onclose} onretry={reset} />{/snippet}
</svelte:boundary>
