<script lang="ts">
	import { onDestroy } from "svelte";
	import { btw } from "../../lib/btw.svelte";
	import { CopyFlag } from "../../lib/copy-flag.svelte";
	import { hasBlockingOverlayFor, shouldBtwHandleEscape } from "../../lib/keys";
	import { t } from "../../lib/i18n";
	import Badge from "../ui/Badge.svelte";
	import IconButton from "../ui/IconButton.svelte";
	import Notice from "../ui/Notice.svelte";
	import Markdown from "./Markdown.svelte";

	let { paneId, focused = true }: { paneId: string | null; focused?: boolean } = $props();

	const entry = $derived(btw.get(paneId));
	const copied = new CopyFlag();
	let layerEl = $state<HTMLDivElement | null>(null);
	let bodyEl = $state<HTMLDivElement | null>(null);
	let autoFollow = true;
	let questionEl = $state<HTMLParagraphElement>();
	let answerEl = $state<HTMLDivElement>();
	let questionScrolls = $state(false);
	let answerScrolls = $state(false);

	function handleEscape(e: KeyboardEvent, phase: "pane" | "window") {
		if (!entry) return;
		const paneEl = layerEl?.closest("section.pane") ?? layerEl?.parentElement ?? null;
		const target = e.target as HTMLElement | null;
		const ok = shouldBtwHandleEscape({
			phase,
			hasEntry: true,
			focused,
			defaultPrevented: e.defaultPrevented,
			isComposing: e.isComposing,
			key: e.key,
			ctrlKey: e.ctrlKey,
			altKey: e.altKey,
			metaKey: e.metaKey,
			shiftKey: e.shiftKey,
			targetInsidePane: !!(paneEl && target instanceof Node && paneEl.contains(target)),
			hasBlockingOverlay: hasBlockingOverlayFor(layerEl),
			target,
		});
		if (!ok) return;
		e.preventDefault();
		e.stopPropagation();
		btw.close(entry.sessionId);
	}

	// Listen in bubble phase on the enclosing pane so SlashMenu/FindBar handle Esc first,
	// while BtwPopover still closes before a wrapping SessionQuickModal (peek) or global stop-run.
	$effect(() => {
		if (!entry || !layerEl) return;
		const paneEl = layerEl.closest("section.pane") ?? layerEl.parentElement;
		if (!paneEl) return;
		const onKey = (e: Event) => handleEscape(e as KeyboardEvent, "pane");
		paneEl.addEventListener("keydown", onKey);
		return () => paneEl.removeEventListener("keydown", onKey);
	});

	function onBodyScroll() {
		if (!bodyEl) return;
		const dist = bodyEl.scrollHeight - bodyEl.scrollTop - bodyEl.clientHeight;
		autoFollow = dist < 24;
	}

	$effect(() => {
		if (!entry || !bodyEl || !answerEl || !questionEl) return;
		// A new question starts at the top. Streaming Markdown paints on a later frame than
		// entry.answer changes, so follow rendered growth, not incoming text chunks.
		autoFollow = true;
		const question = questionEl;
		question.scrollTop = 0;
		const body = bodyEl;
		const observer = new ResizeObserver(() => {
			questionScrolls = question.scrollHeight > question.clientHeight;
			answerScrolls = body.scrollHeight > body.clientHeight;
			if (autoFollow) body.scrollTop = body.scrollHeight;
		});
		observer.observe(question);
		observer.observe(body);
		observer.observe(answerEl);
		return () => observer.disconnect();
	});

	async function copyAnswer() {
		if (!entry?.answer) return;
		await copied.copy(entry.answer);
	}

	onDestroy(() => {
		copied.dispose();
	});
</script>

<!-- Capture-phase fallback only when focus sits outside the pane (e.g. body); in-pane Esc is handled in bubble phase on section.pane. -->
<svelte:window onkeydowncapture={(e) => handleEscape(e, "window")} />

{#if entry}
	<div class="btw-layer" bind:this={layerEl}>
		<aside class="btw-card" role="region" aria-label={t("사이드 질문 응답")}>
			<header class="btw-head">
				<Badge tone="info" size="sm" mono>/btw</Badge>
				<!-- svelte-ignore a11y_no_noninteractive_tabindex -- long questions scroll independently of streamed answers -->
				<p class="btw-q" bind:this={questionEl} tabindex={questionScrolls ? 0 : undefined}>{entry.question}</p>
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

			<!-- svelte-ignore a11y_no_noninteractive_tabindex -- allow keyboard scrolling without moving the transcript -->
			<div class="btw-body" tabindex={answerScrolls ? 0 : undefined} bind:this={bodyEl} onscroll={onBodyScroll} aria-live="polite">
				<div bind:this={answerEl}>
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
			</div>

			<footer class="btw-foot" class:streaming={entry.streaming}>
				<span>
					{#if entry.streaming && entry.answer}
						{t("응답 생성 중 · 대화 기록에 저장되지 않습니다")}
					{:else if entry.stopped && entry.answer}
						{t("응답 중지됨 · 대화 기록에 저장되지 않습니다")}
					{:else}
						{t("대화 기록에 저장되지 않습니다")}
					{/if}
					{#if !entry.streaming}<span class="esc"> · {t("Esc 닫기")}</span>{/if}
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
		top: 8px;
		bottom: 8px;
		display: flex;
		align-items: flex-end;
		z-index: var(--z-popover);
		padding: 0 16px;
		pointer-events: none;
	}

	.btw-card {
		pointer-events: auto;
		min-width: 0;
		max-width: var(--content-w);
		width: 100%;
		margin: 0 auto;
		background: var(--bg-elev);
		border: 1px solid var(--border-strong);
		border-radius: var(--radius);
		box-shadow: var(--shadow-overlay);
		display: flex;
		flex-direction: column;
		max-height: min(100%, calc(var(--dvh) * 0.48), 420px);
		overflow-y: auto; /* short split panes: even the header and footer may exceed the space */
	}

	.btw-head {
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 8px 16px;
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
		font-weight: 500;
		white-space: pre-wrap;
		overflow-wrap: anywhere;
		max-height: 60px; /* three lines; leave the answer visible even for a long question */
		overflow-y: auto;
		overscroll-behavior: contain;
	}

	.btw-actions {
		display: flex;
		align-items: center;
		gap: 4px;
		flex: none;
	}
	/* optical alignment: pull the trailing 32px sm IconButton so its 16px glyph lands on the 16px right content edge */
	.btw-actions > :global(:last-child) {
		margin-right: -8px;
	}
	.btw-actions > :global(:last-child:focus-visible) {
		outline-offset: -2px;
	}

	.btw-body {
		flex: 1;
		min-height: 64px; /* 40px of the answer and 12px padding on either side */
		overflow-wrap: anywhere;
		overflow-y: auto;
		overscroll-behavior: contain;
		padding: 12px 16px;
	}

	.btw-body:focus-visible {
		outline-offset: -2px; /* keep the ring inside the clipped card */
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
		font-size: var(--fs-xs);
		line-height: 16px;
		color: var(--text-dim);
		overflow-wrap: anywhere;
	}
	.btw-foot.streaming {
		color: var(--info);
	}

	@media (pointer: coarse) {
		.esc { display: none; }
		.btw-actions :global(.iconbtn.sm) {
			width: 44px;
			height: 44px;
		}
	}

	@container (max-width: 600px) {
		.btw-head {
			flex-wrap: wrap;
			justify-content: space-between;
			row-gap: 4px;
		}
		.btw-q {
			order: 1;
			flex-basis: 100%;
		}
	}

	@container (max-width: 480px) {
		.btw-layer {
			padding: 0 12px;
		}
		.btw-card {
			max-height: min(100%, calc(var(--dvh) * 0.56), 380px);
		}
		.btw-head {
			padding: 4px 12px 8px;
		}
		.btw-body {
			padding: 12px;
		}
		.btw-foot {
			padding: 4px 12px 8px;
		}
	}
</style>
