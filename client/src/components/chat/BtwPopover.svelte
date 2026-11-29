<script lang="ts">
	import { onDestroy } from "svelte";
	import { btw } from "../../lib/btw.svelte";
	import { CopyFlag } from "../../lib/copy-flag.svelte";
	import { OVERLAY_SELECTOR } from "../../lib/keys";
	import { t } from "../../lib/i18n";
	import Badge from "../ui/Badge.svelte";
	import IconButton from "../ui/IconButton.svelte";
	import Notice from "../ui/Notice.svelte";
	import Markdown from "./Markdown.svelte";

	let { paneId, focused = true }: { paneId: string | null; focused?: boolean } = $props();

	const entry = $derived(btw.get(paneId));
	const copied = new CopyFlag();
	let bodyEl = $state<HTMLDivElement | null>(null);
	let autoFollow = true;
	let lastEntryId = 0;

	function onBodyScroll() {
		if (!bodyEl) return;
		const dist = bodyEl.scrollHeight - bodyEl.scrollTop - bodyEl.clientHeight;
		autoFollow = dist < 24;
	}

	$effect(() => {
		const currentId = entry?.id ?? 0;
		if (currentId !== lastEntryId) {
			lastEntryId = currentId;
			autoFollow = true;
		}
		if (!entry) return;
		// Keep the latest streamed text in view unless the user scrolled up to read earlier lines.
		void entry.answer;
		if (autoFollow && bodyEl) {
			bodyEl.scrollTop = bodyEl.scrollHeight;
		}
	});

	async function copyAnswer() {
		if (!entry?.answer) return;
		await copied.copy(entry.answer);
	}

	onDestroy(() => {
		copied.dispose();
	});
</script>

<!-- Close on Escape in capture phase before global "Escape stops the main run" fires, unless an overlay/IME owns it. -->
<svelte:window
	onkeydowncapture={(e) => {
		if (!entry || !focused || e.defaultPrevented || e.isComposing) return;
		if (e.key !== "Escape" || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
		if (document.querySelector(OVERLAY_SELECTOR)) return;
		e.preventDefault();
		e.stopPropagation();
		btw.close(entry.sessionId);
	}}
/>

{#if entry}
	<div class="btw-layer">
		<aside class="btw-card" role="region" aria-label={t("사이드 질문 응답")}>
			<header class="btw-head">
				<Badge tone="info" size="sm" mono>/btw</Badge>
				<p class="btw-q" title={entry.question}>{entry.question}</p>
				<div class="btw-actions">
					{#if entry.streaming}
						<IconButton icon="stop" size="sm" label={t("응답 중지")} title={t("응답 중지")} onclick={() => btw.stop(entry.sessionId)} />
					{/if}
					{#if entry.answer}
						<IconButton
							icon={copied.done ? "check" : "copy"}
							size="sm"
							label={copied.done ? t("복사됨") : t("복사")}
							title={copied.done ? t("복사됨") : t("복사")}
							onclick={() => void copyAnswer()}
						/>
					{/if}
					<IconButton icon="x" size="sm" label={t("닫기")} title={t("닫기 (Esc)")} onclick={() => btw.close(entry.sessionId)} />
				</div>
			</header>

			<div class="btw-body" bind:this={bodyEl} onscroll={onBodyScroll} aria-live="polite">
				{#if entry.answer}
					<Markdown text={entry.answer} streaming={entry.streaming} />
				{:else if entry.streaming}
					<p class="btw-wait">{t("응답 생성 중…")}</p>
				{:else if entry.stopped}
					<p class="btw-wait">{t("응답을 중지했습니다")}</p>
				{:else if !entry.error}
					<p class="btw-wait">{t("응답이 비어 있습니다")}</p>
				{/if}
				{#if entry.error}
					<div class="btw-err">
						<Notice tone="danger">{entry.error}</Notice>
					</div>
				{/if}
			</div>

			<footer class="btw-foot">
				<span>
					{#if entry.streaming}
						{t("응답 생성 중 · 대화 기록에 저장되지 않습니다")}
					{:else if entry.stopped}
						{t("응답 중지됨 · 대화 기록에 저장되지 않습니다 · Esc 닫기")}
					{:else}
						{t("대화 기록에 저장되지 않습니다 · Esc 닫기")}
					{/if}
				</span>
			</footer>
		</aside>
	</div>
{/if}

<style>
	.btw-layer {
		position: absolute;
		left: 0;
		right: 0;
		bottom: 8px;
		z-index: var(--z-popover);
		padding: 0 16px;
		pointer-events: none;
	}

	.btw-card {
		pointer-events: auto;
		max-width: var(--content-w);
		width: 100%;
		margin: 0 auto;
		background: var(--bg-elev);
		border: 1px solid var(--border-strong);
		border-radius: var(--radius);
		box-shadow: var(--shadow-overlay);
		display: flex;
		flex-direction: column;
		max-height: min(calc(var(--dvh) * 0.48), 420px);
		overflow: hidden;
	}

	.btw-head {
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 8px 12px;
		border-bottom: 1px solid var(--border);
		min-width: 0;
	}

	.btw-q {
		margin: 0;
		flex: 1;
		min-width: 0;
		font-size: var(--fs-sm);
		line-height: 20px;
		color: var(--text);
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}

	.btw-actions {
		display: flex;
		align-items: center;
		gap: 4px;
		flex: none;
	}

	.btw-body {
		flex: 1;
		min-height: 0;
		overflow-y: auto;
		overscroll-behavior: contain;
		padding: 12px 16px;
	}

	.btw-err {
		margin-top: 8px;
	}

	.btw-err:first-child {
		margin-top: 0;
	}

	.btw-wait {
		margin: 0;
		font-size: var(--fs-sm);
		line-height: 20px;
		color: var(--text-dim);
	}

	.btw-foot {
		padding: 4px 16px 8px;
		font-size: var(--fs-2xs);
		line-height: 16px;
		color: var(--text-faint);
	}

	@container (max-width: 480px) {
		.btw-layer {
			padding: 0 12px;
		}
		.btw-card {
			max-height: min(calc(var(--dvh) * 0.56), 380px);
		}
		.btw-body {
			padding: 12px;
		}
		.btw-foot {
			padding: 4px 12px 8px;
		}
	}
</style>
