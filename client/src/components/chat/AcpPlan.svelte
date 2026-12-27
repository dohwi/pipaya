<script lang="ts">
	import Icon from "../ui/Icon.svelte";
	import { msg, t } from "../../lib/i18n";
	import type { AcpState } from "../../lib/types";

	let { plan }: { plan: AcpState["plan"] } = $props();
	const labels = { pending: msg("대기 중"), in_progress: msg("진행 중"), completed: msg("완료") };
	const uid = $props.id();
	const done = $derived(plan.filter((step) => step.status === "completed").length);
	const current = $derived(plan.findIndex((step) => step.status === "in_progress"));
	const finished = $derived(done === plan.length);
	let expanded = $state<boolean>();
	const open = $derived(expanded ?? !finished);
	let list = $state<HTMLUListElement>();

	// Reveal the active step on change, without scrolling the transcript or fighting a manual scroll.
	$effect(() => {
		if (!open || !list || current < 0) return;
		const row = list.children[current] as HTMLElement | undefined;
		if (row && (row.offsetTop < list.scrollTop || row.offsetTop + row.offsetHeight > list.scrollTop + list.clientHeight)) {
			list.scrollTop = row.offsetTop;
		}
	});
</script>

<div class="plan">
	<button type="button" class="summary wide" aria-expanded={open} aria-controls={uid} onclick={() => (expanded = !open)}>
		<Icon name={open ? "chevron-down" : "chevron-right"} />
		<span>{t("CLI 작업 계획")}</span>
		<span class="count" class:finished>{t("{done}/{total} 완료", { done, total: plan.length })}</span>
		{#if !open && current >= 0}<span class="preview">{plan[current]?.content}</span>{/if}
	</button>
	<!-- svelte-ignore a11y_no_noninteractive_tabindex (keyboard scrolling for long plans) -->
	<ul id={uid} hidden={!open} bind:this={list} tabindex="0" aria-label={t("CLI 작업 계획")}>
		{#each plan as step}
			<li class:active={step.status === "in_progress"} class:done={step.status === "completed"}>
				<span class="mark" aria-hidden="true">
					{#if step.status === "completed"}<Icon name="check" />{:else if step.status === "in_progress"}<Icon name="arrow-right" />{/if}
				</span>
				<span><span class="sr-only">{t(labels[step.status])}: </span>{step.content}</span>
			</li>
		{/each}
	</ul>
</div>

<style>
	.plan {
		padding: 0 16px 8px;
		color: var(--text-dim);
		font-size: var(--fs-sm);
		line-height: 20px;
	}
	@container (max-width: 420px) {
		.plan { padding-inline: 12px; }
	}
	.summary, li {
		display: flex;
		align-items: center;
		gap: 8px;
	}
	.summary {
		width: 100%;
		min-height: 32px;
		border-radius: var(--radius-xs);
		font-size: inherit;
		line-height: inherit;
		color: var(--text);
		font-weight: 600;
		white-space: nowrap;
	}
	@media (hover: hover) {
		.summary:hover { background: var(--bg-hover); }
	}
	@media (pointer: coarse) {
		.summary { min-height: 40px; }
	}
	.count, .preview { color: var(--info); }
	.count {
		font-size: var(--fs-xs);
		font-variant-numeric: tabular-nums;
	}
	.finished, .done .mark { color: var(--ok); }
	.preview {
		overflow: hidden;
		text-overflow: ellipsis;
		font-weight: 500;
	}
	ul {
		position: relative;
		list-style: none;
		margin: 0;
		padding: 0;
		max-height: 100px;
		overflow: auto;
		overscroll-behavior: contain;
	}
	li {
		align-items: flex-start;
		overflow-wrap: anywhere;
	}
	.active { color: var(--info); font-weight: 600; }
	.mark {
		flex: none;
		display: grid;
		place-items: center;
		width: 16px;
		height: 20px;
	}
	.mark:empty::after {
		content: "";
		width: 8px;
		height: 8px;
		border-radius: 50%;
		border: 1px solid var(--text-faint);
	}
	.plan :global(svg) { width: 16px; height: 16px; stroke-width: 2.2; }
</style>
