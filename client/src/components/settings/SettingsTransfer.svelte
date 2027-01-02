<script lang="ts">
	import { parseSettingsBackup, readSettingsBackup, type BackupImport } from "./backup-format";
	import { app } from "../../lib/store.svelte";
	import { ApiError, errorText, type StableSeedImportResult, type StableSeedPreview } from "../../lib/api";
	import {
		hasTransferBackup,
		parseClientTransfer,
		withoutTransferTokens,
		transferBackupAt,
		type ClientTransferBundle,
	} from "../../lib/client-transfer";
	import { readStableClientState, restartBundledServer } from "../../lib/local-server";
	import { IS_CANARY } from "../../lib/release-channel";
	import { isTauri } from "../../lib/tauri";
	import { t } from "../../lib/i18n";
	import Badge from "../ui/Badge.svelte";
	import Button from "../ui/Button.svelte";
	import DialogBody from "../ui/DialogBody.svelte";
	import Modal from "../ui/Modal.svelte";
	import Notice from "../ui/Notice.svelte";
	import Segmented from "../ui/Segmented.svelte";
	import SettingRow from "../ui/SettingRow.svelte";
	import Switch from "../ui/Switch.svelte";

	let { imported, onimport }: { imported: BackupImport | null; onimport: (result: BackupImport | null) => void } = $props();

	type ImportMode = "merge" | "overwrite";

	let previewError = $state("");
	let serverPreview = $state<StableSeedPreview | null>(null);
	let stableClientBundle = $state<ClientTransferBundle | null>(null);
	let loadingStable = $state(false);

	// Canary "Import from stable" modal state
	let stableModalOpen = $state(false);
	let stableMode = $state<ImportMode>("merge");
	let incSettings = $state(true);
	let incCredentials = $state(true);
	let incExtensions = $state(true);
	let incLogins = $state(true);
	let incClient = $state(true);
	let stableBusy = $state(false);
	let restartingServer = $state(false);
	let stableError = $state("");
	let stableResult = $state<{
		server?: StableSeedImportResult;
		client?: { serversAdded: number; serversTotal: number };
	} | null>(null);

	// Cross-device export/import state
	let exportWithTokens = $state(false);
	let pasteModalOpen = $state(false);
	let pasteText = $state("");
	let pasteError = $state("");
	let pendingBundle = $state<ClientTransferBundle | null>(null);
	let pendingMode = $state<ImportMode>("merge");
	let backupPresent = $state(hasTransferBackup());
	let backupTime = $state<number | null>(transferBackupAt());
	let fileInput: HTMLInputElement | undefined = $state();

	const isCanaryServer = $derived(Boolean(app.serverVersions?.version?.includes("-canary")));
	const hasServerSource = $derived(serverPreview?.available === true);
	const hasClientSource = $derived(stableClientBundle !== null);
	const showCanaryBlock = $derived(IS_CANARY || isCanaryServer || hasServerSource || hasClientSource);

	const modeOptions = $derived<{ id: ImportMode; label: string }[]>([
		{ id: "merge", label: t("빠진 것만 채우기") },
		{ id: "overwrite", label: t("똑같이 덮어쓰기") },
	]);

	function sourceHint(reason: StableSeedPreview["reason"]) {
		switch (reason) {
			case "unset": return t("PIPAYA_SEED_FROM이 비어 있습니다. 서버 관리자가 카나리 시작 환경에 메인 데이터 폴더를 지정하고 서버를 다시 시작해야 합니다.");
			case "missing_folder": return t("PIPAYA_SEED_FROM에 지정한 폴더를 찾을 수 없습니다. 서버 관리자에게 경로 확인을 요청하세요.");
			case "missing_db": return t("PIPAYA_SEED_FROM에 지정한 폴더에 pipaya.db가 없습니다. 메인 서버를 한 번 실행하거나 데이터 폴더를 확인하세요.");
			case "same_dir": return t("PIPAYA_SEED_FROM이 카나리 자체를 가리킵니다. 서버 관리자가 다른 메인 데이터 폴더를 지정해야 합니다.");
			default: return t("메인 앱을 한 번 실행했거나 아래 설정 내보내기·가져오기를 이용하세요.");
		}
	}

	function refreshBackupState() {
		backupPresent = hasTransferBackup();
		backupTime = transferBackupAt();
	}

	let previewSeq = 0;
	async function loadStableSources() {
		const seq = ++previewSeq;
		let failure = "";
		loadingStable = true;
		previewError = "";
		try {
			const [srv, rawClient] = await Promise.all([
				app.api && (IS_CANARY || isCanaryServer) ? app.api.stableImportPreview().catch((e) => { failure = errorText(e); return null; }) : Promise.resolve(null),
				IS_CANARY ? readStableClientState() : Promise.resolve(null),
			]);
			if (seq !== previewSeq) return;
			previewError = failure;
			serverPreview = srv;
			if (rawClient) {
				try {
					stableClientBundle = withoutTransferTokens(parseClientTransfer(rawClient));
				} catch {
					stableClientBundle = null;
				}
			} else {
				stableClientBundle = null;
			}
		} finally {
			if (seq === previewSeq) loadingStable = false;
		}
	}

	$effect(() => {
		const canary = isCanaryServer;
		serverPreview = null;
		previewError = "";
		if (IS_CANARY || canary) void loadStableSources();
		return () => { previewSeq++; };
	});

	function openStableModal() {
		stableError = "";
		stableResult = null;
		stableMode = "merge";
		incSettings = hasServerSource;
		incCredentials = hasServerSource;
		incExtensions = hasServerSource;
		incLogins = hasServerSource;
		incClient = hasClientSource;
		stableModalOpen = true;
		void loadStableSources();
	}

	const canRunStableImport = $derived(
		!stableBusy &&
			((hasServerSource && (incSettings || incCredentials || incExtensions || incLogins)) ||
				(hasClientSource && incClient)),
	);

	async function runStableImport() {
		if (!canRunStableImport) return;
		stableBusy = true;
		stableError = "";
		const outcome: {
			server?: StableSeedImportResult;
			client?: { serversAdded: number; serversTotal: number };
		} = {};
		try {
			if (hasServerSource && app.api && (incSettings || incCredentials || incExtensions || incLogins)) {
				outcome.server = await app.api.importFromStable({
					mode: stableMode,
					include: {
						settings: incSettings,
						credentials: incCredentials,
						extensions: incExtensions,
						sharedLogins: incLogins,
					},
				});
			}
			if (hasClientSource && incClient && stableClientBundle) {
				outcome.client = app.applyClientTransfer(stableClientBundle, stableMode);
				refreshBackupState();
			}
			stableResult = outcome;
			if (outcome.server?.icons?.errors) app.toast(t("일부 아이콘을 가져오지 못했습니다."), "warn");
			else app.toast(t("메인 설정을 가져왔습니다."), "ok");
			void loadStableSources();
		} catch (e) {
			if (e instanceof ApiError && e.status === 404 && e.code === "not_found" && !outcome.server) {
				await loadStableSources();
			}
			stableError = errorText(e, t("설정을 가져오지 못했습니다."));
		} finally {
			stableBusy = false;
		}
	}

	const canRestartBundled = $derived(isTauri() && Boolean(app.server?.local));

	async function restartLocalServer() {
		if (restartingServer) return;
		restartingServer = true;
		stableError = "";
		try {
			await restartBundledServer();
			app.toast(t("내장 서버를 다시 시작했습니다."), "ok");
			window.location.reload();
		} catch (e) {
			stableError = errorText(e, t("내장 서버를 다시 시작하지 못했습니다."));
		} finally {
			restartingServer = false;
		}
	}

	function downloadBundle() {
		const bundle = app.exportClientTransfer(exportWithTokens);
		const json = JSON.stringify(bundle, null, 2);
		const blob = new Blob([json], { type: "application/json" });
		const url = URL.createObjectURL(blob);
		const a = document.createElement("a");
		const stamp = new Date().toISOString().slice(0, 10);
		a.href = url;
		a.download = `pipaya-device-settings-${stamp}.json`;
		a.click();
		URL.revokeObjectURL(url);
		app.toast(t("설정 파일을 저장했습니다."), "ok");
	}

	async function copyBundle() {
		const bundle = app.exportClientTransfer(exportWithTokens);
		const json = JSON.stringify(bundle);
		try {
			await navigator.clipboard.writeText(json);
			app.toast(t("설정을 클립보드에 복사했습니다."), "ok");
		} catch {
			app.toast(t("클립보드에 복사하지 못했습니다."), "error");
		}
	}

	$effect(() => {
		pendingBundle = imported?.kind === "transfer" ? imported.bundle : null;
		pendingMode = "merge";
	});

	let readingFile = $state(false);
	async function onPickFile(e: Event) {
		const input = e.currentTarget as HTMLInputElement;
		const file = input.files?.[0];
		input.value = "";
		if (!file || readingFile) return;
		readingFile = true;
		try {
			onimport(await readSettingsBackup(file));
		} catch (err) {
			app.toast(errorText(err, t("설정 파일을 읽을 수 없습니다.")), "error");
		} finally {
			readingFile = false;
		}
	}

	function openPasteModal() {
		pasteText = "";
		pasteError = "";
		pasteModalOpen = true;
	}

	function confirmPaste() {
		pasteError = "";
		try {
			onimport(parseSettingsBackup(pasteText.trim(), t("클립보드")));
			pasteModalOpen = false;
		} catch (err) {
			pasteError = errorText(err, t("설정을 읽을 수 없습니다."));
		}
	}

	function confirmApplyBundle() {
		if (!pendingBundle) return;
		const res = app.applyClientTransfer(pendingBundle, pendingMode);
		refreshBackupState();
		onimport(null);
		app.toast(
			res.serversTotal > 0
				? t("설정을 적용했습니다 (서버 {count}개).", { count: res.serversTotal })
				: t("화면·단축키 설정을 적용했습니다."),
			"ok",
		);
	}

	function restoreBackup() {
		if (!app.restoreClientTransferBackup()) return;
		app.toast(t("가져오기 직전 설정으로 되돌렸습니다."), "ok");
	}

	function formatTime(isoOrMs: string | number | null | undefined): string {
		if (!isoOrMs) return "";
		const d = new Date(isoOrMs);
		if (Number.isNaN(d.getTime())) return "";
		return d.toLocaleString();
	}
</script>

{#if showCanaryBlock}
	<div class="section-label head">
		<span>{t("메인에서 가져오기")}</span>
		{#if IS_CANARY}<Badge>Canary</Badge>{/if}
	</div>
	<div class="card">
		<div class="item">
			<div class="meta">
				{#if hasServerSource || hasClientSource}
					<span class="title">{t("이 기기의 메인 설정을 카나리에 바로 적용합니다")}</span>
					<span class="sub">
						{#if hasServerSource && serverPreview?.counts}
							{t("서버 설정 {s}개 · API 키 {k}개 · 확장 {e}개", {
								s: serverPreview.counts.settings,
								k: serverPreview.counts.credentials,
								e: serverPreview.counts.extensions,
							})}
						{/if}
						{#if hasServerSource && hasClientSource} · {/if}
						{#if hasClientSource && stableClientBundle}
							{t("서버 연결 {n}개", { n: stableClientBundle.servers.length })}
						{/if}
					</span>
					{#if serverPreview?.lastImportedAt}
						<span class="sub">{t("마지막 가져오기: {time}", { time: formatTime(serverPreview.lastImportedAt) })}</span>
					{/if}
				{:else if loadingStable}
					<span class="title">{t("확인하는 중…")}</span>
				{:else}
					<span class="title">{t("메인 서버 설정을 가져올 수 없습니다")}</span>
				{/if}
				{#if !loadingStable && !hasServerSource}
					<span class="sub">{previewError || (serverPreview && (isCanaryServer || !serverPreview.reason) ? sourceHint(serverPreview.reason) : t("메인 서버 설정을 확인하려면 카나리 서버에 연결하세요."))}</span>
				{:else if hasServerSource}
					<span class="sub">{t("서버 설정은 소유자가 여기서 직접 가져와야 합니다. 채팅 승인으로 에이전트에 위임할 수 없습니다.")}</span>
				{/if}
			</div>
			<div class="actions">
				<Button size="sm" variant="primary" disabled={loadingStable || (!hasServerSource && !hasClientSource)} onclick={openStableModal}>
					{loadingStable ? t("확인하는 중…") : t("메인에서 가져오기")}
				</Button>
			</div>
		</div>
	</div>
{/if}

<div class="transfer" class:spaced={showCanaryBlock}>
	<!-- The tab names this section visually; keep its search jump target. -->
	<span class="section-label sr-only">{t("기기 설정 이전")}</span>
	<p class="hint note">{t("전체 기기 설정을 파일이나 클립보드로 옮깁니다. 항목별 백업과는 다른 형식이며, 대화 기록은 포함하지 않습니다.")}</p>

	<div class="section-label">{t("내보내기")}</div>
	<SettingRow
		label={t("내보낼 때 서버 토큰 포함")}
		hint={t("켜면 카나리나 다른 기기에서 다시 페어링하지 않아도 바로 연결됩니다. 파일·클립보드에 토큰이 담기므로 남에게 공유하지 마세요.")}
	>
		<Switch checked={exportWithTokens} label={t("내보낼 때 서버 토큰 포함")} onchange={(on) => (exportWithTokens = on)} />
	</SettingRow>

	<div class="btn-row">
		<Button size="sm" onclick={downloadBundle}>{t("파일로 저장")}</Button>
		<Button size="sm" onclick={copyBundle}>{t("클립보드에 복사")}</Button>
	</div>
	<div class="section-label">{t("가져오기")}</div>
	<div class="btn-row">
		<Button size="sm" busy={readingFile} onclick={() => fileInput?.click()}>{t("파일에서 불러오기")}</Button>
		<Button size="sm" onclick={openPasteModal}>{t("붙여넣어 불러오기")}</Button>
	</div>
	{#if backupPresent}
		<Button size="sm" variant="ghost" onclick={restoreBackup} title={backupTime ? formatTime(backupTime) : undefined}>
			{t("직전 설정으로 되돌리기")}
		</Button>
	{/if}
</div>

<!-- hidden, not .sr-only: a 1px box left a second, invisible tab stop after the button that opens it -->
<input hidden type="file" accept=".json,application/json" bind:this={fileInput} onchange={onPickFile} />

{#if stableModalOpen}
	<Modal
		safeArea
		title={t("메인 설정 가져오기")}
		sub={serverPreview?.source ?? t("같은 기기의 메인 앱")}
		subMono={Boolean(serverPreview?.source)}
		onclose={() => (stableModalOpen = false)}
	>
		<DialogBody gap>
			<p class="hint mnote">{t("대화 기록과 세션, 이 설치의 기기 토큰은 건드리지 않습니다.")}</p>

			<SettingRow
				label={t("가져오기 방식")}
				hint={stableMode === "merge" ? t("카나리에 없는 항목만 채우고 이미 바꾼 설정은 유지합니다.") : t("선택한 항목을 메인과 똑같이 덮어씁니다.")}
			>
				<Segmented size="sm" full={false} label={t("가져오기 방식")} value={stableMode} onchange={(v) => (stableMode = v)} options={modeOptions} />
			</SettingRow>

			<div class="checks">
				{#if hasServerSource && serverPreview?.counts}
					<SettingRow label={t("서버 설정 (모델·MCP·스킬·도구)")} hint={serverPreview.counts.icons
						? t("{n}개 항목 · 아이콘 {i}개", { n: serverPreview.counts.settings + serverPreview.counts.customProviders, i: serverPreview.counts.icons })
						: t("{n}개 항목", { n: serverPreview.counts.settings + serverPreview.counts.customProviders })}>
						<Switch checked={incSettings} label={t("서버 설정")} onchange={(on) => (incSettings = on)} />
					</SettingRow>
					<SettingRow label={t("API 키")} hint={t("{n}개", { n: serverPreview.counts.credentials })}>
						<Switch checked={incCredentials} label={t("API 키")} onchange={(on) => (incCredentials = on)} />
					</SettingRow>
					<SettingRow label={t("서버 확장")} hint={t("{n}개 (확장별 로컬 데이터 제외)", { n: serverPreview.counts.extensions })}>
						<Switch checked={incExtensions} label={t("서버 확장")} onchange={(on) => (incExtensions = on)} />
					</SettingRow>
					<SettingRow label={t("에이전트 CLI 계정 공유")} hint={t("{n}개 (로그인 폴더를 함께 사용)", { n: serverPreview.counts.sharedLogins })}>
						<Switch checked={incLogins} label={t("에이전트 CLI 계정 공유")} onchange={(on) => (incLogins = on)} />
					</SettingRow>
				{/if}
				{#if hasClientSource && stableClientBundle}
					<SettingRow
						label={t("서버 연결 목록 · 화면 · 단축키")}
						hint={t("원격 서버 {n}개(토큰 제외) · 단축키 {k}개", {
							n: stableClientBundle.servers.length,
							k: Object.keys(stableClientBundle.keybindings).length,
						})}
					>
						<Switch checked={incClient} label={t("서버 연결 목록 및 화면 설정")} onchange={(on) => (incClient = on)} />
					</SettingRow>
				{/if}
			</div>

			{#if serverPreview?.skippedOAuth?.length}
				<Notice tone="warn" size="sm">
					{t("모델 프로바이더 OAuth 로그인({list})은 토큰 충돌 방지를 위해 가져오지 않습니다. 카나리에서 한 번 다시 로그인해 주세요.", {
						list: serverPreview.skippedOAuth.join(", "),
					})}
				</Notice>
			{/if}

			{#if !loadingStable && !hasServerSource && (previewError || (isCanaryServer && serverPreview?.reason))}
				<Notice tone={hasClientSource ? "warn" : "danger"} size="sm">{previewError || sourceHint(serverPreview?.reason)}</Notice>
			{/if}
			{#if stableError}
				<Notice tone="danger" size="sm">{stableError}</Notice>
			{/if}

			{#if stableResult}
				<Notice tone={stableResult.server?.icons?.errors ? "warn" : "ok"} size="sm">
					{#if stableResult.server}
						{t("서버 설정 {s}개 · API 키 {k}개 · 확장 {e}개를 가져왔습니다.", {
							s: stableResult.server.settings,
							k: stableResult.server.credentials,
							e: stableResult.server.extensions.length,
						})}
						{#if stableResult.server.icons}
							{" "}{t("아이콘: 복사 {copied}개 · 건너뜀 {skipped}개 · 오류 {errors}개", stableResult.server.icons)}
						{/if}
						{#if stableResult.server.backupPath}
							{" "}{t("덮어쓰기 전 백업: {path}", { path: stableResult.server.backupPath })}
						{/if}
						{#if stableResult.server.restartRecommended}
							{" "}{t("일부 서버 설정과 확장은 서버를 다시 시작하면 완전히 반영됩니다.")}
						{/if}
					{/if}
					{#if stableResult.client}
						{#if stableResult.server}{" "}{/if}
						{t("클라이언트 설정(서버 {n}개)을 적용했습니다.", { n: stableResult.client.serversTotal })}
					{/if}
				</Notice>
			{/if}

			<div class="mfoot">
				<Button size="sm" onclick={() => (stableModalOpen = false)}>{t("닫기")}</Button>
				{#if stableResult?.server?.restartRecommended && canRestartBundled}
					<Button size="sm" variant="primary" disabled={restartingServer} onclick={restartLocalServer}>
						{restartingServer ? t("다시 시작하는 중…") : t("내장 서버 다시 시작")}
					</Button>
				{:else}
					<Button size="sm" variant="primary" disabled={!canRunStableImport} onclick={runStableImport}>
						{stableBusy ? t("가져오는 중…") : t("가져오기")}
					</Button>
				{/if}
			</div>
		</DialogBody>
	</Modal>
{/if}

{#if pasteModalOpen}
	<Modal safeArea title={t("설정 붙여넣어 불러오기")} onclose={() => (pasteModalOpen = false)}>
		<DialogBody gap>
			<p class="hint mnote">{t("다른 기기나 메인 앱에서 복사한 설정 JSON을 아래에 붙여 넣으세요.")}</p>
			<textarea class="paste-box" aria-label={t("설정 붙여넣어 불러오기")} rows="6" bind:value={pasteText} placeholder={'{"schemaVersion":1,...}'}></textarea>
			{#if pasteError}<Notice tone="danger" size="sm">{pasteError}</Notice>{/if}
			<div class="mfoot">
				<Button size="sm" onclick={() => (pasteModalOpen = false)}>{t("취소")}</Button>
				<Button size="sm" variant="primary" disabled={!pasteText.trim()} onclick={confirmPaste}>{t("다음")}</Button>
			</div>
		</DialogBody>
	</Modal>
{/if}

{#if pendingBundle}
	<Modal safeArea title={t("기기 설정 이전 확인")} onclose={() => onimport(null)}>
		<DialogBody gap>
			<div class="summary">
				<div class="srow">
					<span>{t("서버 연결")}</span>
					<strong>{t("{n}개", { n: pendingBundle.servers.length })}</strong>
				</div>
				<div class="srow">
					<span>{t("서버 토큰")}</span>
					<strong>{pendingBundle.includesTokens ? t("포함됨") : t("포함 안 됨")}</strong>
				</div>
				<div class="srow">
					<span>{t("변경된 단축키")}</span>
					<strong>{t("{n}개", { n: Object.keys(pendingBundle.keybindings).length })}</strong>
				</div>
			</div>

			<SettingRow
				label={t("가져오기 방식")}
				hint={pendingMode === "merge" ? t("기존 서버 연결은 유지하고 새 서버만 추가합니다.") : t("원격 서버 연결 목록을 파일 내용으로 교체합니다(내장 서버 유지).")}
			>
				<Segmented size="sm" full={false} label={t("가져오기 방식")} value={pendingMode} onchange={(v) => (pendingMode = v)} options={modeOptions} />
			</SettingRow>

			<p class="hint mnote">{t("가져온 설정은 이 기기에만 적용되며 연결한 서버의 설정이나 대화는 바뀌지 않습니다.")}</p>
			<p class="hint mnote">{t("현재 설정은 토큰 없이 백업됩니다. 복원한 뒤 일부 서버는 다시 연결해야 할 수 있습니다.")}</p>

			<div class="mfoot">
				<Button size="sm" onclick={() => onimport(null)}>{t("취소")}</Button>
				<Button size="sm" variant="primary" onclick={confirmApplyBundle}>{t("적용")}</Button>
			</div>
		</DialogBody>
	</Modal>
{/if}

<style>
	.spaced {
		margin-top: 8px;
	}
	/* borderless page-tinted surface inside .set-group (no box-in-box, matching UpdateSettings) */
	.card {
		background: var(--item-bg, var(--bg));
		border-radius: var(--radius-sm);
		overflow: hidden;
	}
	.item {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px 12px;
		padding: 12px;
	}
	.meta {
		display: flex;
		flex-direction: column;
		gap: 4px;
		flex: 1 1 180px;
		min-width: 0;
	}
	.title {
		font-size: var(--fs-sm);
		line-height: 20px;
		color: var(--text);
	}
	.sub {
		font-size: var(--fs-xs);
		line-height: 16px;
		color: var(--text-dim);
		word-break: break-word;
	}
	.actions {
		display: flex;
		justify-content: flex-end;
		margin-left: auto;
	}
	.actions :global(.btn) {
		flex: none;
		white-space: nowrap;
	}
	@media (max-width: 640px) {
		.actions {
			width: 100%;
			margin-left: 0;
		}
		.actions :global(.btn) {
			width: 100%;
		}
	}
	.note {
		margin: 0;
		line-height: 20px;
	}
	.mnote {
		margin: 0;
		line-height: 20px;
	}
	.transfer {
		display: flex;
		flex-direction: column;
		gap: 12px;
	}
	.btn-row > :global(.btn) { flex: 1 1 128px; }
	@media (pointer: coarse) {
		.btn-row > :global(.btn.sm) { min-height: 44px; }
	}
	.btn-row {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
	}
	.checks {
		display: flex;
		flex-direction: column;
		gap: 12px;
	}
	.mfoot {
		display: flex;
		justify-content: flex-end;
		gap: 8px;
		padding-top: 8px;
	}
	.paste-box {
		width: 100%;
		padding: 12px;
		border: 1px solid var(--border);
		border-radius: var(--radius-sm);
		background: var(--bg);
		color: var(--text);
		font-family: var(--mono);
		font-size: var(--fs-xs);
		line-height: 20px;
		resize: vertical;
	}
	.summary {
		display: flex;
		flex-direction: column;
		gap: 8px;
		padding: 12px;
		background: var(--bg-side);
		border: 1px solid var(--border);
		border-radius: var(--radius-sm);
	}
	.srow {
		display: flex;
		justify-content: space-between;
		align-items: center;
		font-size: var(--fs-sm);
		line-height: 20px;
		color: var(--text-dim);
	}
	.srow strong {
		color: var(--text);
		font-weight: 500;
	}
	.sr-only {
		position: absolute;
		width: 1px;
		height: 1px;
		overflow: hidden;
		clip: rect(0 0 0 0);
		white-space: nowrap;
	}
</style>
