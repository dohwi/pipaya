<script lang="ts">
	import SettingGroup from "../settings/SettingGroup.svelte";
	import { t } from "../../lib/i18n";
	import { app } from "../../lib/store.svelte";
	import { modelSetting } from "../../lib/model-setting.svelte";
	import ServerModelField from "./ServerModelField.svelte";
	import type { ImageModelSettings, ModelInfo, ProviderInfo } from "../../lib/types";

	/**
	 * The image model agents draw with. Image models never run a chat; picking one here gives every agent the
	 * `generate_image` tool (it can be switched off under the agent tools). Shown only when a connection has one.
	 */
	let { serverId, models, providers }: { serverId: string; models: ModelInfo[]; providers: ProviderInfo[] } = $props();

	const imageModels = $derived(models.filter((m) => m.imageGeneration));
	const server = $derived(app.servers.find((s) => s.id === serverId));
	const setting = modelSetting<ImageModelSettings>(
		() => server, (a) => a.imageModelSettings(), (a, next) => a.setImageModelSettings(next),
		(error) => t("이미지 모델을 저장하지 못했습니다: {error}", { error }),
	);
	const settings = $derived(setting.settings);
	const info = $derived(settings?.model ? imageModels.find((m) => m.provider === settings!.model!.provider && m.id === settings!.model!.model) : undefined);
	const noKey = $derived(Boolean(settings?.model) && providers.some((p) => p.id === settings!.model!.provider && !p.configured));
</script>

{#if settings && (imageModels.length || settings.model)}
	{@const s = settings}
	<SettingGroup
		label={t("이미지 모델")}
		value={setting.busy ? t("저장 중…") : info?.name ?? s.model?.model ?? t("사용 안 함")}
		attention={!!setting.error || (!!s.model && (noKey || !info?.configured))}
	>
	<section>
		<ServerModelField
			{serverId}
			models={imageModels}
			{providers}
			value={s.model}
			allowUnset
			unsetLabel={t("사용 안 함")}
			placeholder={t("사용 안 함")}
			disabled={setting.busy}
			label={t("이미지 모델")}
			onpick={(c) => setting.save({ model: c ? { provider: c.provider, model: c.model } : null })}
		/>
		<p class="hint note" class:danger={s.model && (noKey || !info?.configured)}>
			{#if !s.model}
				{t("고른 모델로 에이전트가 그림을 그립니다.")}
			{:else if !info && !noKey}
				{t("고른 모델을 더 이상 찾을 수 없어 이미지 생성이 꺼져 있습니다.")}
			{:else if noKey || !info?.configured}
				{t("이 모델의 연결에 키가 없어 그림을 그릴 수 없습니다. 키를 설정하거나 다른 모델을 고르세요.")}
			{:else}
				{t("에이전트가 이 모델로 그림을 그립니다. 아래 에이전트 도구에서 끌 수 있습니다.")}
			{/if}
		</p>
		{#if setting.error}<p class="hint note danger" role="alert">{setting.error}</p>{/if}
	</section>
	</SettingGroup>
{/if}

<style>
	section {
		display: flex;
		flex-direction: column;
		gap: 8px;
	}
	section > :global(.trigger.field) {
		height: auto;
		min-height: var(--control-h);
		padding-block: 8px;
	}
	section > :global(.trigger.field .mname) {
		white-space: normal;
		overflow-wrap: anywhere;
	}
	@media (pointer: coarse) {
		section > :global(.trigger.field) { min-height: 44px; }
	}
	.note {
		overflow-wrap: anywhere;
		margin: 0;
	}
</style>
