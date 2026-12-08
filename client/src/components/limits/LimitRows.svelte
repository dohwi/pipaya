<script lang="ts">
	import { t } from "../../lib/i18n";
	import { fullTime } from "../../lib/format";
	import { resetIn, type SummaryRow } from "../../lib/limit-meter";

	/**
	 * One account's windows as bars: the window, a bar in the maker's colour (warn / danger when low), the percentage, and
	 * when it fills up again under it; a pool's name over its rows. The strip's popover and the "전체 보기" sheet both draw
	 * these, so an account reads the same in both. `wide`: the bar takes the spare width (the sheet) instead of 76px.
	 * `off`: a used-up account, switched off: every row in grey (its red too) until it resets.
	 */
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
		{#if row.pool && row.pool !== rows[i - 1]?.pool}<div class="pool" class:divider={i > 0} title={row.pool}>{row.pool}</div>{/if}
		{@const when = resetText(row)}
		<div class="row-wrap">
			<div class="row" role="meter" aria-label={row.pool ? `${row.pool} ${row.label}` : row.label} aria-valuemin="0" aria-valuemax="100" aria-valuenow={row.remaining ?? undefined} aria-valuetext={row.remaining === null ? t("잔량 정보 없음") : pct(row.remaining)}>
				<span class="label" title={row.label}>{row.label}</span>
				<span class="track" class:unknown={row.remaining === null}>{#if row.remaining}<span class="fill" style:--bar={row.color} data-tone={row.tone} style:width="{row.remaining}%"></span>{/if}</span>
				<span class="value" data-tone={row.tone}>{row.remaining === null ? "–" : pct(row.remaining)}</span>
			</div>
			{#if when}<div class="reset" title={row.resetsAt && row.resetsAt > now ? fullTime(row.resetsAt) : undefined}>{when}</div>{/if}
		</div>
	{/each}
</div>

<style>
	/* rows as the old strip popover had them: bold window name, 76px bar, bold percent */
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
	.row {
		display: grid;
		grid-template-columns: minmax(0, 1fr) 76px 40px;
		align-items: center;
		gap: 8px;
		line-height: 20px;
	}
	/* the sheet: one table per account, the window names sized to the longest (up to half), the bars taking the rest and
	   starting on one line across the account's rows and pools */
	.wide {
		display: grid;
		grid-template-columns: fit-content(50%) minmax(0, 1fr) 40px;
		column-gap: 12px;
	}
	.wide > .pool,
	.wide > .row-wrap,
	.wide .row {
		grid-column: 1 / -1;
	}
	.wide > .row-wrap,
	.wide .row {
		display: grid;
		grid-template-columns: subgrid;
		column-gap: 12px;
	}
	.wide .reset {
		grid-column: 1 / -1;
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
		height: 5px; /* the old strip popover bar */
		border-radius: var(--radius-pill);
		background: var(--border-strong);
		overflow: hidden;
	}
	.wide .track {
		height: 6px; /* a longer bar reads thin at 5px; still under the 20px line */
	}
	.track.unknown {
		opacity: 0.45;
	}
	.fill {
		display: block;
		height: 100%;
		min-width: 2px;
		border-radius: inherit;
		background: var(--bar);
	}
	.fill[data-tone="warn"] {
		background: var(--warn);
	}
	.fill[data-tone="danger"] {
		background: var(--danger);
	}
	.value {
		text-align: right;
		font-weight: 600;
		font-variant-numeric: tabular-nums;
	}
	.value[data-tone="warn"] {
		color: var(--warn);
	}
	.value[data-tone="danger"] {
		color: var(--danger);
	}
	.reset {
		font-size: var(--fs-2xs);
		line-height: 16px;
		color: var(--text-dim);
	}
	/* switched off: no colour left (the maker's, warn, danger), the text in the faint grey */
	.off .label,
	.off .value,
	.off .reset {
		color: var(--text-faint);
	}
	.off .fill {
		background: var(--text-faint);
	}
</style>
