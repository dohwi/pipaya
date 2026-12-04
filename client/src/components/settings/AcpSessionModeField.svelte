<script lang="ts">
	import { Api, errorText } from "../../lib/api";
	import { t } from "../../lib/i18n";
	import { app } from "../../lib/store.svelte";
	import type { AcpSessionMode } from "../../lib/types";
	import FormField from "../ui/FormField.svelte";
	import Notice from "../ui/Notice.svelte";
	import Segmented from "../ui/Segmented.svelte";

	let { serverId }: { serverId: string } = $props();
	let mode = $state<AcpSessionMode>();
	let busy = $state(false);
	let error = $state("");
	let revision = 0;
	const server = $derived(app.servers.find((s) => s.id === serverId));

	$effect(() => {
		void app.configTick;
		if (!server) return;
		const api = new Api({ baseUrl: server.baseUrl, token: server.token });
		const current = revision;
		const request = new AbortController();
		void api.scoped(request.signal).acpProfiles().then((info) => {
			if (!request.signal.aborted && current === revision) mode = info.sessionMode;
		}).catch(() => { /* The accounts pane reports connection errors. */ });
		return () => request.abort();
	});

	async function save(sessionMode: AcpSessionMode) {
		if (!server || busy || mode === sessionMode) return;
		const api = new Api({ baseUrl: server.baseUrl, token: server.token });
		revision++;
		busy = true;
		error = "";
		try {
			mode = (await api.setAcpSettings(sessionMode)).sessionMode;
		} catch (e) {
			error = errorText(e);
		} finally {
			busy = false;
		}
	}
</script>

{#if mode}
	<FormField label={t("세션 표시 방식")} hint={t("이 서버의 모든 에이전트 CLI에 적용됩니다. 실행 중인 터미널은 종료할 때까지 유지됩니다.")} group>
		<Segmented label={t("세션 표시 방식")} value={mode} onchange={save} options={[
			{ id: "chat", label: t("채팅 (기본)"), disabled: busy },
			{ id: "terminal", label: t("터미널 (TUI)"), disabled: busy },
		]} />
	</FormField>
	{#if error}<Notice tone="danger" size="sm">{error}</Notice>{/if}
{/if}
