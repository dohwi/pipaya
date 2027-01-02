<script lang="ts">
	import { t } from "../../lib/i18n";
	import ConfirmDialog from "../ui/ConfirmDialog.svelte";
	import Switch from "../ui/Switch.svelte";

	/**
	 * "Delete this extension?" over the marketplace or its page: delete or cancel, with one box for its settings. Settings are kept
	 * unless the box is ticked, because that is the part that cannot be brought back.
	 */
	let { name, busy = false, keepable = true, onkeep, onwipe, oncancel }: {
		name: string;
		busy?: boolean;
		/** false: there are no settings to keep (an unreadable entry without an id), so it is just delete or cancel */
		keepable?: boolean;
		onkeep: () => void;
		onwipe: () => void;
		oncancel: () => void;
	} = $props();

	const wipeId = $props.id();
	let wipe = $state(false);
	const keepText = $derived(t("설정값은 남겨 두고, 같은 확장을 다시 설치하면 이어서 씁니다."));
	const wipeText = $derived(t("확장과 설정값을 함께 삭제합니다. 되돌릴 수 없습니다."));
	const remove = $derived(t("삭제"));
	const removeAll = $derived(t("확장과 설정값 삭제"));
</script>

<ConfirmDialog
	id="rm"
	paired
	{busy}
	title={t("‘{name}’을 삭제할까요?", { name })}
	description={!keepable ? t("이 항목을 삭제합니다. 되돌릴 수 없습니다.")
		: wipe ? wipeText : keepText}
	reserveDescription={keepable ? (wipe ? keepText : wipeText) : undefined}
	{oncancel}
	actions={[
		{ label: t("취소"), variant: "ghost", focus: true, onclick: oncancel },
		{ label: keepable && wipe ? removeAll : remove, reserveLabel: keepable ? (wipe ? remove : removeAll) : undefined,
			variant: "danger", onclick: () => (keepable && !wipe ? onkeep() : onwipe()) },
	]}
>
	{#if keepable}
		<!-- the visible name beside the switch; a click on it flips the switch too, as the checkbox label did -->
		<div class="wipe-row">
			<label for={wipeId}>{t("설정값도 함께 삭제")}</label>
			<Switch id={wipeId} checked={wipe} label={t("설정값도 함께 삭제")} disabled={busy} onchange={(on) => (wipe = on)} />
		</div>
	{/if}
</ConfirmDialog>

<style>
	.wipe-row { display: flex; align-items: center; justify-content: space-between; min-height: 44px; gap: 8px; margin-top: 8px; }
	.wipe-row label { display: flex; align-items: center; cursor: pointer; font-size: var(--fs-md); line-height: 20px; color: var(--text); text-align: start; min-height: 44px; }
</style>
