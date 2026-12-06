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
	const head = $derived(
		[
			who ? t("{who}의 동시 요청이 가득 차서 차례를 기다리는 중", { who }) : t("동시 요청이 가득 차서 차례를 기다리는 중"),
			...(waiting.limit ? [t("동시 요청 {n}개 제한", { n: waiting.limit })] : []),
		].join(" · "),
	);
</script>

<div class="wait">
	<Notice tone="info" role="status" size="sm">
		<div class="line">{head}</div>
		{#snippet action()}
			<span class="acts">
				<Button size="sm" onclick={() => app.abort(pane.id)}>{t("중지")}</Button>
				<Button size="sm" onclick={() => app.modelPickerTick++}>{t("모델 바꾸기")}</Button>
			</span>
		{/snippet}
	</Notice>
</div>

<style>
	.wait { margin-bottom: 8px; }
	.line { line-height: 20px; }
	.acts { display: inline-flex; gap: 8px; }
	@media (max-width: 600px) {
		.wait :global(.notice) { flex-wrap: wrap; padding: 8px 12px; }
		.wait :global(.text) { flex: 1 1 0; } /* keeps the icon on the text line; only the buttons wrap */
		.wait :global(.action) { flex-basis: 100%; }
		.acts { width: 100%; }
		.acts :global(.btn) { flex: 1; }
	}
</style>
