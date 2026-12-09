<script lang="ts">
	import ExtensionPart from "../extensions/ExtensionPart.svelte";
	import { t } from "../../lib/i18n";
	import StartActions from "./StartActions.svelte";

	let { paneId }: { paneId: string | null } = $props();
</script>

<!-- Keep both extension entry points; neither wraps the editor itself. -->
{#snippet fallback()}
	<h1>{t("무엇을 해볼까요?")}</h1>
	<StartActions />
{/snippet}
{#if paneId}
	<div class="intro"><ExtensionPart part="pane.empty" props={{ paneId }} children={fallback} /></div>
{:else}
	<div class="intro" data-part="welcome"><ExtensionPart part="pane.welcome" children={fallback} /></div>
{/if}

<style>
	.intro {
		min-height: 0;
		width: 100%;
		max-width: 672px; /* 640px writing surface plus the pane's two 16px gutters */
		margin-inline: auto;
		padding: 0 16px 24px;
		overflow: auto;
		text-align: center;
	}
	h1 {
		margin: 0;
		font-size: 32px;
		line-height: 44px;
		font-weight: 600;
		letter-spacing: -0.045em;
		word-break: keep-all;
		text-wrap: balance;
	}
	@container (max-width: 560px) {
		h1 { font-size: 26px; line-height: 36px; }
	}
	@media (max-height: 480px) {
		.intro { padding-bottom: 8px; }
		h1 { font-size: var(--fs-xl); line-height: 28px; }
	}
</style>
