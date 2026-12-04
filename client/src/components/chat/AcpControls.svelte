<script lang="ts">
	import Select from "../ui/Select.svelte";
	import { errorText } from "../../lib/api";
	import { t } from "../../lib/i18n";
	import { app } from "../../lib/store.svelte";
	import type { AcpState } from "../../lib/types";

	let { id, acp }: { id: string; acp: AcpState } = $props();
	let busy = $state(false);
	const options = $derived(acp.modes.map((mode) => ({ value: mode.id, label: mode.name, hint: mode.description })));

	async function change(modeId: string) {
		const api = app.api;
		const sessionId = id;
		if (!api || busy || modeId === acp.currentMode) return;
		busy = true;
		try {
			await api.setAcpMode(sessionId, modeId);
			// The ACP state event is authoritative: an agent may normalize the selected mode.
		} catch (e) {
			if (app.api === api) app.toast(errorText(e), "error", sessionId);
		} finally {
			busy = false;
		}
	}
</script>

<div class="mode">
	<Select {options} value={acp.currentMode ?? ""} label={t("CLI 모드")} placeholder={t("CLI 모드")} size="sm" disabled={busy || app.net !== "online"} onchange={change} />
</div>

<style>
	.mode {
		flex: 0 1 112px;
		min-width: 0;
	}
</style>
