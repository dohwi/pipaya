<script lang="ts">
	import { t } from "../../lib/i18n";
	import { errorText } from "../../lib/api";
	import { endpointModels, launchKey, type LaunchRef } from "../../lib/session-launch";
	import { app } from "../../lib/store.svelte";
	import type { DefaultModelSelection } from "../../lib/types";
	import FormField from "../ui/FormField.svelte";
	import ModelField from "./ModelField.svelte";

	/** One connection's (or CLI account's) default for new chats: the shared model picker, model and reasoning strength together. */
	let { serverId, endpoint }: { serverId: string; endpoint: LaunchRef } = $props();
	const link = $derived(app.links[serverId]);
	// The CLI's own base entry reads as "the CLI picks", as in the account's model list.
	const eligible = $derived(endpointModels(endpoint, link?.models ?? []).map(m => endpoint.profile === m.id ? { ...m, name: t("기본 모델 (CLI가 선택)") } : m));
	const stored = $derived(link?.endpointDefaults?.find(d => launchKey(d) === launchKey(endpoint)));
	const storedInfo = $derived(stored && eligible.find(m => m.id === stored.model));
	const own = $derived(serverId === app.serverId);
	let busy = $state(false);
	async function save(c: DefaultModelSelection | null) {
		const target = link;
		if (!target || busy) return;
		busy = true;
		try {
			await target.api.setEndpointDefault(endpoint, c?.model ?? null, c?.thinkingLevel);
			await target.refreshCatalog();
		} catch (e) {
			app.toast(t("기본 모델을 바꾸지 못했습니다: {error}", { error: errorText(e) }), "error");
		} finally { busy = false; }
	}
</script>

{#if link?.endpointDefaults && (eligible.length || stored)}
	<FormField group label={t("이 연결의 기본 모델")}>
		<ModelField
			conn={link.conn}
			models={eligible}
			providers={link.providers}
			value={stored ? { provider: stored.provider, model: stored.model } : null}
			level={stored?.thinkingLevel ?? null}
			favs={own ? app.favModels : []}
			onfav={own ? (p, id) => app.toggleFavModel(p, id) : undefined}
			onmove={own ? (p, id, dir, keys) => app.moveFavModel(p, id, dir, keys) : undefined}
			allowUnset
			unsetLabel={t("자동 선택")}
			placeholder={t("자동 선택")}
			shownName={storedInfo?.name}
			invalid={Boolean(stored) && !storedInfo}
			disabled={busy}
			label={t("이 연결의 기본 모델")}
			onpick={save}
		/>
	</FormField>
{/if}
