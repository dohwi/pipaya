<script lang="ts">
	import { getPane } from "../../lib/pane";
	import { app } from "../../lib/store.svelte";
	import { itemIcons } from "../../lib/item-icon-source.svelte";
	import { callImage } from "../../lib/item-icons";
	import { toolIcon } from "../../lib/tools";
	import Icon, { type IconName } from "../ui/Icon.svelte";

	let { name, args, fallback, id }: { id?: string; name: string; args: Record<string, unknown>; fallback?: IconName } = $props();
	const pane = getPane();
	const serverId = $derived(pane.server ?? app.serverId);
	const cwd = $derived(app.sessionAny(pane.id, serverId)?.cwd);
	const icons = itemIcons(() => ({ serverId, cwd }));
	const acp = $derived(name === "acp_tool" && id ? (pane.chat ?? app.chatOf(pane.id))?.tools[id]?.details?.acp : undefined);
	const src = $derived(callImage(icons(), name, args, acp));
	let broken = $state<string>();
</script>

{#if src && src !== broken}
	<img class="tool-mark" {src} alt="" width="16" height="16" onerror={() => (broken = src)} />
{:else}
	<Icon name={fallback ?? toolIcon(name, args)} />
{/if}

<style>
	.tool-mark { display: block; flex: none; object-fit: contain; border-radius: var(--radius-xs); }
</style>
