<script lang="ts">
	import NumberField from "../ui/NumberField.svelte";
	import RangeField from "../ui/RangeField.svelte";
	import SettingRow from "../ui/SettingRow.svelte";
	import Switch from "../ui/Switch.svelte";
	import { t } from "../../lib/i18n";
	import { ACP_COMPACT, compactPercentOf, percentToCompact, tokenLimitOf } from "../../lib/acp-profiles";
	import type { AcpCompactionCaps, AcpCompactionEntry } from "../../lib/types";

	/**
	 * How one agent CLI compacts its own context, for every account of it. pipaya does not compact a CLI chat: the server
	 * hands these to the CLI through its own switches when it starts, so they reach the next CLI started. The server says
	 * which settings the CLI has (`caps`); a CLI with none gets a note that it compacts on its own.
	 */
	let { name, caps, value, busy, embedded = false, onsave }: {
		name: string;
		caps: AcpCompactionCaps;
		value: AcpCompactionEntry;
		busy: boolean;
		/** When inside a modal sheet, omit the bordered `.set-group` card so there is no box-in-box. */
		embedded?: boolean;
		onsave: (patch: Partial<AcpCompactionEntry>) => Promise<boolean>;
	} = $props();

	const uid = $props.id();
	const tokenId = `${uid}-tokens`;

	let pct = $state<number | null>(null); // slider value while dragging
	let tokensError = $state("");
	const shownPct = $derived(pct ?? compactPercentOf(value.thresholdPercent));
	const pctLabel = (v: number) => (v === ACP_COMPACT.percentDefault ? t("기본") : `${v}%`);
	/** Without an on/off switch, the CLI always compacts on its own. */
	const on = $derived(!caps.auto || value.auto);

	async function saveTokens(e: Event & { currentTarget: HTMLInputElement }) {
		// a number field reads text it cannot parse as "": that must not save as "the CLI's own"
		const next = e.currentTarget.validity.badInput ? undefined : tokenLimitOf(e.currentTarget.value);
		if (next === undefined) {
			tokensError = t("{min}~{max} 사이의 정수를 입력하거나 비워 두세요", { min: ACP_COMPACT.minTokens.toLocaleString(), max: ACP_COMPACT.maxTokens.toLocaleString() });
			e.currentTarget.value = value.tokenLimit === null ? "" : String(value.tokenLimit);
			return;
		}
		tokensError = "";
		if (next !== value.tokenLimit) await onsave({ tokenLimit: next });
	}
</script>

{#if caps.auto || caps.percent || caps.tokens}
	<section class:set-group={!embedded} class:fsec={embedded}>
		<div class="section-label">{t("컨텍스트 압축")}</div>
		{#if caps.auto}
			<SettingRow label={t("자동 압축")} hint={t("컨텍스트가 가득 차면 CLI가 스스로 압축합니다")}>
				<Switch checked={value.auto} label={t("자동 압축")} disabled={busy} onchange={(v) => void onsave({ auto: v })} />
			</SettingRow>
		{/if}
		{#if caps.percent}
			<RangeField
				label={t("자동 압축 기준")}
				min={ACP_COMPACT.minPercent}
				max={ACP_COMPACT.percentDefault}
				step={5}
				value={shownPct}
				format={pctLabel}
				disabled={busy || !on}
				oninput={(v) => (pct = v)}
				onchange={(v) => { pct = null; void onsave({ thresholdPercent: percentToCompact(v) }); }}
			/>
			<p class="hint">
				{shownPct === ACP_COMPACT.percentDefault
					? t("{name} 자체 기준에 맡깁니다. 기준은 더 앞당길 수만 있습니다.", { name })
					: t("컨텍스트가 {percent}%에 닿으면 압축합니다. {name} 자체 기준보다 늦출 수는 없습니다.", { percent: shownPct, name })}
			</p>
		{/if}
		{#if caps.tokens}
			<SettingRow label={t("압축 기준 토큰")} for={tokenId} dim={!on} hint={t("이만큼 차면 {name}이(가) 압축합니다. 비워 두면 {name} 기본값", { name })}>
				<NumberField id={tokenId} width="120px" min={ACP_COMPACT.minTokens} max={ACP_COMPACT.maxTokens} step={10000} placeholder={t("기본")}
					value={value.tokenLimit ?? ""} disabled={busy || !on} ariaLabel={t("압축 기준 토큰")} oninput={() => (tokensError = "")} onchange={saveTokens} />
			</SettingRow>
			{#if tokensError}<p class="hint danger" role="alert">{tokensError}</p>{/if}
		{/if}
		<p class="hint">{t("새로 시작하는 CLI부터 적용됩니다. 이미 열린 대화는 CLI가 다시 시작될 때 바뀝니다.")}</p>
	</section>
{:else}
	<!-- every CLI compacts on its own; say so even when it offers nothing to tune, so it does not look unsupported -->
	<section class:set-group={!embedded} class:fsec={embedded}>
		<div class="section-label">{t("컨텍스트 압축")}</div>
		<p class="hint">{t("{name}은(는) 컨텍스트가 가득 차면 스스로 압축합니다. 압축 시점을 바꾸는 설정은 제공하지 않습니다.", { name })}</p>
	</section>
{/if}

<style>
	section {
		display: flex;
		flex-direction: column;
		gap: 8px;
		container-type: inline-size;
	}
	.hint {
		margin: 0;
	}

	section :global(.range) {
		grid-template-columns: minmax(0, 1fr) 64px;
	}
	/* Keep the track usable even in a narrow settings pane with a wide viewport. */
	@container (max-width: 360px) {
		section :global(.range) {
			grid-template-columns: minmax(0, 1fr) auto;
			row-gap: 4px;
		}
		section :global(.range > label) {
			display: contents;
		}
		section :global(.range input) {
			grid-row: 2;
			grid-column: 1 / -1;
			width: 100%;
			height: 36px;
		}
	}
</style>
