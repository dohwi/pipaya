<script lang="ts">
	import { t } from "../../lib/i18n";
	import { app } from "../../lib/store.svelte";
	import { modelSetting } from "../../lib/model-setting.svelte";
	import ModelField from "./ModelField.svelte";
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
	const info = $derived(settings?.model ? models.find((m) => m.provider === settings!.model!.provider && m.id === settings!.model!.model) : undefined);
	const own = $derived(serverId === app.serverId);
</script>

{#if settings && (imageModels.length || settings.model)}
	{@const s = settings}
	<section class="set-group">
		<div class="section-label">{t("이미지 모델")}</div>
		<ModelField
			conn={server ? { baseUrl: server.baseUrl, token: server.token } : null}
			models={imageModels}
			{providers}
			value={s.model}
			favs={own ? app.favModels : []}
			onfav={own ? (p, id) => app.toggleFavModel(p, id) : undefined}
			onmove={own ? (p, id, dir, keys) => app.moveFavModel(p, id, dir, keys) : undefined}
			allowUnset
			unsetLabel={t("사용 안 함")}
			placeholder={t("사용 안 함")}
			disabled={setting.busy}
			label={t("이미지 모델")}
			onpick={(c) => void setting.save({ model: c ? { provider: c.provider, model: c.model } : null })}
		/>
		<p class="hint note">
			{#if !s.model}
				{t("고른 모델로 에이전트가 그림을 그립니다.")}
			{:else if !info}
				{t("고른 모델을 더 이상 찾을 수 없어 이미지 생성이 꺼져 있습니다.")}
			{:else if !info.configured}
				{t("이 모델의 연결에 키가 없어 그림을 그릴 수 없습니다. 키를 설정하거나 다른 모델을 고르세요.")}
			{:else}
				{t("에이전트가 이 모델로 그림을 그립니다. 아래 에이전트 도구에서 끌 수 있습니다.")}
			{/if}
		</p>
		{#if setting.error}<p class="hint note" role="alert">{setting.error}</p>{/if}
	</section>
{/if}

<style>
	section {
		display: flex;
		flex-direction: column;
		gap: 8px;
	}
	.note {
		margin: 0;
	}
</style>
