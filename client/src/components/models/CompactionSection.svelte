<script lang="ts">
	import SettingGroup from "../settings/SettingGroup.svelte";
	import Accordion from "../ui/Accordion.svelte";
	import Badge from "../ui/Badge.svelte";
	import Button from "../ui/Button.svelte";
	import Notice from "../ui/Notice.svelte";
	import RangeField from "../ui/RangeField.svelte";
	import Segmented from "../ui/Segmented.svelte";
	import SettingRow from "../ui/SettingRow.svelte";
	import Switch from "../ui/Switch.svelte";
	import { t } from "../../lib/i18n";
	import { app } from "../../lib/store.svelte";
	import { modelSetting } from "../../lib/model-setting.svelte";
	import ServerModelField from "./ServerModelField.svelte";
	import type { CompactionPrompt, CompactionPromptStyle, CompactionSettings, CompactionSettingsInfo, ModelInfo, ProviderInfo } from "../../lib/types";

	const FALLBACK_PROMPT: CompactionPrompt = { style: "default", instructions: "", override: null };
	const DEFAULT_KEEP_RECENT = 20_000;
	const DEFAULT_SUMMARY_MAX = 4_096;
	const tokens = (v: number) => v.toLocaleString();

	/**
	 * Which model writes the summary when a conversation is compacted, whether that happens on its own when the
	 * context fills up, and optional summary prompt / token budget settings. Hidden when the settings cannot be read.
	 */
	let { serverId, models, providers }: { serverId: string; models: ModelInfo[]; providers: ProviderInfo[] } = $props();

	const server = $derived(app.servers.find((s) => s.id === serverId));
	const setting = modelSetting<CompactionSettings, CompactionSettingsInfo>(
		() => server, (a) => a.compactionSettings(), (a, next) => a.setCompactionSettings(next),
		(error) => t("압축 설정을 저장하지 못했습니다: {error}", { error }),
	);
	const settings = $derived(setting.settings);
	let pct = $state<number | null>(null); // slider value while dragging
	let keepRecentDrag = $state<number | null>(null);
	let summaryMaxDrag = $state<number | null>(null);
	const info = $derived(settings?.model ? models.find((m) => m.provider === settings!.model!.provider && m.id === settings!.model!.model) : undefined);
	/** The saved model's connection exists but has no usable key (its models are then missing from the list). */
	const noKey = $derived(Boolean(settings?.model) && providers.some((p) => p.id === settings!.model!.provider && !p.configured));
	const def = $derived(setting.defaults);

	const supportsPrompt = $derived(settings?.prompt !== undefined);
	const supportsTokens = $derived(settings?.keepRecentTokens !== undefined && settings?.summaryMaxTokens !== undefined);
	const prompt = $derived<CompactionPrompt>(settings?.prompt ?? FALLBACK_PROMPT);
	const defPrompt = $derived<CompactionPrompt>(def?.prompt ?? FALLBACK_PROMPT);
	const renderedDefault = $derived(setting.snapshot?.renderedPrompt?.defaultBody ?? "");
	const renderedLockedFooter = $derived(setting.snapshot?.renderedPrompt?.lockedFooter ?? "");
	const overrideMax = $derived(setting.snapshot?.renderedPrompt ? 8000 : 4000);
	const defKeepRecent = $derived(def?.keepRecentTokens ?? DEFAULT_KEEP_RECENT);
	const defSummaryMax = $derived(def?.summaryMaxTokens ?? DEFAULT_SUMMARY_MAX);
	const keepRecent = $derived(settings?.keepRecentTokens ?? defKeepRecent);
	const summaryMax = $derived(settings?.summaryMaxTokens ?? defSummaryMax);

	const advancedCustomized = $derived(
		(supportsPrompt && JSON.stringify(prompt) !== JSON.stringify(defPrompt)) ||
			(supportsTokens && (keepRecent !== defKeepRecent || summaryMax !== defSummaryMax)),
	);

	let instDraft = $state("");
	let overDraft = $state("");
	let synced = { inst: "", over: "" };

	const resolveOverride = (draft: string, defaultBody: string): string | null => {
		const trimmed = draft.trim();
		if (!trimmed) return null;
		if (defaultBody && trimmed === defaultBody.trim()) return null;
		return trimmed;
	};

	const syncFromConfirmed = (force = false) => {
		const snap = setting.snapshot;
		const confirmedPrompt = snap?.settings.prompt ?? FALLBACK_PROMPT;
		const confirmedDefault = snap?.renderedPrompt?.defaultBody ?? "";
		const next = { inst: confirmedPrompt.instructions, over: confirmedPrompt.override ?? confirmedDefault };
		if (force || instDraft.trim() === synced.inst.trim()) instDraft = next.inst;
		if (force || overDraft.trim() === synced.over.trim()) overDraft = next.over;
		synced = next;
	};

	$effect(() => {
		// Re-sync only against server-confirmed snapshots so optimistic rollbacks never wipe an unsaved draft.
		void setting.snapshot;
		syncFromConfirmed(false);
	});

	const resolvedOver = $derived(resolveOverride(overDraft, renderedDefault));
	const overrideActive = $derived(prompt.override !== null);
	const overrideRestorable = $derived(overrideActive || overDraft !== renderedDefault);
	const promptDirty = $derived(
		instDraft.trim() !== prompt.instructions || resolvedOver !== prompt.override,
	);
	const canResetAdvanced = $derived(advancedCustomized || promptDirty);

	const saveCompaction = (patch: Partial<CompactionSettings>) => {
		if (!settings) return Promise.resolve(false);
		return setting.save({ ...settings, ...patch });
	};

	const savePromptDrafts = async () => {
		const ok = await saveCompaction({
			prompt: {
				...prompt,
				instructions: instDraft.trim(),
				override: resolvedOver,
			},
		});
		if (ok) syncFromConfirmed(true);
	};

	const resetOverride = async () => {
		overDraft = renderedDefault;
		synced = { ...synced, over: renderedDefault };
		if (prompt.override !== null) {
			const ok = await saveCompaction({ prompt: { ...prompt, override: null } });
			if (ok) syncFromConfirmed(true);
		}
	};

	const resetAdvanced = async () => {
		instDraft = defPrompt.instructions;
		overDraft = renderedDefault;
		synced = { inst: defPrompt.instructions, over: renderedDefault };
		if (!advancedCustomized) return;
		const ok = await saveCompaction({
			...(supportsTokens
				? {
						keepRecentTokens: defKeepRecent,
						summaryMaxTokens: defSummaryMax,
					}
				: {}),
			...(supportsPrompt ? { prompt: defPrompt } : {}),
		});
		if (ok) syncFromConfirmed(true);
	};
</script>

{#if settings}
	{@const s = settings}
	<SettingGroup
		label={t("컨텍스트 압축 모델")}
		value={setting.busy ? t("저장 중…") : promptDirty ? t("저장 전") : s.auto ? t("자동 압축 {percent}%", { percent: s.thresholdPercent }) : t("수동 압축")}
		attention={!!setting.error || (!!s.model && (noKey || !info?.configured))}
	>
	<section>
		<div class="crow">
			<div class="cfield">
				<ServerModelField
					{serverId}
					{models}
					{providers}
					value={s.model}
					level={s.model?.thinkingLevel ?? null}
					allowUnset
					unsetLabel={t("대화 모델 그대로 사용")}
					placeholder={t("대화 모델 그대로 사용")}
					disabled={setting.busy}
					label={t("컨텍스트 압축 모델")}
					onpick={(c) => setting.save({ ...s, model: c })}
				/>
			</div>
		</div>
		<p class="hint note">
			{#if !s.model}
				{t("대화에서 쓰는 모델이 요약합니다.")}
			{:else if noKey || (info && !info.configured)}
				<span class="bad">{t("이 모델의 연결에 키가 없어 압축이 실패합니다. 키를 설정하거나 다른 모델을 고르세요.")}</span>
			{:else if !info}
				<span class="bad">{t("이 모델을 찾을 수 없어 압축이 실패합니다. 연결이나 모델이 바뀌었는지 확인하고 다른 모델을 고르세요.")}</span>
			{:else}
				{t("이 모델이 요약합니다. 가볍고 저렴한 모델을 권장합니다.")}
			{/if}
		</p>
		<SettingRow label={t("자동 압축")} hint={t("컨텍스트가 가득 차면 자동으로 압축")}>
			<Switch checked={s.auto} label={t("자동 압축")} disabled={setting.busy} onchange={(on) => void setting.save({ ...s, auto: on })} />
		</SettingRow>
		<RangeField
			label={t("자동 압축 기준")}
			min={30}
			max={95}
			step={5}
			value={pct ?? s.thresholdPercent}
			disabled={setting.busy || !s.auto}
			oninput={(v) => (pct = v)}
			onchange={(v) => { pct = null; void setting.save({ ...s, thresholdPercent: v }); }}
		/>
		<p class="hint note">{t("컨텍스트가 {percent}%를 넘으면 다음 메시지 전에 압축합니다 (기본 {default}%)", { percent: pct ?? s.thresholdPercent, default: def?.thresholdPercent ?? 90 })}</p>
		{#if s.prepareAhead !== undefined}
			<SettingRow label={t("요약 미리 준비")} hint={t("압축 기준에 가까워지면 요약을 미리 만들어 기다리는 시간을 줄입니다. 쓰지 않은 요약도 토큰을 씁니다.")} dim={!s.auto}>
				<Switch checked={s.prepareAhead} label={t("요약 미리 준비")} disabled={setting.busy || !s.auto} onchange={(on) => void setting.save({ ...s, prepareAhead: on })} />
			</SettingRow>
		{/if}
		{#if supportsPrompt || supportsTokens}
			<Accordion variant="line">
				{#snippet head()}
					<span>{t("요약 프롬프트 및 고급 설정")}</span>
					{#if promptDirty}
						<Badge tone="accent">{t("작성 중")}</Badge>
					{:else if advancedCustomized}
						<Badge tone="accent">{t("수정됨")}</Badge>
					{/if}
				{/snippet}
				<div class="adv-body">
					{#if supportsPrompt}
						<SettingRow label={t("요약 스타일")} hint={overrideActive ? t("전체 요약 프롬프트를 직접 편집 중이어서 스타일과 추가 지침은 적용되지 않습니다") : t("압축 요약이 중점적으로 보존할 정보")} dim={overrideActive}>
							<Segmented
								size="sm"
								full={false}
								label={t("요약 스타일")}
								value={prompt.style}
								onchange={(id) => saveCompaction({ prompt: { ...prompt, style: id as CompactionPromptStyle } })}
								options={[
									{ id: "default", label: t("기본"), disabled: setting.busy || overrideActive },
									{ id: "concise", label: t("간결"), disabled: setting.busy || overrideActive },
									{ id: "code", label: t("코드 중심"), disabled: setting.busy || overrideActive },
								]}
							/>
						</SettingRow>
						<label class="field-wrap" class:dim={overrideActive}>
							<span class="field-label">{t("추가 요약 지침")}</span>
							<textarea
								class="field area"
								rows="2"
								maxlength={1000}
								placeholder={t("예: 결정된 API 스펙과 실패한 시도를 반드시 기록")}
								disabled={setting.busy || overrideActive}
								bind:value={instDraft}
							></textarea>
						</label>
					{/if}
					{#if supportsTokens}
						<RangeField
							label={t("최근 대화 보존량")}
							min={4000}
							max={100000}
							step={2000}
							format={tokens}
							value={keepRecentDrag ?? keepRecent}
							disabled={setting.busy}
							oninput={(v) => (keepRecentDrag = v)}
							onchange={(v) => {
								keepRecentDrag = null;
								saveCompaction({ keepRecentTokens: v });
							}}
						/>
						<p class="hint note">
							{t("압축 시 최근 대화를 원문 그대로 남길 대략적인 토큰 수 (기본 {default})", { default: tokens(defKeepRecent) })}
						</p>
						<RangeField
							label={t("요약 최대 길이")}
							min={1024}
							max={16384}
							step={512}
							format={tokens}
							value={summaryMaxDrag ?? summaryMax}
							disabled={setting.busy}
							oninput={(v) => (summaryMaxDrag = v)}
							onchange={(v) => {
								summaryMaxDrag = null;
								saveCompaction({ summaryMaxTokens: v });
							}}
						/>
						<p class="hint note">
							{t("요약 응답의 최대 출력 토큰 수 (기본 {default})", { default: tokens(defSummaryMax) })}
						</p>
					{/if}
					{#if supportsPrompt}
						<Accordion variant="line">
							{#snippet head()}
								<span>{t("고급: 전체 요약 프롬프트 직접 편집")}</span>
								{#if overrideActive}<Badge tone="accent">{t("직접 편집됨")}</Badge>{/if}
							{/snippet}
							<div class="over-body">
								<Notice tone="warn" size="sm" raised>
									{t("전체 요약 프롬프트를 수정하면 자동 압축에도 적용됩니다. 핵심 지침을 지우면 요약 품질이 떨어져 이후 대화 문맥이 제대로 이어지지 않을 수 있으므로, 위 추가 요약 지침을 사용하는 편이 안전합니다.")}
								</Notice>
								<p class="hint note">
									{renderedDefault
										? t("현재 적용 중인 기본 요약 프롬프트가 미리 채워져 있습니다. 수정하지 않으면 위의 스타일·추가 지침이 계속 적용되고, 기본 프롬프트가 업데이트되면 함께 반영됩니다.")
										: t("비워 두면 기본 프롬프트와 위 요약 스타일·추가 지침을 사용합니다.")}
								</p>
								<div class="over-head">
									<span class="field-label">{t("전체 요약 프롬프트")}</span>
									{#if overrideRestorable}
										<Button variant="ghost" size="sm" disabled={setting.busy} onclick={resetOverride}>
											{t("기본값 복원")}
										</Button>
									{/if}
								</div>
								<textarea
									class="field area"
									rows="6"
									maxlength={overrideMax}
									placeholder={renderedDefault ? "" : t("비워 두면 기본 프롬프트 사용")}
									aria-label={t("전체 요약 프롬프트")}
									disabled={setting.busy}
									bind:value={overDraft}
								></textarea>
								{#if renderedLockedFooter}
									<div class="locked-box" aria-label={t("자동 추가됨 (출력 형식·보안, 읽기 전용)")}>
										<div class="locked-label">{t("자동 추가됨 (출력 형식·보안, 읽기 전용)")}</div>
										<pre class="locked-text">{renderedLockedFooter}</pre>
									</div>
								{/if}
							</div>
						</Accordion>
					{/if}
					{#if promptDirty}<p class="hint note" role="status">{t("저장되지 않은 변경이 있습니다.")}</p>{/if}
					<div class="adv-actions">
						{#if supportsPrompt}
							<Button variant="primary" size="sm" disabled={!promptDirty || setting.busy} onclick={savePromptDrafts}>
								{t("지침 저장")}
							</Button>
						{/if}
						<Button variant="ghost" size="sm" disabled={!canResetAdvanced || setting.busy} onclick={resetAdvanced}>
							{t("기본값 복원")}
						</Button>
					</div>
				</div>
			</Accordion>
		{/if}
		{#if setting.error}<p class="hint note bad" role="alert">{setting.error}</p>{/if}
	</section>
	</SettingGroup>
{/if}

<style>
	section {
		display: flex;
		flex-direction: column;
		gap: 8px;
		container-type: inline-size;
	}
	.crow {
		display: flex;
		align-items: stretch;
		gap: 8px;
	}
	.cfield {
		flex: 1 1 0;
		min-width: 0;
	}
	.note {
		margin: 0;
	}
	.bad {
		color: var(--danger);
	}
	.adv-body,
	.over-body {
		display: flex;
		flex-direction: column;
		gap: 12px;
	}
	.field-wrap {
		display: flex;
		flex-direction: column;
		gap: 4px;
	}
	.field-wrap.dim {
		opacity: 0.55;
	}
	.over-head {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		justify-content: space-between;
		gap: 8px;
		min-height: 28px;
	}
	.field-label {
		font-size: var(--fs-xs);
		line-height: 16px;
		color: var(--text-dim);
	}
	.area {
		height: auto;
		min-height: 64px;
		padding: 8px 12px;
		resize: vertical;
		font-family: var(--mono);
		font-size: var(--fs-xs);
		line-height: 20px;
	}
	.adv-actions {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px;
	}
	.locked-box {
		display: flex;
		flex-direction: column;
		gap: 4px;
		padding: 8px 12px;
		border: 1px dashed var(--border-strong);
		border-radius: var(--radius-sm);
		background: var(--bg-code);
	}
	.locked-label {
		font-size: var(--fs-xs);
		line-height: 16px;
		color: var(--text-dim);
	}
	.locked-text {
		margin: 0;
		font-family: var(--mono);
		font-size: var(--fs-xs);
		line-height: 18px;
		color: var(--text-dim);
		white-space: pre-wrap;
		word-break: break-word;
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
	/* The outer accordion already supplies the inset for this nested section. */
	.adv-body :global(.line .head),
	.adv-body :global(.line .inner) {
		padding-inline: 0;
	}
	@container (max-width: 300px) {
		.adv-actions :global(.btn) {
			width: 100%;
		}
	}
	@container (max-width: 360px) {
		.adv-body :global(.seg.sm) {
			width: 100%;
			grid-auto-columns: auto;
		}
		.adv-body :global(.seg.sm > button) {
			padding: 0 4px;
			font-size: var(--fs-sm);
		}
	}
</style>
