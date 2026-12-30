<script lang="ts">
	import { localizeError } from "../../lib/ko-error";
	import { modelDisplayName, providerDisplayName } from "../../lib/model-name";
	import { t } from "../../lib/i18n";
	import { app } from "../../lib/store.svelte";
	import { getPane } from "../../lib/pane";
	import { secondsLeft, type RetryState } from "../../lib/retry-state";
	import Notice from "../ui/Notice.svelte";
	import Button from "../ui/Button.svelte";

	/**
	 * Shown while the server waits to call the model again: which model does not answer, how many tries are left, a
	 * countdown to the next try, the short cause, and the two things the user can do (stop, or pick another model).
	 * While the server machine itself is offline it says that instead: the request goes on once the connection is back.
	 */
	let { retrying }: { retrying: RetryState } = $props();

	const pane = getPane();
	const who = $derived.by(() => {
		const model = modelDisplayName(app.models, retrying.provider, retrying.model);
		const provider = providerDisplayName(app.providers, retrying.provider);
		return provider && model ? `${provider} / ${model}` : model || provider;
	});

	let now = $state(Date.now());
	$effect(() => {
		void retrying.at;
		now = Date.now();
		const id = setInterval(() => (now = Date.now()), 250);
		return () => clearInterval(id);
	});
	const left = $derived(secondsLeft(retrying, now));
</script>

<div class="retry">
	<Notice tone="warn" icon={retrying.offline ? "wifi-off" : "retry"} role="status" size="sm">
		<div class="line">
			{#if retrying.offline}
				<strong>{t("서버의 인터넷 연결을 기다리는 중")}</strong>
			{:else}
				<strong>{t("다시 시도 중")} {retrying.attempt}/{retrying.maxRetries}</strong>
				{#if retrying.delayMs}
					<span aria-live="off">{left > 0 ? t("{n}초 남음", { n: left }) : t("지금 다시 시도")}</span>
				{/if}
			{/if}
		</div>
		{#if !retrying.offline}<div class="detail">{who ? t("모델 응답 없음: {who}", { who }) : t("모델 응답 없음")}</div>{/if}
		{#if retrying.reason}<div class="reason">{localizeError(retrying.reason)}</div>{/if}
		{#snippet action()}
			<span class="acts">
				<Button size="sm" onclick={() => app.abort(pane.id)}>{t("중지")}</Button>
				<Button size="sm" onclick={() => app.modelPickerTick++}>{t("모델 바꾸기")}</Button>
			</span>
		{/snippet}
	</Notice>
</div>

<style>
	.retry { margin-bottom: 8px; container-type: inline-size; }
	.retry :global(.notice) {
		align-items: flex-start;
		padding: 8px 12px;
		color: var(--text);
		word-break: keep-all;
	}
	.retry :global(.notice > svg) {
		margin-top: 2px; /* centre 16px icon on the first 20px line */
		color: var(--warn);
	}
	.line {
		display: flex;
		flex-wrap: wrap;
		gap: 0 8px;
		font-size: var(--fs-sm);
		line-height: 20px;
		font-variant-numeric: tabular-nums;
	}
	strong { color: var(--warn); font-weight: 600; }
	.detail { line-height: 20px; }
	.reason { margin-top: 4px; color: var(--text-dim); line-height: 16px; word-break: normal; }
	.acts { display: inline-flex; gap: 8px; }
	.retry :global(.action) { align-self: center; }
	@container (max-width: 520px) {
		.retry :global(.notice) { flex-wrap: wrap; }
		.retry :global(.text) { flex: 1 1 0; }
		.retry :global(.action) { flex-basis: 100%; }
		.acts { width: 100%; }
		.acts :global(.btn) { flex: 1 1 auto; min-height: 36px; }
	}
</style>
