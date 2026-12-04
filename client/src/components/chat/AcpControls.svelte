<script lang="ts">
	import Select from "../ui/Select.svelte";
	import { displayedAcpMode, requestAcpMode, type PendingAcpMode } from "../../lib/acp-mode";
	import { errorText, type Api } from "../../lib/api";
	import { t } from "../../lib/i18n";
	import { app } from "../../lib/store.svelte";
	import type { AcpState } from "../../lib/types";

	let { id, acp }: { id: string; acp: AcpState } = $props();
	let busy = $state(false);
	let pending = $state.raw<PendingAcpMode | null>(null);
	let forbidden = $state.raw<Api | null>(null);
	const denied = $derived(forbidden !== null && forbidden === app.api);
	const value = $derived(displayedAcpMode(acp, pending));
	const options = $derived(acp.modes.map((mode) => ({ value: mode.id, label: mode.name, hint: mode.description })));

	async function change(modeId: string) {
		const api = app.api;
		const sessionId = id;
		if (!api || busy || denied || modeId === value) return;
		busy = true;
		pending = { modeId, snapshot: acp };
		try {
			if (await requestAcpMode(() => api.setAcpMode(sessionId, modeId)) === "forbidden") {
				pending = null;
				forbidden = api;
				if (app.api === api) app.toast(t("CLI 모드는 관리자만 바꿀 수 있습니다"), "info", sessionId);
			}
		} catch (e) {
			pending = null;
			if (app.api === api) app.toast(errorText(e), "error", sessionId);
		} finally {
			busy = false;
		}
	}
</script>

<div class="mode" title={denied ? t("CLI 모드는 관리자만 바꿀 수 있습니다") : undefined}>
	<Select {options} {value} label={t("CLI 모드")} placeholder={t("CLI 모드")} size="sm" disabled={busy || denied || app.net !== "online"} onchange={change} />
</div>

<style>
	.mode {
		flex: 0 1 112px;
		min-width: 0;
	}
</style>
