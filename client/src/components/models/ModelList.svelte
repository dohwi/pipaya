<script lang="ts">
	import Button from "../ui/Button.svelte";
	import Badge from "../ui/Badge.svelte";
	import InlineFacts from "../ui/InlineFacts.svelte";
	import Icon from "../ui/Icon.svelte";
	import IconButton from "../ui/IconButton.svelte";
	import ConfirmButton from "../ui/ConfirmButton.svelte";
	import Switch from "../ui/Switch.svelte";
	import ModelLogo from "./ModelLogo.svelte";
	import { t } from "../../lib/i18n";
	import { duration } from "../../lib/format";
	import { sortActiveFirst } from "../../lib/list-order";
	import { collapseIn, collapseOut, reflow } from "../../lib/motion";
	import { isMissingRow, type Form, type Row } from "../../lib/connection-form";
	import type { CatalogModel, ConnectionResult } from "../../lib/types";

	/**
	 * The models of the connection being edited, one row each (logo, name, status, inline test, enable switch,
	 * and a chevron to open full model settings), with upstream discovery and add-blank actions.
	 */
	let {
		form,
		connection,
		busy,
		discovering,
		note,
		catalogLoaded,
		matchedOf,
		canTest = false,
		tests = {},
		ontest,
		onopen,
		onadd,
		ondiscover,
		onremove,
		onprune,
	}: {
		form: Form;
		connection: { baseUrl: string; token: string } | null | undefined;
		busy: boolean;
		discovering: boolean;
		note: string;
		catalogLoaded: boolean;
		matchedOf: (r: Row) => CatalogModel | null;
		canTest?: boolean;
		tests?: Record<string, ConnectionResult | "running">;
		ontest?: (modelId: string) => void;
		onopen: (index: number) => void;
		onadd: () => void;
		ondiscover: () => void;
		onremove: (index: number) => void;
		/** drop every model the upstream no longer lists */
		onprune: () => void;
	} = $props();

	const gone = $derived(form.rows.filter(isMissingRow).length);
	const ordered = $derived(
		sortActiveFirst(
			form.rows.map((row, index) => ({ row, index })),
			({ row }) => (row.disabled ? 2 : isMissingRow(row) ? 1 : 0),
		),
	);
</script>

<section class="fsec">
	<div class="mhead">
		{#if form.isNew}<div class="section-label">{t("모델 ({n})", { n: form.rows.length })}</div>{/if}
		<div class="mact">
			<Button size="sm" disabled={discovering || busy} onclick={ondiscover}>
				<Icon name="download" /> {discovering ? t("불러오는 중…") : t("업스트림에서 불러오기")}
			</Button>
			{#if gone > 1}
				<ConfirmButton size="sm" danger confirmLabel={t("정말 삭제")} disabled={busy || discovering} onconfirm={onprune}>{t("불러오지 못한 {n}개 삭제", { n: gone })}</ConfirmButton>
			{/if}
		</div>
	</div>
	{#if note}<p class="hint note" role="status" in:collapseIn out:collapseOut>{note}</p>{/if}
	<div class="mpick">
		{#each ordered as { row: r, index: i } (r)}
			{@const id = r.id.trim()}
			{@const unavailable = isMissingRow(r)}
			{@const probe = id ? tests[id] : undefined}
			<div class="mitem" class:off={r.disabled || unavailable} animate:reflow>
				<div class="mrow">
					<!-- .wide: a row-wide button must not shrink on press, or the chevron at its edge slides out from under the pointer and the click is lost -->
					<button type="button" class="mopen wide" disabled={discovering} onclick={() => onopen(i)}>
						<span class="mlogo"><ModelLogo conn={connection} icon={r.icon} provider={form.id} model={r.id} size={18} /></span>
						<span class="midentity">
							<span class="mname" data-tip={r.name.trim() || id}>{r.name.trim() || id || t("새 모델")}</span>
							{#if unavailable}
								<Badge tone="neutral" size="sm"><Icon name="alert" />{t("불러오지 못함")}</Badge>
							{:else if !id}
								<Badge tone="danger" size="sm" mono><Icon name="alert" />{t("ID 필요")}</Badge>
							{:else if catalogLoaded && !matchedOf(r)}
								<InlineFacts items={[t("수동 입력")]} />
							{/if}
						</span>
						{#if (r.upstreamId === id && !unavailable) || matchedOf(r)}
							<!-- fixed slots: the server glyph sits at one x on every row, and a truncated name never clips it -->
							<span class="mmeta">
								<span class="mslot">{#if r.upstreamId === id && !unavailable}<span class="lockic" role="img" aria-label={t("업스트림 제공")} data-tip={t("업스트림 제공")}><Icon name="server" /></span>{/if}</span>
								<span class="mslot">{#if matchedOf(r)}<span class="mchk" role="img" aria-label={matchedOf(r)?.id} data-tip={matchedOf(r)?.id}><Icon name="check" /></span>{/if}</span>
							</span>
						{/if}
						<Icon name="chevron-right" />
					</button>
					<div class="mcontrols">
						{#if ontest && !form.isNew}
							<Button variant="ghost" size="sm" class={r.disabled ? "hidden" : ""} disabled={r.disabled || probe === "running" || !canTest || unavailable || !id} tabindex={r.disabled ? -1 : undefined} onclick={() => ontest(id)} title={t("실제 모델 요청을 1회 보냅니다 (요금이 발생할 수 있음)")}>
								{probe === "running" ? t("확인 중…") : t("테스트")}
							</Button>
						{/if}
						<Switch checked={!r.disabled} disabled={busy} label={t("{id} 사용", { id: r.name.trim() || id || t("새 모델") })} onchange={(on) => { r.disabled = !on; }} />
						<IconButton icon="trash" label={t("{name} 삭제", { name: r.name.trim() || id })} tip size="sm" disabled={busy || discovering} onclick={() => onremove(i)} />
					</div>
				</div>
				{#if !r.disabled && probe && probe !== "running"}
					<span class="res {probe.ok ? 'ok' : 'bad'}" role="status">{probe.ok ? `${t("성공")} ${duration(probe.durationMs)}${probe.text ? ` · “${probe.text.trim().slice(0, 40)}”` : ""}` : (probe.error ?? t("실패"))}</span>
				{/if}
			</div>
		{/each}
	</div>
	<Button variant="dashed" disabled={busy || discovering || form.rows.length >= 100} onclick={onadd}><Icon name="plus" /> {t("모델 추가")}</Button>
</section>

<style>
	.note {
		margin: 0;
	}
	.mhead {
		flex-wrap: wrap;
		display: flex;
		align-items: center;
		gap: 8px;
	}
	.mhead :global(svg) {
		width: 14px;
		height: 14px;
		stroke-width: 2;
	}
	.mmeta {
		flex: none;
		display: flex;
		align-items: center;
		gap: 4px;
	}
	.mslot {
		width: 16px;
		height: 16px;
		display: grid;
		place-items: center;
	}
	.lockic,
	.mchk {
		display: grid;
		place-items: center;
	}
	.mpick {
		container-type: inline-size;
		display: flex;
		flex-direction: column;
		border: 1px solid var(--border);
		border-radius: var(--radius);
		overflow: hidden;
	}
	.mact {
		margin-left: auto;
		justify-content: flex-end;
		flex-wrap: wrap;
		display: flex;
		align-items: center;
		gap: 8px;
	}
	.mopen {
		flex: 1;
		min-width: 0;
		display: flex;
		align-items: center;
		gap: 8px;
		min-height: 46px;
		text-align: left;
	}
	.mopen:focus-visible {
		outline-offset: -2px; /* the first and last row meet the clipped list border */
	}
	.mitem {
		display: flex;
		flex-direction: column;
		padding: 0 12px;
		background: var(--bg-elev);
		border-bottom: 1px solid var(--border);
		transition: background var(--motion-fast) var(--ease-std);
	}
	.mrow,
	.mcontrols {
		display: flex;
		align-items: center;
		gap: 8px;
	}
	.mcontrols {
		flex: none;
	}
	.mrow :global(.btn.hidden) {
		visibility: hidden;
	}
	.res {
		padding: 0 0 8px 24px;
		font-size: var(--fs-xs);
		overflow-wrap: anywhere;
	}
	.res.ok {
		color: var(--ok);
	}
	.res.bad {
		color: var(--danger);
	}
	/* pressing the row tints the whole line (test and switch included); the global .wide tint (a square inside the row padding) is switched off */
	.mitem:has(.mopen:is(:active, :global([data-touch-press])):not(:disabled):not([aria-disabled="true"])) {
		background: var(--bg-press);
	}
	.mopen {
		--row-press: transparent;
	}
	.mitem:last-child {
		border-bottom: 0;
	}
	@media (hover: hover) {
		.mitem:hover:where(:has(.mopen:not(:disabled):not([aria-disabled="true"]))) {
			background: var(--bg-hover);
		}
	}
	.midentity {
		display: flex;
		flex: 1;
		min-width: 0;
		gap: 4px 8px;
		align-items: center;
		justify-content: space-between;
	}
	.midentity :global(.inline-facts) { flex: none; }
	.mname {
		min-width: 0;
		font-size: var(--fs-md);
		line-height: 20px;
		font-weight: 550;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.mitem :global(.lockic svg:not(.model):not(.logo)) {
		width: 14px;
		height: 14px;
		opacity: 0.7;
	}
	.mitem :global(.mchk svg:not(.model):not(.logo)) {
		width: 14px;
		height: 14px;
		stroke: var(--ok);
		stroke-width: 2.4;
	}
	.mitem :global(svg:not(.model):not(.logo)) {
		flex: none;
		width: 16px;
		height: 16px;
		stroke: var(--text-faint);
		stroke-width: 1.9;
	}
	/* a badge's icon keeps the badge's own size and colour */
	/* same :not() chain as the generic icon rule above, or that rule (higher specificity) makes badge icons 16px */
	.mitem :global(.badge svg:not(.model):not(.logo)) {
		width: 12px;
		height: 12px;
		stroke: currentColor;
		stroke-width: 2.4;
	}
	.mitem.off .mname,
	.mitem.off .mlogo {
		opacity: 0.5;
	}
	.mlogo {
		flex: none;
		display: grid;
		place-items: center;
		color: var(--text-dim);
	}
	.mitem :global(svg.model) {
		stroke: none;
		fill: currentColor;
		width: 18px;
		height: 18px;
	}
	@container (max-width: 480px) {
		.mitem { padding-block: 4px; }
		.midentity { flex-direction: column; align-items: flex-start; }
		.mname { max-width: 100%; }
		.mopen { padding-block: 4px; }
		.mrow :global(.btn.hidden) { display: none; }
	}
	/* When an upstream mark or the deletion column leaves too little room, give the name its own row. */
	@container (max-width: 400px) {
		.mrow { flex-wrap: wrap; justify-content: flex-end; row-gap: 4px; }
		.mopen { flex: 1 0 100%; }
	}
	.fsec {
		display: flex;
		flex-direction: column;
		gap: 12px;
	}
</style>
