<script lang="ts">
	import VersionSummary from "../ui/VersionSummary.svelte";
	import Notice from "../ui/Notice.svelte";
	import { IS_CANARY } from "../../lib/release-channel";
	import { app } from "../../lib/store.svelte";
	import { serverVersionLabel } from "../../lib/protocol";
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
	const server = $derived(serverVersionLabel(serverUpdater.status, app.serverVersions?.version));
	const serverBusy = $derived(updater.phase === "downloading" && updater.stage === "server");
	const showProgress = $derived(updater.phase === "downloading" && updater.stage === "download" && updater.progress > 0);
	const title = $derived(
		updater.progressLabel || (
			restart ? t("앱을 다시 열어 주세요")
			: failed ? t("업데이트를 완료하지 못했습니다")
			: allowing ? t("설치를 허용해 주세요")
			: t("새 버전을 사용할 수 있습니다")
		),
	);
</script>

{#snippet serverVersions()}
	{#if server.to || server.from}
		<VersionSummary current={server.from} target={server.to} canary={app.serverVersions?.canary || server.from.includes("-canary.")}
			status={server.to ? t("새 버전") : t("현재 버전")} />
	{/if}
{/snippet}

{#if updater.visible}
	<StatusCard onclose={() => updater.dismiss()} dismissible={closable} label={t("업데이트")} tone={failed ? "bad" : "ok"} roundMark {title}>
		{#snippet mark()}<Icon name={failed ? "alert" : restart || updater.phase === "ready" ? "check" : "download"} />{/snippet}
		<div class="details">
			{#if serverBusy && (server.from || server.to)}
				{@render serverVersions()}
			{:else}
				<VersionSummary current={updater.current} target={updater.version} canary={IS_CANARY}
					status={restart || updater.phase === "ready" ? t("설치됨") : t("새 버전")} />
			{/if}
			{#if updater.serverStep === "failed" && serverUpdater.error}
				<Notice tone="danger" size="sm">{serverUpdater.error}</Notice>
			{:else if updater.serverStep === "pending" && serverUpdater.pending}
				<p class="note">{t("실행 중인 대화가 끝나면 서버를 업데이트합니다")}</p>
			{:else if updater.serverStep === "updated" && downloading}
				<p class="note">{t("서버를 업데이트했습니다")}</p>
			{/if}
			{#if restart}
				<p class="note">{updater.error}</p>
				<div class="actions"><Button variant="primary" onclick={() => updater.dismiss()}>{t("확인")}</Button></div>
			{:else if failed}
				<Notice tone="danger" size="sm">{updater.error}</Notice>
				<div class="actions">
					<Button variant="ghost" onclick={() => updater.dismiss()}>{t("나중에")}</Button>
					<Button variant="primary" onclick={() => updater.check()}>{t("다시 확인")}</Button>
				</div>
			{:else if allowing}
				<p class="note">{t("설정에서 이 앱의 설치를 허용하고 돌아오면 업데이트가 이어집니다.")}</p>
				<div class="actions"><Button variant="ghost" onclick={() => updater.dismiss()}>{t("나중에")}</Button></div>
			{:else if downloading || checking}
				<div class="progress">
					<progress max="100" value={showProgress ? percent : undefined} aria-label={t("업데이트 진행률")}></progress>
					{#if showProgress}<span>{percent}%</span>{/if}
				</div>
			{:else}
				<p class="note">{android ? t("앱에서 업데이트를 내려받아 설치합니다. Android에서 확인을 요청하면 안내에 따라 주세요.") : t("업데이트는 서명을 확인한 뒤 설치하고 앱을 다시 시작합니다.")}</p>
				{#if updater.error}<Notice tone="danger" size="sm">{updater.error}</Notice>{/if}
				{#if updater.serverOffer}
					<div class="with-server">
						<strong>{t("서버도 함께 업데이트")}</strong>
						<Switch checked={serverUpdater.withApp} describedby={serverUpdater.withApp ? "server-update-hint" : undefined} label={t("서버도 함께 업데이트")} onchange={(on) => serverUpdater.setWithApp(on)} />
					</div>
					{@render serverVersions()}
					{#if serverUpdater.withApp}<p id="server-update-hint">{t("대화 중이면 서버는 대화가 끝난 뒤 업데이트합니다.")}</p>{/if}
				{/if}
				<div class="actions">
					<Button variant="ghost" onclick={() => updater.dismiss()}>{t("나중에")}</Button>
					<Button variant="update" onclick={() => updater.install()}>{android ? t("업데이트") : t("업데이트 후 재시작")}</Button>
				</div>
			{/if}
		</div>
	</StatusCard>
{/if}

<style>
	.details { display: flex; flex-direction: column; align-items: center; gap: 8px; width: 100%; }
	/* Share the three comparison columns even when the version strings differ in length. */
	.details:has(.with-server) {
		display: grid;
		grid-template-columns: minmax(0, max-content) minmax(0, max-content) auto;
		text-align: left;
	}
	.details:has(.with-server) > :global(*) { grid-column: 1 / -1; min-width: 0; }
	.details:has(.with-server) > :global(.versions) { grid-template-columns: subgrid; }
	.with-server ~ .actions { margin-top: 12px; }
	.with-server {
		align-self: stretch;
		display: flex;
		align-items: center;
		justify-content: space-between;
		text-align: left;
		padding-top: 12px;
		border-top: 1px solid var(--border);
		gap: 12px;
		font-size: var(--fs-sm);
		line-height: 20px;
		color: var(--text);
	}
	#server-update-hint {
		font-size: var(--fs-sm);
		line-height: 20px;
		margin: 0;
		color: var(--text-dim);
		word-break: keep-all;
	}
	.actions { flex-wrap: wrap; width: 100%; }
	.actions :global(.btn) {
		border-radius: var(--radius-pill);
		padding-inline: 16px;
		max-width: 100%;
		white-space: normal;
		height: auto;
		min-height: var(--control-h);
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
