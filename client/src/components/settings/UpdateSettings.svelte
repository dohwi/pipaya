<script lang="ts">
	import Notice from "../ui/Notice.svelte";
	import Button from "../ui/Button.svelte";
	import { t } from "../../lib/i18n";
	import { updater } from "../../lib/updater.svelte";
	import Switch from "../ui/Switch.svelte";
	import SettingRow from "../ui/SettingRow.svelte";
	import { collapseIn, collapseOut } from "../../lib/motion";

	const checking = $derived(updater.phase === "checking");
	const downloading = $derived(updater.phase === "downloading" || updater.phase === "ready");
	const available = $derived(updater.phase === "available");
	const permission = $derived(updater.phase === "ready-install");
	const failed = $derived(updater.phase === "error" || updater.phase === "install-error");
	const status = $derived(
		updater.phase === "restart-error" ? t("앱을 다시 열어 주세요")
		: permission ? t("설치를 허용해 주세요")
		: updater.phase === "ready" ? t("재시작하는 중…")
		: downloading ? t("업데이트를 내려받는 중…")
		: available ? t("새 버전")
		: updater.upToDate ? t("최신 버전입니다")
		: t("현재 버전"),
	);
</script>

{#if updater.supported}
	<div class="section-label head">{t("앱 업데이트")}</div>
	<div class="summary">
		<div class="versions" role="status">
			{#if (available || downloading || permission) && updater.version}
				<div class="target">{status} <strong class="mono">v{updater.version}</strong></div>
				{#if updater.current}<div>{t("현재 버전")} <span class="mono">v{updater.current}</span></div>{/if}
			{:else}
				<span>{status}</span>
				{#if updater.current}<strong class="mono">v{updater.current}</strong>{/if}
			{/if}
		</div>
		{#if available || permission}
			<Button size="sm" variant="update" onclick={() => updater.showOffer()}>{permission ? t("설치 안내") : t("업데이트")}</Button>
		{:else if !downloading && updater.phase !== "restart-error"}
			<Button size="sm" busy={checking} disabled={checking} onclick={() => updater.check()}>
				{checking ? t("확인하는 중…") : failed ? t("다시 시도") : t("업데이트 확인")}
			</Button>
		{/if}
	</div>
	{#if updater.error}<div class="err-gap" in:collapseIn out:collapseOut><Notice tone="danger" size="sm" raised>{updater.error}</Notice></div>{/if}
	<SettingRow label={t("시작할 때 새 버전 확인")}>
		<Switch checked={updater.auto} label={t("시작할 때 새 버전 확인")} onchange={(on) => updater.setAuto(on)} />
	</SettingRow>
	<SettingRow label={t("새 버전 알림")} hint={updater.auto ? t("꺼도 새 버전은 자동으로 확인하며, 업데이트 창은 열리지 않습니다.") : t("시작할 때 새 버전 확인을 켜면 알림을 받을 수 있습니다.")} dim={!updater.auto}>
		<Switch checked={updater.notify} disabled={!updater.auto} label={t("새 버전 알림")} onchange={(on) => updater.setNotify(on)} />
	</SettingRow>
{/if}

<style>
	.summary {
		display: grid;
		grid-template-columns: minmax(0, 1fr) auto;
		align-items: center;
		gap: 8px 12px;
		padding-bottom: 16px;
		border-bottom: 1px solid var(--border);
	}
	.versions { display: grid; gap: 4px; font-size: var(--fs-sm); line-height: 20px; color: var(--text-dim); word-break: keep-all; overflow-wrap: anywhere; }
	.versions .mono { display: inline-block; max-width: 100%; }
	.target, strong { color: var(--text); }
	.summary :global(.btn) { border-radius: var(--radius-pill); }
</style>
