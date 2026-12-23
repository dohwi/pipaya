<script lang="ts">
	import { builtinSkillIcon, type ItemKind } from "../../lib/item-icons";
	import { itemIcons } from "../../lib/item-icon-source.svelte";
	import { autoTile } from "../../lib/icon-gallery";
	import Icon, { type IconName } from "./Icon.svelte";
	import IconTile from "./IconTile.svelte";

	let { serverId, kind, id, builtin = false, cwd, refresh, catalogIcon, off = false, large = false, automatic = false, placeholder }: {
		serverId: string | null;
		kind: ItemKind;
		id: string;
		builtin?: boolean;
		cwd?: string;
		refresh?: number;
		catalogIcon?: string;
		off?: boolean;
		large?: boolean;
		/** Leave out the item's own icon file: what it shows without one */
		automatic?: boolean;
		placeholder?: import("svelte").Snippet;
	} = $props();

	const fallback: Partial<Record<ItemKind, IconName>> = { client: "widgets", server: "widgets" };
	const icons = itemIcons(() => ({ serverId, cwd: kind === "role" || kind === "skill" ? cwd : null }), () => refresh);
	const src = $derived((automatic ? undefined : icons().get(`${kind}:${id}`)) ?? (builtin && kind === "skill" ? builtinSkillIcon(id) : undefined));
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
	{:else if fallback[kind]}
		<Icon name={fallback[kind]} />
	{:else}
		<!-- a role is `<scope>/<name>` -->
		<IconTile tile={autoTile(id.slice(id.indexOf("/") + 1))} size={large ? 40 : 28} />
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
	.item-icon > :global(svg:not([data-brand])) { width: 20px; height: 20px; }
	.off { filter: grayscale(1); opacity: 0.65; }
</style>
