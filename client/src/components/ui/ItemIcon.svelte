<script lang="ts">
	import { builtinSkillIcon, type ItemKind } from "../../lib/item-icons";
	import { itemIcons } from "../../lib/item-icon-source.svelte";
	import Icon, { type IconName } from "./Icon.svelte";

	let { serverId, kind, id, builtin = false, cwd, refresh, catalogIcon, off = false, large = false, placeholder }: {
		serverId: string | null;
		kind: ItemKind;
		id: string;
		builtin?: boolean;
		cwd?: string;
		refresh?: number;
		catalogIcon?: string;
		off?: boolean;
		large?: boolean;
		placeholder?: import("svelte").Snippet;
	} = $props();

	const fallback: Record<ItemKind, IconName> = { role: "bot", skill: "skill", mcp: "plug", client: "widgets", server: "widgets" };
	const icons = itemIcons(() => ({ serverId, cwd: kind === "role" || kind === "skill" ? cwd : null }), () => refresh);
	const src = $derived(icons().get(`${kind}:${id}`) ?? (builtin && kind === "skill" ? builtinSkillIcon(id) : undefined));
	let failedCatalogIcon = $state<string>();
	let broken = $state<string>();
</script>

<span class="item-icon" class:off class:large aria-hidden="true">
	{#if src && src !== broken}
		<img {src} alt="" onerror={() => (broken = src)} />
	{:else if catalogIcon && catalogIcon !== failedCatalogIcon}
		<img src={catalogIcon} alt="" loading="lazy" crossorigin="anonymous" referrerpolicy="no-referrer" onerror={() => (failedCatalogIcon = catalogIcon)} />
	{:else if placeholder}
		{@render placeholder()}
	{:else}
		<Icon name={fallback[kind]} />
	{/if}
</span>

<style>
	.item-icon {
		flex: none; display: grid; place-items: center;
		width: 28px; height: 28px; border-radius: var(--radius-sm);
		color: var(--text-dim); background: var(--bg-hover);
	}
	.large { width: 40px; height: 40px; }
	img { width: 100%; height: 100%; object-fit: contain; border-radius: inherit; }
	.item-icon :global(svg:not([data-brand])) { width: 20px; height: 20px; }
	.off { filter: grayscale(1); opacity: 0.65; }
</style>
