<script lang="ts">
	import { sameAgentFamily } from "../../lib/agent-family";
	import { accountModelsFor } from "../../lib/acp-auto";
	import { t } from "../../lib/i18n";
	import { modelDisplayName } from "../../lib/model-name";
	import { app } from "../../lib/store.svelte";
	import ModelPickerModal from "../models/ModelPickerModal.svelte";
	import ConfirmDialog from "../ui/ConfirmDialog.svelte";

	/**
	 * "Continue in another agent". A conversation is bound to the agent that keeps its memory (all API models, or one agent
	 * CLI profile); moving it to another one makes a new session whose first prompt carries a summary of this one.
	 * From the row menu the model picker comes first (only models of other agents); from the composer's model picker the
	 * model is already chosen and only the confirm shows. A chat the account's limit stopped (`proceed`) skips the confirm:
	 * the summary is written in the background while its notice shows the progress.
	 */
	const target = $derived(app.handoffDialog);
	const link = $derived(target ? app.links[target.serverId] : null);
	const source = $derived(target && link ? link.data.sessions.find((s) => s.id === target.sessionId) : undefined);
	const others = $derived(source && link ? link.models.filter((m) => !m.imageGeneration && !sameAgentFamily(source, { provider: m.provider, model: m.id }, link.models)) : []);
	// "any account" only while another account than the chat's own offers the model (the server never hands off to the same one)
	const models = $derived(others.filter((m) => !m.acpAuto || accountModelsFor(others, m).length > 0));
	const pickedName = $derived(target?.model ? modelDisplayName(link?.models ?? [], target.model.provider, target.model.model) : "");
	let busy = $state(false);

	async function go() {
		if (!target || busy) return;
		busy = true;
		try {
			await app.handoff(target);
		} finally {
			busy = false;
		}
	}
	const cancel = () => !busy && app.closeHandoff();
</script>

{#if target && !target.model}
	<ModelPickerModal
		{models}
		providers={link?.providers ?? []}
		value={null}
		favs={app.favModels}
		conn={link?.conn ?? null}
		title={t("다른 에이전트로 이어가기")}
		onpick={(c) => {
			if (!c) return;
			const model = { provider: c.provider, model: c.model, ...(c.thinkingLevel ? { thinkingLevel: c.thinkingLevel } : {}) };
			if (target.proceed) app.proceedHandoff(target, model);
			else app.askHandoff(target.sessionId, model, target.serverId);
		}}
		onclose={() => app.closeHandoff()}
	/>
{:else if target && !target.proceed}
	<ConfirmDialog
		id="handoff"
		layer={5}
		icon="fork"
		tone="neutral"
		title={t("{model}(으)로 이어갈까요?", { model: pickedName })}
		description={t("이 대화를 요약해서 새 세션으로 이어갑니다. 지금 대화는 그대로 남습니다.")}
		{busy}
		oncancel={cancel}
		actions={[
			{ label: busy ? t("요약하는 중…") : t("새 세션으로 이어가기"), variant: "primary", onclick: () => void go() },
			{ label: t("취소"), variant: "ghost", onclick: cancel },
		]}
	/>
{/if}
