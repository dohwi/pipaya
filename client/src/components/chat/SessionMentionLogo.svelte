<script lang="ts">
	import { app } from "../../lib/store.svelte";
	import ModelLogo from "../models/ModelLogo.svelte";

	let { id, server, size = 12 }: { id: string; server?: string; size?: number } = $props();
	const link = $derived(app.links[server ?? app.serverId ?? ""]);
	const session = $derived(app.sessionAny(id, server));
	const icon = $derived(session && link?.modelByKey.get(`${session.provider}\0${session.model}`)?.icon);
</script>

{#if session?.model}
	<ModelLogo conn={link?.conn} provider={session.provider} model={session.model} {icon} {size} colored />
{/if}
