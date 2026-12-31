<script lang="ts">
	import ExtensionPart from "../extensions/ExtensionPart.svelte";
	import { t } from "../../lib/i18n";
	import Icon from "../ui/Icon.svelte";
	import { app } from "../../lib/store.svelte";
	import StartActions from "./StartActions.svelte";

	let { paneId }: { paneId: string | null } = $props();
	const path = $derived(app.workdirAbs || t("서버 기본 폴더"));
	const folder = $derived(path.split(/[\\/]/).filter(Boolean).pop() ?? path);
</script>

<!-- Keep both extension entry points; neither wraps the editor itself. -->
{#snippet fallback()}
	<h1>{t("무엇을 해볼까요?")}</h1>
	{#if !paneId}
		<button class="where tap" disabled={app.net !== "online"} data-tip={path} aria-label={t("작업 폴더: {path}", { path })} onclick={() => (app.dirPicker = true)}>
			<Icon name="folder" />
			<span>{t("{folder}에서 시작", { folder })}</span>
			<Icon name="chevron-down" />
		</button>
	{/if}
	<StartActions />
{/snippet}
{#if paneId}
	<div class="intro" data-pane-space><ExtensionPart part="pane.empty" props={{ paneId }} children={fallback} /></div>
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
	.intro[data-part="welcome"] { padding-bottom: 12px; }
	.where {
		display: flex;
		align-items: center;
		gap: 8px;
		margin: 8px auto 0;
		padding: 0 8px;
		max-width: 100%;
		height: 32px;
		border-radius: var(--radius-sm);
		color: var(--text-dim);
		font-size: var(--fs-sm);
		line-height: 20px;
		pointer-events: auto;
	}
	.where span {
		overflow: hidden;
		white-space: nowrap;
		text-overflow: ellipsis;
	}
	.where :global(svg) { flex: none; width: 14px; height: 14px; }
	@media (hover: hover) {
		.where:hover:not(:disabled) { background: var(--bg-hover); color: var(--text); }
	}
	@media (max-height: 480px) {
		.intro[data-part="welcome"] { padding-bottom: 8px; }
		.where { margin-top: 4px; }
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
	@media (max-height: 480px) {
		:global(.pane:has(.has-attachments)) .intro:has(> :global(h1)) {
			display: flex;
			justify-content: safe center;
			align-items: center;
			gap: 8px;
			padding-bottom: 0;
		}
		:global(.pane:has(.has-attachments)) .intro h1 { display: none; }
		:global(.pane:has(.has-attachments)) .intro .where { margin: 0; min-width: 88px; }
		:global(.pane:has(.has-attachments)) .intro :global(.start) { margin-top: 0; width: auto; container-type: normal; flex: none; }
		@container (max-width: 480px) {
			/* Keep the setup action alongside the folder and its explanation available to screen readers. */
			:global(.pane:has(.has-attachments)) .intro :global(.start .notice > .text) {
				position: absolute;
				clip-path: inset(50%);
				width: 1px;
				height: 1px;
				overflow: hidden;
			}
		}
	}
</style>
