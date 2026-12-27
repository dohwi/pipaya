<script lang="ts">
	import Icon from "../ui/Icon.svelte";
	import { t } from "../../lib/i18n";

	/** The one way to show "this has a newer version": `v1.0.0 ↑ v2.0.0` (the new one in the update green). */
	let { from, to }: { from: string; to: string } = $props();
</script>

<span class="bump" data-tip={t("새 버전 v{version}", { version: to })}><span>v{from}</span> <b><Icon name="arrow-up" /> v{to}</b></span>

<style>
	.bump, .bump b { display: inline-flex; align-items: center; gap: 4px; }
	.bump { flex-wrap: wrap; max-width: 100%; overflow-wrap: anywhere; font-family: var(--mono); font-size: var(--fs-2xs); line-height: 16px; color: var(--text-faint); }
	.bump b { color: var(--ok); font-weight: 600; }
	.bump :global(svg) { flex: none; width: 12px; height: 12px; stroke-width: 2.4; }
</style>
