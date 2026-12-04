<script lang="ts">
	import { msg, t } from "../../lib/i18n";
	import type { AcpState } from "../../lib/types";

	let { plan }: { plan: AcpState["plan"] } = $props();
	const labels = { pending: msg("대기 중"), in_progress: msg("진행 중"), completed: msg("완료") };
</script>

<ul class="plan" aria-label={t("CLI 작업 계획")}>
	{#each plan as step}
		<li>
			<input type="checkbox" disabled checked={step.status === "completed"} indeterminate={step.status === "in_progress"} aria-hidden="true" />
			<span class="sr-only">{t(labels[step.status])}: </span>
			<span>{step.content}</span>
		</li>
	{/each}
</ul>

<style>
	.plan {
		list-style: none;
		margin: 0;
		padding: 4px 12px;
		max-height: 112px;
		overflow: auto;
		color: var(--text-dim);
		font-size: var(--fs-sm);
		line-height: 20px;
	}
	li {
		display: flex;
		align-items: baseline;
		gap: 8px;
		overflow-wrap: anywhere;
	}
	input { align-self: flex-start; }
	input:indeterminate {
		background: linear-gradient(var(--text-dim), var(--text-dim)) center / 8px 2px no-repeat var(--disabled-bg);
	}
</style>
