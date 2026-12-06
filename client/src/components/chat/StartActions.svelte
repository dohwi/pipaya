<script lang="ts">
	import Notice from "../ui/Notice.svelte";
	import { t } from "../../lib/i18n";
	import { app } from "../../lib/store.svelte";

	/** Under the empty conversation: a way to connect a model when there is none, and the `/` `@` hint. Folder and reopen
	    stay where they live (the header's folder line, `/cd`, `/resume`); repeating them here was too much. */
	const noModel = $derived(!app.models.some((m) => m.configured));
</script>

<div class="start">
	{#if noModel && app.sessionsLoaded}
		<Notice tone="warn" icon="key">
			{t("사용할 수 있는 모델이 아직 없습니다.")}
			{#snippet action()}<button type="button" class="tap" onclick={() => app.openSettings("agent")}>{t("모델 연결")}</button>{/snippet}
		</Notice>
	{/if}
	<!-- no ↑ here: the input's history walks this conversation's own prompts, and an empty one has none -->
	<p class="keys">
		<span><kbd>/</kbd>{t("명령")}</span>
		<span><kbd>@</kbd>{t("파일")}</span>
	</p>
</div>

<style>
	.start {
		container-type: inline-size;
		width: 100%;
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 12px;
		margin-top: 12px;
		pointer-events: auto;
		animation: rise var(--motion-slow) var(--ease) 120ms both;
	}
	@keyframes rise {
		from {
			opacity: 0;
			transform: translateY(8px);
		}
	}
	.start :global(.notice) {
		text-align: left;
		max-width: 100%;
	}
	.keys {
		margin: 0;
		display: flex;
		flex-wrap: wrap;
		justify-content: center;
		gap: 4px 16px;
		font-size: var(--fs-xs);
		line-height: 20px; /* the 19px key cap (app.css kbd) sits inside one 20px line */
		color: var(--text-faint);
	}
	.keys span {
		display: inline-flex;
		align-items: center;
		gap: 8px;
	}
	/* a phone on its side: the composer's own placeholder already says "/ 명령"; the line only ran under the workdir chip */
	@media (max-height: 480px) {
		.keys {
			display: none;
		}
	}
</style>
