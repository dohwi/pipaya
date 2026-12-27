<script lang="ts">
	import { t } from "../../lib/i18n";
	import { microphoneHint, watchMicrophone, windowsMicrophone } from "../../lib/microphone";
	import { app } from "../../lib/store.svelte";
	import SettingRow from "../ui/SettingRow.svelte";
	import Button from "../ui/Button.svelte";

	let permission = $state<PermissionState | null>(null);
	let resetting = $state(false);
	const canReset = windowsMicrophone();
	let refresh = $state(0);
	$effect(() => {
		void refresh;
		return watchMicrophone(value => { permission = value; });
	});

	async function reset() {
		if (resetting || !canReset) return;
		resetting = true;
		try {
			const { invoke } = await import("@tauri-apps/api/core");
			await invoke("reset_microphone");
			refresh++;
			app.toast(t("다음에 마이크를 사용할 때 다시 묻습니다."), "info");
		} catch {
			app.toast(t("마이크 권한을 초기화하지 못했습니다. 기기 설정을 확인하세요."), "error");
		} finally {
			resetting = false;
		}
	}
</script>

<SettingRow label={t("마이크 권한")} hint={microphoneHint(permission)}>
	{#if canReset && permission !== "prompt"}
		<Button size="sm" busy={resetting} onclick={reset} title={t("진행 중인 녹음에는 영향을 주지 않습니다.")}>{t("다시 묻기")}</Button>
	{/if}
</SettingRow>
