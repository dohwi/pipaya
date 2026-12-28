<script lang="ts">
	import { onDestroy } from "svelte";
	import { type Api, ApiError, errorText } from "../../lib/api";
	import type { ChatState, Outgoing } from "../../lib/chat.svelte";
	import type { RecoveryHead } from "../../lib/types";
	import { t } from "../../lib/i18n";
	import { app } from "../../lib/store.svelte";
	import Button from "../ui/Button.svelte";
	import ConfirmButton from "../ui/ConfirmButton.svelte";
	import DialogBody from "../ui/DialogBody.svelte";
	import DialogFooter from "../ui/DialogFooter.svelte";
	import Modal from "../ui/Modal.svelte";
	import Notice from "../ui/Notice.svelte";

	let { chat, api, head, blocked, onrestore }: {
		chat: ChatState; api: Api; head: RecoveryHead; blocked: boolean;
		onrestore: (draft: Outgoing) => Promise<boolean>;
	} = $props();
	let pending = $state(false);
	let preview = $state.raw<{ id: number; draft: Outgoing } | null>(null);
	let disposed = false;
	onDestroy(() => { disposed = true; });
	const current = (id: number) => !disposed && app.api === api && chat.queueRecovery?.id === id;

	async function open() {
		if (pending) return;
		const id = head.id;
		pending = true;
		try {
			const draft = await api.queueDraft(chat.id, id);
			if (current(id)) preview = { id, draft };
		} catch (e) {
			if (e instanceof ApiError && e.status === 404) void chat.catchUp();
			else app.toast(errorText(e), "error", chat.id);
		} finally { pending = false; }
	}

	async function finish(restore: boolean) {
		if (pending || !preview || !current(preview.id) || (restore && blocked)) return;
		const { id, draft } = preview;
		pending = true;
		try {
			if (restore && !await onrestore(draft)) {
				app.toast(t("기기에 저장하지 못해 서버에 복구본을 남겼습니다."), "warn", chat.id);
				return;
			}
			if (!current(id)) return;
			const result = await api.ackQueueDraft(chat.id, id);
			if (current(id)) chat.queueRecovery = result.head ?? undefined;
		} catch (e) {
			app.toast(errorText(e), "error", chat.id);
		} finally { preview = null; pending = false; }
	}
</script>

<div class="recovery">
	<Notice size="sm" role="status">
		{t("보내지 못한 대기 메시지 {n}개", { n: head.count })}
		{#snippet action()}<Button size="sm" disabled={pending} onclick={open}>{t("확인")}</Button>{/snippet}
	</Notice>
</div>
{#if preview && preview.id === head.id}
	<Modal title={t("보내지 못한 메시지")} onclose={() => (preview = null)} dismissible={!pending} width="m" portal>
		<DialogBody gap>
			<div class="body">{preview.draft.text}</div>
			{#if preview.draft.images.length || preview.draft.files.length}
				<p class="hint">{t("이미지 {images}장 · 파일 {files}개", { images: preview.draft.images.length, files: preview.draft.files.length })}</p>
			{/if}
			{#if blocked && !pending}<Notice size="sm">{t("입력창을 비우고 잠금을 해제한 뒤 복원하세요.")}</Notice>{/if}
		</DialogBody>
		<DialogFooter rule wrap>
			{#snippet start()}<ConfirmButton confirmLabel={t("정말 삭제")} disabled={pending} onconfirm={() => void finish(false)}>{t("삭제")}</ConfirmButton>{/snippet}
			<Button variant="primary" disabled={blocked || pending} onclick={() => void finish(true)}>{t("입력창에 복원")}</Button>
		</DialogFooter>
	</Modal>
{/if}

<style>
	.recovery { margin-bottom: 8px; }
	.body { white-space: pre-wrap; overflow-wrap: anywhere; }
	.hint { margin: 0; }
</style>
