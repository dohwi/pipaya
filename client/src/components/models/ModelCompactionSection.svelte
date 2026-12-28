<script lang="ts">
	import Button from "../ui/Button.svelte";
	import RangeField from "../ui/RangeField.svelte";
	import Segmented from "../ui/Segmented.svelte";
	import SettingRow from "../ui/SettingRow.svelte";
	import ModelField from "./ModelField.svelte";
	import { Api, type Connection } from "../../lib/api";
	import { t } from "../../lib/i18n";
	import { isAcpProvider } from "../../lib/agent-family";
	import type { CompactionSettings, ModelCompaction, ModelInfo, ProviderInfo } from "../../lib/types";

	/**
	 * One model's own compaction settings on its page in the connection dialog: the summary model, automatic compaction,
	 * its threshold and how much recent conversation stays verbatim. Every value left alone follows the server-wide
	 * "컨텍스트 압축" settings, which this reads to show what "기본" means. Edits go into `value` like the rest of the page.
	 */
	let {
		value = $bindable(),
		connection,
	}: {
		value: ModelCompaction | undefined;
		connection: Connection | undefined;
	} = $props();

	let global = $state<CompactionSettings | null>(null);
	let models = $state<ModelInfo[]>([]);
	let providers = $state<ProviderInfo[]>([]);
	/** An older server has no per-model settings: the section stays hidden. */
	let supported = $state(false);
	$effect(() => {
		global = null;
		supported = false;
		if (!connection) return;
		const controller = new AbortController();
		const api = new Api(connection).scoped(controller.signal);
		void Promise.all([api.compactionSettings(), api.models(), api.providers()]).then(([c, m, p]) => {
			if (controller.signal.aborted) return;
			global = c.settings;
			// compaction runs as an API call: the server refuses an agent CLI model for it
			models = m.filter((x) => !x.imageGeneration && x.api !== "acp" && !isAcpProvider(x.provider));
			providers = p;
			supported = true;
		}).catch(() => {});
		return () => controller.abort();
	});

	let pctDrag = $state<number | null>(null);
	let keepDrag = $state<number | null>(null);

	/** Sets one field; `undefined` clears it back to the server-wide value. */
	function set<K extends keyof ModelCompaction>(key: K, v: ModelCompaction[K] | undefined) {
		const next: ModelCompaction = { ...value };
		if (v === undefined) delete next[key];
		else next[key] = v;
		value = Object.keys(next).length ? next : undefined;
	}

	const autoMode = $derived<"follow" | "on" | "off">(value?.auto === undefined ? "follow" : value.auto ? "on" : "off");
	const autoOn = $derived(value?.auto ?? global?.auto ?? true);
	const pct = $derived(value?.thresholdPercent ?? global?.thresholdPercent ?? 90);
	const keep = $derived(value?.keepRecentTokens ?? global?.keepRecentTokens ?? 20_000);
	const globalModel = $derived(global?.model ? models.find((m) => m.provider === global!.model!.provider && m.id === global!.model!.model) : undefined);
	const globalModelName = $derived(global?.model ? (globalModel?.name ?? global.model.model) : t("대화 모델"));
	const own = $derived(value?.model ? models.find((m) => m.provider === value!.model!.provider && m.id === value!.model!.model) : undefined);
	const ownBroken = $derived(Boolean(value?.model) && (!own || !own.configured));
	const tokens = (v: number) => v.toLocaleString();
</script>

{#if supported && global}
	{@const g = global}
	<section class="fsec set-group">
		<div class="section-label">{t("컨텍스트 압축")}</div>
		<ModelField
			{models}
			{providers}
			conn={connection ? { baseUrl: connection.baseUrl, token: connection.token } : null}
			value={value?.model ?? null}
			level={value?.model?.thinkingLevel ?? null}
			allowUnset
			unsetLabel={t("기본 설정 따름")}
			placeholder={t("기본 설정 따름 ({model})", { model: globalModelName })}
			label={t("압축 모델")}
			invalid={ownBroken}
			onpick={(c) => set("model", c ? { provider: c.provider, model: c.model, ...(c.thinkingLevel ? { thinkingLevel: c.thinkingLevel } : {}) } : undefined)}
		/>
		<p class="hint note">
			{#if ownBroken}
				<span class="bad">{t("이 모델을 쓸 수 없어 기본 압축 모델로 요약합니다. 다른 모델을 고르세요.")}</span>
			{:else if value?.model}
				{t("이 모델로 대화할 때는 고른 모델이 요약합니다.")}
			{:else}
				{g.model ? t("기본 설정 따름 ({model})", { model: globalModelName }) : t("모델 설정의 컨텍스트 압축 모델을 따릅니다.")}
			{/if}
		</p>
		<SettingRow label={t("자동 압축")} hint={autoMode === "follow" ? t("기본 설정 따름 ({state})", { state: g.auto ? t("켜짐") : t("꺼짐") }) : t("이 모델에만 적용")}>
			<Segmented
				size="sm"
				full={false}
				label={t("자동 압축")}
				value={autoMode}
				onchange={(m) => set("auto", m === "follow" ? undefined : m === "on")}
				options={[
					{ id: "follow", label: t("기본") },
					{ id: "on", label: t("켜기") },
					{ id: "off", label: t("끄기") },
				]}
			/>
		</SettingRow>
		<RangeField
			label={t("자동 압축 기준")}
			min={30}
			max={95}
			step={5}
			value={pctDrag ?? pct}
			disabled={!autoOn}
			oninput={(v) => (pctDrag = v)}
			onchange={(v) => { pctDrag = null; set("thresholdPercent", v); }}
			alignAction
			trailing={value?.thresholdPercent !== undefined ? pctReset : undefined}
		/>
		<p class="hint note">
			{pctDrag !== null || value?.thresholdPercent !== undefined
				? t("컨텍스트가 {percent}%를 넘으면 압축합니다 (기본 {default}%)", { percent: pctDrag ?? pct, default: g.thresholdPercent })
				: t("기본 설정 따름: 컨텍스트가 {percent}%를 넘으면 압축합니다", { percent: pctDrag ?? pct })}
		</p>
		<RangeField
			label={t("최근 대화 보존량")}
			min={4000}
			max={100000}
			step={2000}
			format={tokens}
			value={keepDrag ?? keep}
			oninput={(v) => (keepDrag = v)}
			onchange={(v) => { keepDrag = null; set("keepRecentTokens", v); }}
			alignAction
			trailing={value?.keepRecentTokens !== undefined ? keepReset : undefined}
		/>
		<p class="hint note">
			{keepDrag !== null || value?.keepRecentTokens !== undefined
				? t("압축 후 최근 대화 약 {tokens} 토큰을 원문 그대로 남깁니다 (기본 {default})", { tokens: tokens(keepDrag ?? keep), default: tokens(g.keepRecentTokens ?? 20_000) })
				: t("기본 설정 따름: 최근 대화 약 {tokens} 토큰을 원문 그대로 남깁니다", { tokens: tokens(keepDrag ?? keep) })}
		</p>
	</section>
{/if}

{#snippet pctReset()}<Button size="sm" onclick={() => set("thresholdPercent", undefined)}>{t("기본값")}</Button>{/snippet}
{#snippet keepReset()}<Button size="sm" onclick={() => set("keepRecentTokens", undefined)}>{t("기본값")}</Button>{/snippet}

<style>
	.fsec {
		display: flex;
		flex-direction: column;
		gap: 8px;
		container-type: inline-size;
	}
	.note {
		overflow-wrap: anywhere;
		margin: 0;
	}
	.bad {
		color: var(--danger);
	}

	.fsec :global(.range.act) {
		grid-template-columns: minmax(0, 1fr) 64px 88px;
	}
	/* Keep the track usable even in a narrow settings pane with a wide viewport. */
	@container (max-width: 480px) {
		.fsec :global(.range.act) {
			grid-template-columns: minmax(0, 1fr) 80px;
			row-gap: 4px;
		}
		.fsec :global(.range > label) {
			display: contents;
		}
		.fsec :global(.range input) {
			grid-row: 2;
			width: 100%;
			height: 36px;
		}
	}
	@container (max-width: 320px) {
		.fsec :global(.row > .seg) {
			width: 100%;
		}
	}
</style>
