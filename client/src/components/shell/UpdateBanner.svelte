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
	const checking = $derived(updater.phase === "checking");
	const restart = $derived(updater.phase === "restart-error");
	const failed = $derived(updater.phase === "install-error");
	const percent = $derived(Math.round(updater.progress * 100));
	// while downloading, a click outside or Esc must not hide the only sign that something is being installed
	const closable = $derived(!downloading && !checking);
	const serverBusy = $derived(downloading && (serverUpdater.phase === "updating" || serverUpdater.phase === "restarting"));
	const title = $derived(
		checking ? t("확인하는 중…")
		: restart ? t("앱을 다시 열어 주세요")
		: failed ? t("업데이트를 완료하지 못했습니다")
		: allowing ? t("설치를 허용해 주세요")
		: serverBusy ? serverUpdater.progressLabel
		: updater.phase === "ready" ? t("재시작하는 중…")
		: downloading ? t("업데이트를 내려받는 중…")
		: t("새 버전을 사용할 수 있습니다"),
	);
</script>

{#if updater.visible}
	<StatusCard onclose={() => updater.dismiss()} dismissible={closable} label={t("업데이트")} tone={failed ? "bad" : "ok"} roundMark {title}>
		{#snippet mark()}<Icon name={failed ? "alert" : restart || updater.phase === "ready" ? "check" : "download"} />{/snippet}
		<div class="ver">
			{#if updater.current}<span class="mono"><span class="sr-only">{t("현재 버전")} </span>v{updater.current}</span><span class="arrow" aria-hidden="true">→</span>{/if}
			<b class="mono"><span class="sr-only">{t("새 버전")} </span>v{updater.version}</b>
		</div>
		{#if restart}
			<p class="note">{updater.error}</p>
			<div class="actions"><Button variant="primary" onclick={() => updater.dismiss()}>{t("확인")}</Button></div>
		{:else if failed}
			<p class="note" role="alert">{updater.error}</p>
			<div class="actions">
				<Button variant="ghost" onclick={() => updater.dismiss()}>{t("나중에")}</Button>
				<Button variant="primary" onclick={() => updater.check()}>{t("다시 확인")}</Button>
			</div>
		{:else if allowing}
			<p class="note">{t("설정에서 이 앱의 설치를 허용하고 돌아오면 업데이트가 이어집니다.")}</p>
			<div class="actions"><Button variant="ghost" onclick={() => updater.dismiss()}>{t("나중에")}</Button></div>
		{:else if downloading || checking}
			<div class="progress">
				<progress max="100" value={updater.phase === "ready" ? 100 : !checking && updater.progress ? percent : undefined} aria-label={t("업데이트 진행률")}></progress>
				{#if updater.phase === "downloading" && updater.progress}<span>{percent}%</span>{/if}
			</div>
		{:else}
			<p class="note">{android ? t("앱에서 업데이트를 내려받아 설치합니다. Android에서 확인을 요청하면 안내에 따라 주세요.") : t("업데이트는 서명을 확인한 뒤 설치하고 앱을 다시 시작합니다.")}</p>
			{#if updater.error}<p class="note warn" role="alert">{updater.error}</p>{/if}
			{#if updater.serverOffer}
				<div class="with-server">
					<div>
						{t("서버도 함께 업데이트")}
						{#if serverUpdater.withApp}<p id="server-update-hint">{t("대화 중이면 서버는 대화가 끝난 뒤 업데이트합니다.")}</p>{/if}
					</div>
					<Switch checked={serverUpdater.withApp} describedby={serverUpdater.withApp ? "server-update-hint" : undefined} label={t("서버도 함께 업데이트")} onchange={(on) => serverUpdater.setWithApp(on)} />
				</div>
			{/if}
			{#if updater.serverStep === "failed" && serverUpdater.error}<p class="note warn" role="alert">{serverUpdater.error}</p>{/if}
			<div class="actions">
				<Button variant="ghost" onclick={() => updater.dismiss()}>{t("나중에")}</Button>
				<Button variant="update" onclick={() => updater.install()}>{android ? t("업데이트") : t("업데이트 후 재시작")}</Button>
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
		font-size: var(--fs-sm);
		line-height: 20px;
		color: var(--text-dim);
	}
	.ver .mono {
		font-size: var(--fs-md);
		overflow-wrap: anywhere;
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
		align-items: flex-start;
		justify-content: space-between;
		text-align: left;
		padding: 12px 0;
		border-top: 1px solid var(--border);
		gap: 12px;
		font-size: var(--fs-sm);
		line-height: 20px;
		color: var(--text);
	}
	.with-server p {
		margin: 4px 0 0;
		color: var(--text-dim);
		word-break: keep-all;
	}
	.actions { flex-wrap: wrap; width: 100%; }
	.actions :global(.btn) {
		border-radius: var(--radius-pill);
		padding-inline: 16px;
	}
	.warn {
		color: var(--danger);
	}
	.progress {
		display: flex;
		align-items: center;
		gap: 12px;
		width: 100%;
		margin-top: 8px;
		font-size: var(--fs-sm);
		line-height: 20px;
		font-variant-numeric: tabular-nums;
	}
	progress { flex: 1; min-width: 0; height: 8px; accent-color: var(--ok); }
</style>
