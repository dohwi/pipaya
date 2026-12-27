<script lang="ts">
	import ToolMark from "./ToolMark.svelte";
	import { t } from "../../lib/i18n";
	import { clock } from "../../lib/format";
	import { toolSummary } from "../../lib/tools";
	import type { ToolStep } from "../../lib/reply-blocks";

	/**
	 * The bottom line of a live reply whose newest part is text while calls it started earlier still run (an agent CLI
	 * writes "Waiting for the build" and then waits on the command). Without it the reply ends in finished text and
	 * looks stopped: this says what is still running and for how long.
	 *
	 *  calls    the running calls, newest first (`runningUnderText`)
	 *  since    when each call started (epoch ms), or undefined when unknown
	 */
	let { calls, since }: { calls: ToolStep[]; since: (id: string) => number | undefined } = $props();

	const first = $derived(calls[0]!);
	const what = $derived(toolSummary(first.name, first.args) || first.name);
	const startedAt = $derived(since(first.id));

	let now = $state(Date.now());
	$effect(() => {
		now = Date.now();
		const timer = setInterval(() => (now = Date.now()), 1000);
		return () => clearInterval(timer);
	});
	const elapsed = $derived(startedAt ? clock(now - startedAt) : "");
	const label = $derived(
		[t("실행 중"), what, calls.length > 1 ? t("외 {n}개", { n: calls.length - 1 }) : "", elapsed].filter(Boolean).join(" · "),
	);
</script>

<div class="running" role="status" aria-label={label} data-tip={label}>
	<ToolMark id={first.id} name={first.name} args={first.args} />
	<span class="dots" aria-hidden="true"><i></i><i></i><i></i></span>
	<span class="lbl">{t("실행 중")}</span>
	<span class="what mono">{what}</span>
	{#if calls.length > 1}<span class="more">{t("외 {n}개", { n: calls.length - 1 })}</span>{/if}
	{#if elapsed}<span class="time mono">{elapsed}</span>{/if}
</div>

<style>
	/* one quiet line under the text, like a work box's "now" line: 16px icon, 8px gaps, a 20px line box */
	.running {
		display: flex;
		align-items: center;
		gap: 8px;
		min-width: 0;
		height: 20px;
		margin-top: 8px;
		font-size: var(--fs-xs);
		line-height: 20px;
		color: var(--text-dim);
	}
	.running :global(svg) {
		flex: none;
		width: 16px;
		height: 16px;
		stroke-width: 1.8;
		color: var(--text-faint);
	}
	.dots {
		color: var(--text-faint);
	}
	.lbl,
	.more {
		flex: none;
	}
	.more {
		color: var(--text-faint);
	}
	/* the command is the part that gets cut on a narrow pane; the label and the time always stay */
	.what {
		flex: 0 1 auto;
		min-width: 0;
		overflow: hidden;
		white-space: nowrap;
		text-overflow: ellipsis;
	}
	.time {
		flex: none;
		font-size: var(--fs-2xs);
		line-height: 16px;
		font-variant-numeric: tabular-nums;
		color: var(--text-faint);
	}
</style>
