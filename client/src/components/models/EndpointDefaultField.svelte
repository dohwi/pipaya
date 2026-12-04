<script lang="ts">
	import { t } from "../../lib/i18n";
	import { errorText } from "../../lib/api";
	import { endpointModels, launchKey, type LaunchRef } from "../../lib/session-launch";
	import { app } from "../../lib/store.svelte";
	import FormField from "../ui/FormField.svelte";
	import Select from "../ui/Select.svelte";

	let { serverId, endpoint }: { serverId: string; endpoint: LaunchRef } = $props();
	const link = $derived(app.links[serverId]);
	const eligible = $derived(endpointModels(endpoint, link?.models ?? []));
	const stored = $derived(link?.endpointDefaults?.find(d => launchKey(d) === launchKey(endpoint))?.model ?? "");
	const options = $derived([
		{ value: "", label: t("자동 선택") },
		...eligible.map(m => ({ value: m.id, label: endpoint.profile === m.id ? t("기본 모델 (CLI가 선택)") : m.name || m.id })),
		...(stored && !eligible.some(m => m.id === stored) ? [{ value: stored, label: t("사용할 수 없는 모델 (자동 선택)"), disabled: true }] : []),
	]);
	let busy = $state(false);
	async function save(value: string) {
		const target = link;
		if (!target || busy) return;
		busy = true;
		try {
			await target.api.setEndpointDefault(endpoint, value || null);
			await target.refreshCatalog();
		} catch (e) {
			app.toast(t("기본 모델을 바꾸지 못했습니다: {error}", { error: errorText(e) }), "error");
		} finally { busy = false; }
	}
</script>

{#if link?.endpointDefaults && (eligible.length || stored)}
	<FormField group label={t("이 연결의 기본 모델")}>
		<Select size="sm" label={t("이 연결의 기본 모델")} value={stored} {options} disabled={busy} onchange={save} />
	</FormField>
{/if}
