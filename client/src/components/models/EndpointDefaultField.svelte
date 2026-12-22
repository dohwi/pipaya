<script lang="ts">
	import { t } from "../../lib/i18n";
	import { errorText } from "../../lib/api";
	import { endpointModels, launchKey, resolveLaunch, type LaunchRef } from "../../lib/session-launch";
	import { modelDisplayName } from "../../lib/model-name";
	import { app } from "../../lib/store.svelte";
	import type { DefaultModelSelection } from "../../lib/types";
	import FormField from "../ui/FormField.svelte";
	import ServerModelField from "./ServerModelField.svelte";

	/** One connection's (or CLI account's) default for new chats: the same picker as the server's, model, strength and speed together. */
	let { serverId, endpoint }: { serverId: string; endpoint: LaunchRef } = $props();
	const link = $derived(app.links[serverId]);
	// The CLI's own base entry reads as "the CLI picks", as in the account's model list.
	const eligible = $derived(endpointModels(endpoint, link?.models ?? []).map(m => endpoint.profile === m.id ? { ...m, name: t("기본 모델 (CLI가 선택)") } : m));
	const stored = $derived(link?.endpointDefaults?.find(d => launchKey(d) === launchKey(endpoint)));
	const storedInfo = $derived(stored && eligible.find(m => m.id === stored.model));
	const effective = $derived(link && resolveLaunch({ default: "server" }, link.launchChoices, link.models, link.serverDefault, endpoint, link.endpointDefaults));
	let busy = $state(false);
	async function save(c: DefaultModelSelection | null) {
		const target = link;
		if (!target || busy) return;
		busy = true;
		try {
			await target.api.setEndpointDefault(endpoint, c);
			await target.refreshCatalog();
		} catch (e) {
			app.toast(t("기본 모델을 바꾸지 못했습니다: {error}", { error: errorText(e) }), "error");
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
		<small class="hint">{t("이 서버에서 이 연결을 골라 시작하는 새 대화에만 적용됩니다. 기존 대화는 바뀌지 않습니다.")}</small>
		{#if effective && link && !busy}<small class="hint">{t("현재 이 연결에서 시작하는 모델: {model}", { model: modelDisplayName(link.models, effective.provider, effective.model) })}</small>{/if}
	</FormField>
{/if}
