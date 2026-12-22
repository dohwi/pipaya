<script lang="ts">
	import { brandOf } from "../../lib/brand";
	import { splitModelRef } from "../../lib/model-name";
	import ModelLogo from "../models/ModelLogo.svelte";

	let { model, size = 14 }: { model: string; size?: number } = $props();
	const ref = $derived(splitModelRef(model));
</script>

{#if brandOf(ref.provider, ref.id)}
	<ModelLogo provider={ref.provider} model={ref.id} {size} colored />
{/if}
