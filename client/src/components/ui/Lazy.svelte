<script lang="ts" module>
	import type { Component } from "svelte";

	/** One promise per loader, so a dialog that is opened again mounts in the same tick instead of awaiting a fresh import. */
	const loaded = new WeakMap<() => Promise<{ default: Component<any> }>, Promise<{ default: Component<any> }>>();
	export function preload(load: () => Promise<{ default: Component<any> }>) {
		let p = loaded.get(load);
		if (!p) {
			p = load();
			p.catch((e) => {
				loaded.delete(load); // a failed chunk fetch can be retried on the next open
				console.error("a lazy part could not be loaded", e);
			});
			loaded.set(load, p);
		}
		return p;
	}
</script>

<script lang="ts">
	import Guard from "./Guard.svelte";
	import PartFailed from "./PartFailed.svelte";

	/**
	 * Mounts a component from its own chunk. Used for dialogs and settings panels that most sessions never open,
	 * so they stay out of the start-up bundle. Every other prop is passed through.
	 *
	 * A chunk that cannot be fetched, or a render error inside the component, stays here with a way on: without a catch,
	 * Svelte throws both to the nearest boundary, which is the whole window (Root.svelte).
	 *
	 *  inline  the component has a place in the page, so its failure is shown there (a dialog's is a toast, and the dialog closes)
	 *  ondismiss  puts the dialog away when it failed, for components that close themselves and take no `onclose`
	 *  whole   the component is the entire window: failures go up to the crash screen
	 */
	let { load, inline = false, whole = false, ondismiss, ...rest }: { load: () => Promise<{ default: Component<any> }>; inline?: boolean; whole?: boolean; ondismiss?: () => void; [prop: string]: unknown } = $props();
	const close = $derived(ondismiss ?? (typeof rest.onclose === "function" ? (rest.onclose as () => void) : undefined));
</script>

{#if whole}
	{#await preload(load) then mod}
		<mod.default {...rest} />
	{/await}
{:else}
	<Guard name="a lazy part" shape={inline ? "fill" : "toast"} onclose={close}>
		{#await preload(load) then mod}
			<mod.default {...rest} />
		{:catch error}
			<PartFailed {error} shape={inline ? "fill" : "toast"} onclose={close} />
		{/await}
	</Guard>
{/if}
