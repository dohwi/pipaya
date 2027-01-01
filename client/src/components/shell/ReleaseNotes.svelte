<script lang="ts">
	import { untrack } from "svelte";
	import { modalCount, onModalStackChange } from "../../lib/dialog";
	import { attended } from "../../lib/notifications";
	import { FOREGROUND_CHANGE } from "../../lib/store/wake";
	import { getLang, t } from "../../lib/i18n";
	import { read, write } from "../../lib/persist";
	import { IS_CANARY, RELEASE_TAG } from "../../lib/release-channel";
	import { readReleaseNotes, releaseNotesAction } from "../../lib/release-notes";
	import { app } from "../../lib/store.svelte";
	import { openExternal } from "../../lib/tauri";
	import { REPO } from "../../lib/update-check";
	import { updater } from "../../lib/updater.svelte";
	import Button from "../ui/Button.svelte";
	import DialogBody from "../ui/DialogBody.svelte";
	import DialogFooter from "../ui/DialogFooter.svelte";
	import Modal from "../ui/Modal.svelte";

	const notes = readReleaseNotes(import.meta.env.VITE_PIPAYA_NOTES);
	const key = `pipaya.update.seen.${RELEASE_TAG}`;
	// Snapshot before app.init() can add the bundled server on a fresh installation.
	const configured = untrack(() => app.servers.length > 0);
	let ready = $state(false);
	let done = $state(false);
	let { open = $bindable(false) }: { open?: boolean } = $props();

	$effect(() => {
		if (done || !notes || !updater.supported) return;
		const refresh = () => { ready = attended() && !modalCount(); };
		refresh();
		const stop = onModalStackChange(refresh);
		window.addEventListener(FOREGROUND_CHANGE, refresh);
		window.addEventListener("focus", refresh);
		window.addEventListener("blur", refresh);
		document.addEventListener("visibilitychange", refresh);
		return () => {
			stop();
			window.removeEventListener(FOREGROUND_CHANGE, refresh);
			window.removeEventListener("focus", refresh);
			window.removeEventListener("blur", refresh);
			document.removeEventListener("visibilitychange", refresh);
		};
	});

	$effect(() => {
		if (done || !notes || !updater.supported || !updater.current) return;
		const action = releaseNotesAction(updater.current, read(key, null), configured, IS_CANARY);
		if (action === "show") {
			if (!ready || updater.visible) return;
			open = true;
		}
		if (action !== "skip") write(key, updater.current);
		done = true;
	});

	function close() { open = false; }
</script>

{#if notes && open}
	<Modal title={t("달라진 점")} sub="v{updater.current}" subMono sheet={false} onclose={close}>
		<DialogBody>
			{#if notes.highlights?.length || notes.subjects?.length}
				<ul>
					{#each notes.highlights ?? [] as item}
						<li>{getLang() === "ko" ? item.ko : item.en}</li>
					{/each}
					{#each notes.subjects ?? [] as subject}
						<li lang="en">{subject}</li>
					{/each}
				</ul>
			{:else}
				{notes.base === notes.sha ? t("이전 빌드와 코드가 같습니다.") : t("이번 업데이트의 세부 내용은 전체 변경 내역에서 확인할 수 있습니다.")}
			{/if}
		</DialogBody>
		<DialogFooter>
			{#snippet start()}
				{#if notes.base !== notes.sha}
					<Button variant="ghost" onclick={() => openExternal(`https://github.com/${REPO}/compare/${notes.base}...${notes.sha}`)}>{t("전체 변경 내역")}</Button>
				{/if}
			{/snippet}
			<Button variant="primary" focus onclick={close}>{t("확인")}</Button>
		</DialogFooter>
	</Modal>
{/if}

<style>
	ul { display: grid; gap: 12px; margin: 0; padding-left: 16px; font-size: var(--fs-md); line-height: 24px; word-break: keep-all; overflow-wrap: anywhere; }
	li::marker { color: var(--text-dim); }
</style>
