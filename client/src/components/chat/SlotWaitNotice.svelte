<script lang="ts">
	import { modelDisplayName, providerDisplayName } from "../../lib/model-name";
	import { t } from "../../lib/i18n";
	import { app } from "../../lib/store.svelte";
	import { getPane } from "../../lib/pane";
	import type { QueuedState } from "../../lib/retry-state";
	import Notice from "../ui/Notice.svelte";
	import Button from "../ui/Button.svelte";

	/**
	 * Shown while the model call waits in line: the connection (or model) already runs as many requests as its limit
	 * allows, so this one is sent as soon as one of them ends. Same place and shape as the retry notice; the user can stop
	 * or pick another model instead of waiting.
	 */
	let { waiting }: { waiting: QueuedState } = $props();

	const pane = getPane();
	const eff = $derived(app.effectiveOf(pane.id));
	const who = $derived(waiting.scope === "model" ? modelDisplayName(app.models, eff.provider, eff.model) : providerDisplayName(app.providers, eff.provider));
</script>

<div class="wait">
	<Notice tone="info" icon="clock" role="status" size="sm">
		<div class="line">
			<strong>{t("요청 순서 대기 중")}</strong>
			<span>{waiting.limit ? t("동시 요청 {n}개 제한", { n: waiting.limit }) : t("동시 요청 한도 도달")}</span>
		</div>
		{#if who}<div class="detail">{waiting.scope === "model" ? t("모델: {who}", { who }) : t("연결: {who}", { who })}</div>{/if}
		{#snippet action()}
			<span class="acts">
				<Button size="sm" onclick={() => app.abort(pane.id)}>{t("중지")}</Button>
				<Button size="sm" onclick={() => app.modelPickerTick++}>{t("모델 바꾸기")}</Button>
			</span>
		{/snippet}
	</Notice>
</div>

<style>
	.wait { margin-bottom: 8px; container-type: inline-size; }
	.wait :global(.notice) {
		align-items: flex-start;
		padding: 8px 12px;
		color: var(--text);
		word-break: keep-all;
		background: var(--info-soft);
	}
	.wait :global(.notice > svg) {
		margin-top: 2px; /* centre 16px icon on the first 20px line */
		color: var(--info);
	}
	.line {
		display: flex;
		flex-wrap: wrap;
		gap: 0 8px;
		font-size: var(--fs-sm);
		line-height: 20px;
		font-variant-numeric: tabular-nums;
	}
	strong { color: var(--info); font-weight: 600; }
	.detail { line-height: 20px; }
	.acts { display: inline-flex; gap: 8px; }
	.wait :global(.action) { align-self: center; }
	@container (max-width: 520px) {
		.wait :global(.notice) { flex-wrap: wrap; }
		.wait :global(.text) { flex: 1 1 0; }
		.wait :global(.action) { flex-basis: 100%; }
		.acts { width: 100%; }
		.acts :global(.btn) { flex: 1 1 auto; min-height: 36px; }
	}
</style>
