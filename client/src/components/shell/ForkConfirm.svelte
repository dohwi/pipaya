<script lang="ts">
	import { t } from "../../lib/i18n";
	import { app } from "../../lib/store.svelte";
	import ConfirmDialog from "../ui/ConfirmDialog.svelte";
	import SettingRow from "../ui/SettingRow.svelte";
	import Switch from "../ui/Switch.svelte";

	let { fork }: { fork: NonNullable<typeof app.ui.forkConfirm> } = $props();
	let deleteSource = $state(false);
	const cancel = () => { if (app.ui.forkConfirm === fork) app.ui.forkConfirm = null; };
</script>

<ConfirmDialog
	id="fork-chat"
	icon="fork"
	tone={deleteSource ? "danger" : "neutral"}
	title={t("여기서 대화를 분기할까요?")}
	description={deleteSource
		? t("원래 대화 전체가 영구 삭제됩니다. 분기 지점 이후의 메시지는 복구할 수 없습니다.")
		: fork.rewrite ? t("원래 대화는 그대로 두고 새 대화에서 이 메시지를 다시 씁니다.") : t("원래 대화는 그대로 두고 새 대화에서 이어갑니다.")}
	actions={[
		{ label: deleteSource ? t("분기하고 원래 대화 삭제") : t("분기하기"), variant: deleteSource ? "danger" : "primary", focus: false, onclick: () => fork.apply(deleteSource) },
		{ label: t("취소"), variant: "ghost", focus: true, onclick: cancel },
	]}
	oncancel={cancel}
>
	{#if fork.canDelete}
		{@const label = t("원래 대화 삭제")}
		<div class="option">
			<SettingRow {label}>
				<Switch {label} checked={deleteSource} describedby="fork-chat-desc" onchange={(on) => (deleteSource = on)} />
			</SettingRow>
		</div>
	{/if}
</ConfirmDialog>

<style>
	.option { align-self: stretch; text-align: start; margin-top: 12px; }
</style>
