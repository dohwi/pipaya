<script lang="ts">
	import VersionSummary from "../ui/VersionSummary.svelte";
	import { IS_CANARY } from "../../lib/release-channel";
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
	const restart = $derived(updater.phase === "restart-error");
	const hasTarget = $derived(available || downloading || permission || updater.phase === "install-error" || restart);
	const status = $derived(
		restart || updater.phase === "ready" ? t("설치됨")
		: hasTarget ? t("새 버전")
		: updater.upToDate ? t("최신 버전")
		: t("현재 버전"),
	);
</script>

{#if updater.supported}
	<div class="section-label head">{t("앱 업데이트")}</div>
	<div class="summary">
		<div role="status">
			{#if downloading || permission}
				<div class="phase">{permission ? t("설치를 허용해 주세요") : updater.progressLabel}</div>
			{/if}
			<VersionSummary {status} current={updater.current} target={hasTarget ? updater.version : ""} canary={IS_CANARY} />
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
		display: flex;
		flex-wrap: wrap;
		justify-content: space-between;
		align-items: center;
		gap: 8px 12px;
		padding-bottom: 16px;
		border-bottom: 1px solid var(--border);
	}
	.summary > div { min-width: 0; max-width: 100%; }
	.phase { margin-bottom: 8px; font-size: var(--fs-sm); line-height: 20px; }
	.summary :global(.btn) { margin-left: auto; border-radius: var(--radius-pill); }
</style>
