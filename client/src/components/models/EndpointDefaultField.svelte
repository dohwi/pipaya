<script lang="ts">
	import { untrack } from "svelte";
	import { t } from "../../lib/i18n";
	import { errorText } from "../../lib/api";
	import { endpointModels, launchKey, resolveLaunch, type LaunchRef } from "../../lib/session-launch";
	import { launchPreview } from "../settings/launch-preview";
	import { app } from "../../lib/store.svelte";
	import type { DefaultModelSelection, ModelInfo } from "../../lib/types";
	import Accordion from "../ui/Accordion.svelte";
	import FormField from "../ui/FormField.svelte";
	import ServerModelField from "./ServerModelField.svelte";

	/** One connection's (or CLI account's) default for new chats: the same picker as the server's, model, strength and speed together. */
	let { serverId, endpoint, models }: { serverId: string; endpoint: LaunchRef; models?: ModelInfo[] } = $props();
	const link = $derived(app.links[serverId]);
	/** The screen is rebuilt per server. A choice still queued when it closes must not follow the prop to the next one. */
	const home = untrack(() => serverId);
	// API settings fetch a fresh catalog, even when the server link still has its startup snapshot.
	const catalog = $derived(models ?? link?.models ?? []);
	// The CLI's own base entry is not offered in the picker; one saved earlier still reads as "the CLI picks" on the field.
	const eligible = $derived(endpointModels(endpoint, catalog, { includeUnavailable: true }).map(m => endpoint.profile === m.id ? { ...m, name: t("CLI 기본 모델") } : m));
	const stored = $derived(link?.endpointDefaults?.find(d => launchKey(d) === launchKey(endpoint)));
	const storedInfo = $derived(stored && eligible.find(m => m.id === stored.model && m.available !== false));
	const effective = $derived(link && resolveLaunch({ default: "server" }, link.launchChoices, catalog, link.serverDefault, endpoint, link.endpointDefaults));
	let busy = $state(false);
	async function save(c: DefaultModelSelection | null) {
		const target = app.links[home];
		if (!target || busy) return false;
		busy = true;
		try {
			await target.api.setEndpointDefault(endpoint, c);
			await target.refreshCatalog();
			return true;
		} catch (e) {
			app.toast(t("기본 모델을 바꾸지 못했습니다: {error}", { error: errorText(e) }), "error");
			return false;
		} finally { busy = false; }
	}
</script>

{#if link?.endpointDefaults && (eligible.length || stored)}
	<FormField group label={t("이 연결의 기본 모델")}>
		<ServerModelField
			{serverId}
			speed
			models={eligible}
			providers={link.providers}
			value={stored ? { provider: stored.provider, model: stored.model } : null}
			level={stored?.thinkingLevel ?? null}
			tier={stored?.serviceTier ?? null}
			allowUnset
			unsetLabel={t("자동 선택")}
			placeholder={t("자동 선택")}
			shownName={storedInfo?.name}
			invalid={Boolean(stored) && !storedInfo}
			disabled={busy}
			label={t("이 연결의 기본 모델")}
			onpick={save}
		/>
		{#if effective && link && !busy}<small class="hint">{t("현재 이 연결에서 시작하는 모델: {model}", { model: launchPreview(effective, catalog, link.launchChoices) })}</small>{/if}
		<Accordion variant="text">
			{#snippet head()}{t("기본 모델 선택 기준")}{/snippet}
			<p class="hint">{t("이 연결을 골라 시작하는 새 대화에만 적용됩니다. 자동으로 두면 같은 연결의 서버 기본 모델, 그다음 이 연결의 사용 가능한 모델을 씁니다.")}</p>
		</Accordion>
	</FormField>
{:else if link?.loaded && !link.endpointDefaults && eligible.length}
	<small class="hint">{t("연결별 기본 모델을 설정하려면 서버를 업데이트하세요.")}</small>
{/if}
