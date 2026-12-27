<script lang="ts">
	import { t } from "../../lib/i18n";
	import { fullTime } from "../../lib/format";
	import { amountText } from "../../lib/account-limits";
	import { resetIn, type SummaryRow } from "../../lib/limit-meter";

	/** The sheet (wide) shows rings beside reset times; the popover keeps bars above them. */
	let { rows, now, wide = false, off = false }: { rows: SummaryRow[]; now: number; wide?: boolean; off?: boolean } = $props();

	/** When it fills up again; a past reset waits for the next reading; a full window with none has not started its clock. */
	const resetText = (row: SummaryRow) => {
		const when = resetIn(row.resetsAt, now);
		if (when) return t("{when} 초기화", { when });
		if (row.stale) return t("초기화됨 · 갱신 대기");
		return row.remaining !== null && row.remaining >= 100 ? t("사용 전 · 첫 사용 시 시작") : "";
	};
	const pct = (n: number) => `${Math.round(n)}%`;
</script>

<div class="lrows" class:wide class:off>
	{#each rows as row, i}
		{#if row.pool && row.pool !== rows[i - 1]?.pool}<div class="pool" class:divider={i > 0} data-tip={row.pool}>{row.pool}</div>{/if}
		{@const when = resetText(row)}
		<div class="row-wrap">
			<div
				class="row"
				style:--bar={row.color}
				role={row.remaining === null ? "group" : "meter"}
				aria-label={row.pool ? `${row.pool} ${row.label}` : row.label}
				aria-valuemin={row.remaining === null ? undefined : 0}
				aria-valuemax={row.remaining === null ? undefined : 100}
				aria-valuenow={row.remaining ?? undefined}
				aria-valuetext={row.remaining === null ? undefined : `${t("잔량")} ${pct(row.remaining)}`}
			>
				<span class="label" data-tip={row.label}>{row.label}</span>
				{#if row.remaining === null}
					<span class="sr-only">{t("잔량 정보 없음")}</span>
				{:else if wide}
					<svg class="ring" viewBox="0 0 40 40" aria-hidden="true" fill="none" stroke-width="4">
						<circle cx="20" cy="20" r="18" stroke="var(--border-strong)" />
						{#if row.remaining}
							<circle class="arc" cx="20" cy="20" r="18" pathLength="100" transform="rotate(-90 20 20)" stroke="currentColor" stroke-dasharray="{row.remaining} 100" data-tone={row.tone} />
						{/if}
					</svg>
				{:else}
					<span class="track">{#if row.remaining}<span class="fill" data-tone={row.tone} style:width="{row.remaining}%"></span>{/if}</span>
				{/if}
				<span class="value" data-tone={row.tone}>{row.remaining === null ? "–" : pct(row.remaining)}</span>
			</div>
			{#if when || row.amount}
				<div class="sub">
					{#if when}<span class="reset" data-tip={row.resetsAt && row.resetsAt > now ? fullTime(row.resetsAt) : undefined}>{when}</span>{/if}
					{#if row.amount}<span class="amount" data-tip={t("사용액 / 한도")}>{amountText(row.amount)}</span>{/if}
				</div>
			{/if}
		</div>
	{/each}
</div>

<style>
	/* Share label and percentage columns across all windows and pools in an account. */
	.lrows {
		container-type: inline-size;
		display: grid;
		grid-template-columns: fit-content(50%) minmax(0, 1fr) 40px;
		column-gap: 12px;
	}
	.pool,
	.row-wrap,
	.row {
		grid-column: 1 / -1;
	}
	.row-wrap,
	.row {
		display: grid;
		grid-template-columns: subgrid;
	}
	.row-wrap + .row-wrap {
		margin-top: 4px;
	}
	.pool {
		margin-bottom: 4px;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-size: var(--fs-2xs);
		line-height: 16px;
		font-weight: 600;
		color: var(--text-faint);
	}
	.pool.divider {
		margin-top: 8px;
		padding-top: 8px;
		border-top: 1px solid var(--border);
	}
	/* the sheet's card already frames the account: the next pool needs only room and its name, not another rule */
	.wide .pool.divider {
		margin-top: 12px;
		padding-top: 0;
		border-top: 0;
	}
	.row {
		align-items: center;
		line-height: 20px;
	}
	.label {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-weight: 600;
	}
	.track {
		display: block;
		height: 4px;
		border-radius: var(--radius-pill);
		background: var(--border-strong);
		overflow: hidden;
	}
	.value[data-tone="none"] {
		grid-column: -2;
		text-align: right;
	}
	.fill {
		display: block;
		height: 100%;
		min-width: 2px;
		border-radius: inherit;
		background: currentColor;
	}
	/* Match the mini bars, bringing even pale brand colours to 3:1 against the track. */
	.fill,
	.arc {
		color: color-mix(in srgb, var(--bar) 60%, var(--text));
	}
	/* A warm brand on the ring must not turn a healthy percentage amber. */
	.value[data-tone="ok"] {
		color: var(--ok);
	}
	.value {
		text-align: right;
		font-weight: 600;
		font-variant-numeric: tabular-nums;
	}
	[data-tone="warn"] {
		color: var(--warn);
	}
	[data-tone="danger"] {
		color: var(--danger);
	}
	/* Keep spend beside the reset when it fits, flush left when it wraps or stands alone. */
	.sub {
		grid-column: 2 / -1;
		display: flex;
		flex-wrap: wrap;
		column-gap: 8px;
		min-width: 0;
		font-size: var(--fs-2xs);
		line-height: 16px;
		color: var(--text-dim);
	}
	.reset {
		flex: 1 1 auto;
		min-width: 0;
		overflow-wrap: anywhere;
	}
	.amount {
		flex: none;
		max-width: 100%;
		overflow-wrap: anywhere;
		font-variant-numeric: tabular-nums;
	}
	/* Switched off: faint text and neutral bars, lighter than any live bar, so
	   a used-up account's full 5-hour window does not outweigh the accounts that can work (warn / danger included) */
	.off .label,
	.off .value,
	.off .sub {
		color: var(--text-faint);
	}
	.off .fill,
	.off .arc {
		color: var(--text-dim);
		opacity: 0.3;
	}
	/* Keep the reset and spend in the middle column, outside the accessible meter. */
	.wide {
		grid-template-columns: fit-content(32%) minmax(0, 1fr) 40px 20px;
		column-gap: 8px;
	}
	/* Short period names share a reset column across cards. Longer labels can still take up to 32%. */
	.wide .label {
		min-width: 48px;
	}
	.wide .row-wrap {
		min-height: 24px;
		align-items: center;
	}
	.wide .row,
	.wide .sub {
		grid-row: 1;
	}
	.wide .sub {
		grid-column: 2;
		margin-right: 4px;
		align-items: center;
	}
	.wide .value {
		grid-area: 1 / -3;
	}
	.ring {
		grid-area: 1 / -2;
		width: 20px;
		height: 20px;
	}
	/* Keep the meter centred on the reset line, not between the reset and the spend. */
	@container (260px <= width <= 360px) {
		.wide .row-wrap:has(.reset + .amount) .row {
			align-self: start;
			min-height: 24px;
		}
		.wide .sub {
			display: grid;
		}
		.wide .sub:has(.reset + .amount) {
			padding-top: 4px;
		}
	}
	/* Below 260px the popover can no longer fit both monthly budgets inline. Give details the full row. */
	@container (width < 260px) {
		.row {
			grid-template-columns: minmax(48px, 1fr) minmax(24px, 1fr) 36px;
			column-gap: 4px;
		}
		.wide .row {
			grid-template-columns: minmax(0, 1fr) auto 16px;
		}
		.ring {
			width: 16px;
			height: 16px;
		}
		.lrows .label {
			min-width: 0;
			white-space: normal;
			overflow-wrap: anywhere;
		}
		.wide .sub {
			grid-row: 2;
			margin-right: 0;
		}
		.lrows .sub {
			display: grid;
			grid-column: 1 / -1;
		}
	}
</style>
