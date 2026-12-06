<script lang="ts">
	import Notice from "../ui/Notice.svelte";
	import { t } from "../../lib/i18n";
	import { app } from "../../lib/store.svelte";

	/** Under the empty screens' title: a way to connect a model when there is none, else nothing. The `/` `@` hints live
	    in the composer's placeholder (it stays while the conversation runs); folder and reopen stay where they live (the
	    header's folder line, `/cd`, `/resume`). Nothing is drawn when there is no notice, so the title stays centred. */
	const noModel = $derived(!app.models.some((m) => m.configured));
</script>

{#if noModel && app.sessionsLoaded}
	<div class="start">
		<Notice tone="warn" icon="key">
			{t("사용할 수 있는 모델이 아직 없습니다.")}
			{#snippet action()}<button type="button" class="tap" onclick={() => app.openSettings("agent")}>{t("모델 연결")}</button>{/snippet}
		</Notice>
	</div>
{/if}

<style>
	.start {
		container-type: inline-size;
		width: 100%;
		display: flex;
		flex-direction: column;
		align-items: center;
		margin-top: 16px;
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
</style>
