<script lang="ts">
	import Button from "../ui/Button.svelte";
	import { t } from "../../lib/i18n";
	import { updater } from "../../lib/updater.svelte";
	import { notificationPlatform } from "../../lib/notifications";
	import Icon from "../ui/Icon.svelte";
	import StatusCard from "../chat/StatusCard.svelte";
	import Switch from "../ui/Switch.svelte";
	import { serverUpdater } from "../../lib/server-update.svelte";

	const android = notificationPlatform() === "android";
	const downloading = $derived(updater.phase === "downloading" || updater.phase === "ready");
	const allowing = $derived(updater.phase === "ready-install");
	const percent = $derived(Math.round(updater.progress * 100));
	// while downloading, a click outside or Esc must not hide the only sign that something is being installed
	const closable = $derived(!downloading);
	const serverBusy = $derived(serverUpdater.phase === "updating" || serverUpdater.phase === "restarting");
	const title = $derived(
		allowing ? t("설치를 허용해 주세요")
		: serverBusy ? serverUpdater.progressLabel
		: updater.phase === "ready" ? t("재시작하는 중…")
		: downloading ? t("업데이트를 내려받는 중…")
		: t("새 버전을 사용할 수 있습니다"),
	);
</script>

{#if updater.visible}
	<StatusCard onclose={() => updater.dismiss()} dismissible={closable} label={t("업데이트")} tone="ok" {title}>
		{#snippet mark()}<Icon name="download" />{/snippet}
		<p class="ver">
			{#if updater.current}<span class="mono">{updater.current}</span><span class="arrow" aria-hidden="true">→</span>{/if}
			<b class="mono">{updater.version}</b>
		</p>
		{#if allowing}
			<p class="note">{t("설정에서 이 앱의 설치를 허용하고 돌아오면 업데이트가 이어집니다.")}</p>
			<div class="actions"><Button onclick={() => updater.dismiss()}>{t("나중에")}</Button></div>
		{:else if downloading}
			<progress class="bar" max="100" value={updater.progress ? percent : undefined} aria-label={t("업데이트 진행률")}></progress>
			{#if updater.phase === "downloading" && updater.progress}<p class="pct">{percent}%</p>{/if}
		{:else}
			{#if updater.serverOffer}
				<div class="with-server">
					<span>{t("서버도 함께 업데이트")}</span>
					<Switch checked={serverUpdater.withApp} label={t("서버도 함께 업데이트")} onchange={(on) => serverUpdater.setWithApp(on)} />
				</div>
				<p class="note">{t("서버를 먼저 업데이트한 뒤 앱을 업데이트합니다. 실행 중인 대화가 있으면 끝난 뒤 서버를 자동으로 업데이트합니다.")}</p>
			{/if}
			{#if updater.serverStep === "failed" && serverUpdater.error}<p class="note warn" role="alert">{serverUpdater.error}</p>{/if}
			<p class="note">{android ? t("앱에서 업데이트를 내려받아 설치합니다. Android에서 확인을 요청하면 안내에 따라 주세요.") : t("업데이트는 서명을 확인한 뒤 설치하고 앱을 다시 시작합니다.")}</p>
			<div class="actions">
				<Button onclick={() => updater.dismiss()}>{t("나중에")}</Button>
				<Button variant="update" onclick={() => updater.install()}>{t("업데이트")}</Button>
			</div>
		{/if}
	</StatusCard>
{/if}

<style>
	.ver {
		margin: 0;
		display: flex;
		align-items: center;
		gap: 8px;
		font-size: var(--fs-md);
		line-height: 20px;
		color: var(--text-dim);
	}
	.ver b {
		color: var(--text);
	}
	.arrow {
		color: var(--text-faint);
	}
	.with-server {
		align-self: stretch;
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
		margin-top: 4px;
		font-size: var(--fs-sm);
		line-height: 20px;
		color: var(--text);
	}
	.warn {
		color: var(--danger);
	}
	.bar {
		width: 100%;
		height: 6px;
		margin-top: 4px;
	}
	.pct {
		margin: 0;
		font-size: var(--fs-sm);
		color: var(--text-faint);
		font-variant-numeric: tabular-nums;
	}
</style>
