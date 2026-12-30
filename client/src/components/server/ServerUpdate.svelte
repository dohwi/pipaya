<script lang="ts">
	import VersionSummary from "../ui/VersionSummary.svelte";
	import Notice from "../ui/Notice.svelte";
	import Button from "../ui/Button.svelte";
	import { t } from "../../lib/i18n";
	import { updater } from "../../lib/updater.svelte";
	import { serverUpdater } from "../../lib/server-update.svelte";
	import { app } from "../../lib/store.svelte";
	import { serverReleaseState, serverVersionLabel } from "../../lib/protocol";
	import { collapseIn, collapseOut } from "../../lib/motion";
	import Badge from "../ui/Badge.svelte";
	import ConfirmButton from "../ui/ConfirmButton.svelte";

	/** Only the server the app is connected to can be asked: it is the one `updater.connection` talks to. */
	const busy = $derived(serverUpdater.busy);
	const checking = $derived(serverUpdater.phase === "checking");
	const updating = $derived(serverUpdater.phase === "updating" || serverUpdater.phase === "restarting");
	const pending = $derived(serverUpdater.pending);
	const status = $derived(serverUpdater.status?.managed ? serverUpdater.status : null);
	const version = $derived(app.serverVersions?.version ?? "");
	/** Without a git status (not self-updating, or the fetch failed) compare the release with the app's: they ship together. */
	const release = $derived(serverReleaseState(version, updater.current));
	const isNew = $derived(Boolean(status?.available));
	const shown = $derived(serverVersionLabel(serverUpdater.status, version));
	const canary = $derived(app.serverVersions?.canary || shown.from.includes("-canary."));
	// A matching base version alone cannot confirm a Canary build is current.
	const upToDate = $derived(!isNew && !busy && !serverUpdater.error && release !== "older"
		&& (canary ? status?.current && status.current === status.latest : status || release === "current"));
	const multi = $derived(isNew && (pending || (serverUpdater.blockedByRuns && !busy)));

	async function check() {
		const conn = updater.connection?.();
		if (conn?.api && conn.serverId) await serverUpdater.check(conn.api, conn.serverId, true);
	}

	const update = () => app.updateServerSoftware(updater.connection?.().api ?? null);
	/** Running conversations block an immediate restart; this stops them and restarts right away after a second press. */
	const forceUpdate = () => app.updateServerSoftware(updater.connection?.().api ?? null, true);
	const cancel = () => app.cancelServerUpdate(updater.connection?.().api ?? null);
</script>

{#if status || version}
	<div class="section-label head">{t("서버 버전")}</div>
	<div class="item" class:multi>
		<div class="meta" role="status">
			{#if shown.from}
				<VersionSummary current={shown.from} target={shown.to} {canary}
					status={shown.to ? t("새 버전") : upToDate ? t("최신 버전") : t("현재 버전")} />
			{/if}
			{#if serverUpdater.progressLabel}
				<Badge tone="warn">{serverUpdater.progressLabel}</Badge>
			{:else if isNew && !shown.to}
				<Badge>{t("새 버전")}</Badge>
			{:else if !isNew && release === "older"}
				<Badge tone="warn">{t("앱보다 오래된 버전입니다")}</Badge>
			{:else if upToDate && !shown.from}
				<Badge>{t("최신 버전입니다")}</Badge>
			{/if}
		</div>
		<div class="actions">
			{#if isNew}
				{#if pending}
					<Button size="sm" onclick={cancel}>{t("대기 취소")}</Button>
					<ConfirmButton size="sm" confirmLabel={t("정말 중지")} onconfirm={forceUpdate}>{t("중지하고 업데이트")}</ConfirmButton>
				{:else}
					{#if serverUpdater.blockedByRuns && !busy}
						<ConfirmButton size="sm" confirmLabel={t("정말 중지")} onconfirm={forceUpdate}>{t("중지하고 업데이트")}</ConfirmButton>
					{/if}
					<Button size="sm" variant="update" busy={updating} disabled={busy} onclick={update}>{t("서버 업데이트")}</Button>
				{/if}
			{:else}
				<Button size="sm" busy={checking} disabled={busy} onclick={check}>
					{checking ? t("확인하는 중…") : t("업데이트 확인")}
				</Button>
			{/if}
		</div>
	</div>
	{#if pending}
		<p class="hint note" in:collapseIn out:collapseOut>{t("실행 중인 대화가 끝나면 자동으로 업데이트하고 서버를 다시 시작합니다.")}</p>
	{:else if release === "older" && !isNew && !busy}
		<p class="hint note" in:collapseIn out:collapseOut>{t("서버에서 업데이트를 실행하세요 (install.sh update)")}</p>
	{/if}
	{#if serverUpdater.error}<div class="err-gap" in:collapseIn out:collapseOut><Notice tone="danger" size="sm" raised>{serverUpdater.error}</Notice></div>{/if}
{/if}

<style>
	.head { display: flex; align-items: center; min-height: var(--control-h-sm); margin-bottom: 12px; }
	.item {
		display: flex;
		container-type: inline-size;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px 12px;
	}
	.meta { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; min-width: 0; max-width: 100%; }
	.meta :global(.badge) { height: auto; min-height: 22px; white-space: normal; overflow-wrap: anywhere; }
	.actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; margin-left: auto; max-width: 100%; }
	.actions :global(.btn) {
		height: auto;
		border-radius: var(--radius-pill);
		min-height: var(--control-h-sm);
		max-width: 100%;
		white-space: normal;
		overflow-wrap: anywhere;
	}
	/* Fit the pair to the form width, including split panes and longer translated labels. */
	.multi .actions {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		width: 100%;
		padding-top: 12px;
		border-top: 1px solid var(--border);
	}
	/* Keep the confirm target fixed when its label changes, even in a narrow split pane. */
	@container (max-width: 299px) {
		.multi .actions { grid-template-columns: 1fr; }
	}
	.note { line-height: 20px; margin: 8px 0 0; }
	.err-gap { padding-top: 8px; }
</style>
