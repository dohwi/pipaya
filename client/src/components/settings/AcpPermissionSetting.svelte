<script lang="ts">
	import FormField from "../ui/FormField.svelte";
	import Select from "../ui/Select.svelte";
	import ConfirmDialog from "../ui/ConfirmDialog.svelte";
	import { acpModeText, displayedAcpMode, requestAcpMode, type PendingAcpMode } from "../../lib/acp-mode";
	import { errorText, type Api } from "../../lib/api";
	import { t } from "../../lib/i18n";
	import { app } from "../../lib/store.svelte";
	import type { AcpState } from "../../lib/types";

	/**
	 * The agent CLI's own permission modes (sent by the CLI when the session opens): how much it asks before it edits or
	 * runs things. A mode that drops every approval asks for confirmation first.
	 */
	let { serverId, id, title, acp }: { serverId: string; id: string; title: string; acp: AcpState } = $props();
	let busy = $state(false);
	let pending = $state.raw<PendingAcpMode | null>(null);
	let forbidden = $state.raw<Api | null>(null);
	let confirming = $state.raw<AcpState["modes"][number] | null>(null);
	const denied = $derived(forbidden !== null && forbidden === app.api);
	const value = $derived(displayedAcpMode(acp, pending));
	const texts = $derived(new Map(acp.modes.map((mode) => [mode.id, acpModeText(mode, t)])));
	const options = $derived(acp.modes.map((mode) => {
		const text = texts.get(mode.id)!;
		return { value: mode.id, label: mode.elevated ? `${text.name} ⚠` : text.name, hint: text.description || undefined };
	}));

	function pick(modeId: string) {
		const mode = acp.modes.find((m) => m.id === modeId);
		if (mode?.elevated) confirming = mode;
		else void change(modeId);
	}

	async function change(modeId: string) {
		const api = app.api;
		const sessionId = id;
		if (!api || busy || denied || app.net !== "online" || serverId !== app.serverId || id !== app.activeId || modeId === value || !acp.modes.some(m => m.id === modeId)) return;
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

<section class="set-group">
	<FormField group label={t("CLI 권한 모드")} hint={denied ? t("CLI 모드는 관리자만 바꿀 수 있습니다") : t("현재 대화({title})에만 적용됩니다.", { title })}>
		<Select {options} {value} label={t("CLI 권한 모드")} placeholder={t("CLI 모드")} size="sm" disabled={busy || denied || app.net !== "online"} onchange={pick} />
	</FormField>
</section>

{#if confirming}
	{@const mode = confirming}
	<ConfirmDialog
		id="acp-mode"
		tone="danger"
		icon="shield"
		title={t("{mode} 모드로 바꿀까요?", { mode: texts.get(mode.id)?.name ?? mode.name })}
		description={t("이 대화에서 CLI가 파일 수정과 명령 실행을 묻지 않고 바로 합니다. 되돌리려면 모드를 다시 바꾸세요.")}
		oncancel={() => (confirming = null)}
		actions={[
			{ label: t("취소"), variant: "primary", onclick: () => (confirming = null) },
			{ label: t("바꾸기"), variant: "ghost", destructive: true, onclick: () => { confirming = null; void change(mode.id); } },
		]}
	/>
{/if}
