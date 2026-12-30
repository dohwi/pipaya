<script lang="ts">
	import { t } from "../../lib/i18n";
	import Badge from "./Badge.svelte";

	let { current, target = "", status, canary = false }: {
		current: string;
		target?: string;
		status: string;
		canary?: boolean;
	} = $props();
</script>

{#snippet version(value: string)}
	{@const build = /^(\d+\.\d+\.\d+)-canary\.(\d+)$/.exec(value)}
	<span class="ver mono">v{build?.[1] ?? value}</span>
	{#if build || canary}<Badge>Canary{build ? ` ${build[2]}` : ""}</Badge>{/if}
{/snippet}

<div class="versions" class:channel={canary || /-canary\.\d+$/.test(target) || /-canary\.\d+$/.test(current)}>
	<div class="target">
		<span>{status}</span>
		{#if target || current}{@render version(target || current)}{/if}
	</div>
	{#if target && current}
		<div><span>{t("현재 버전")}</span>{@render version(current)}</div>
	{/if}
</div>

<style>
	.versions { display: grid; grid-template-columns: minmax(0, max-content) minmax(0, max-content); gap: 4px 8px; min-width: 0; max-width: 100%; text-align: left; font-size: var(--fs-sm); line-height: 20px; color: var(--text-dim); word-break: keep-all; overflow-wrap: anywhere; }
	.channel { grid-template-columns: minmax(0, max-content) minmax(0, max-content) max-content; }
	.versions > div { display: grid; grid-column: 1 / -1; grid-template-columns: subgrid; align-items: center; }
	.versions :global(.badge) { justify-self: start; font-variant-numeric: tabular-nums; }
	.target { color: var(--text); }
	.target .ver { font-weight: 600; }
</style>
