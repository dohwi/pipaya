<script lang="ts">
	import { errorText } from "../../lib/api";
	import Button from "../ui/Button.svelte";
	import { readSettingsBackup, type BackupImport } from "../settings/backup-format";
	import ImportReview from "./ImportReview.svelte";
	import { collapseIn, collapseOut } from "../../lib/motion";
	import { msg, t } from "../../lib/i18n";
	import Icon from "../ui/Icon.svelte";
	import Notice from "../ui/Notice.svelte";
	import Switch from "../ui/Switch.svelte";
	import { app } from "../../lib/store.svelte";
	import { extensions } from "../../lib/extensions/host.svelte";
	import {
		backupSavedAt,
		hasBackup,
		planSummary,
		type ConfigurationDocument,
		type ConfigurationPlan,
	} from "../../lib/extensions/configuration";
	import { download } from "../../lib/download";
	import { fileStamp, fullTime } from "../../lib/format";
	import { livePast } from "../../lib/minute-clock.svelte";

	let { imported, onimport }: { imported: BackupImport | null; onimport: (result: BackupImport | null) => void } = $props();

	/* ---------- export ---------- */
	let parts = $state({ servers: true, preferences: true, keybindings: true });
	const counts = $derived({
		servers: app.servers.length,
		preferences: 3,
		keybindings: Object.keys(app.prefs.changedBindings()).length,
	});
	const nothing = $derived(!parts.servers && !parts.preferences && !parts.keybindings);

	const rows = [
		{ key: "servers", title: msg("서버 연결"), sub: msg("이름과 주소만. 토큰은 들어가지 않습니다") },
		{ key: "preferences", title: msg("앱 설정"), sub: msg("테마, 알림음 사용 여부와 크기") },
		{ key: "keybindings", title: msg("단축키"), sub: msg("기본값에서 바꾼 것만 담깁니다") },
	] as const;

	function exportFile() {
		try {
			const doc = extensions.exportConfiguration(parts);
			download(doc, `pipaya-selective-backup-${fileStamp()}.json`, true);
			app.toast(t("서버 {servers}개 · 단축키 {keys}개를 파일로 저장했습니다", { servers: doc.servers.length, keys: Object.keys(doc.keybindings ?? {}).length }), "ok");
		} catch (e) {
			app.toast(errorText(e, t("내보내지 못했습니다")), "error");
		}
	}

	/* ---------- import ---------- */
	type Loaded = { doc: ConfigurationDocument; plan: ConfigurationPlan; filename: string };
	let loaded = $state<Loaded | null>(null);
	let loadError = $state("");
	let reading = $state(false);
	let dragging = $state(false);

	$effect(() => {
		const next = imported;
		loaded = null;
		loadError = "";
		if (next?.kind !== "backup") return;
		try {
			loaded = { doc: next.document, plan: extensions.planImport(next.document), filename: next.filename };
		} catch (e) {
			loadError = errorText(e);
		}
	});

	async function readFile(file: File | undefined) {
		if (!file || reading) return;
		loadError = "";
		reading = true;
		try {
			onimport(await readSettingsBackup(file));
		} catch (e) {
			loaded = null;
			loadError = errorText(e);
		} finally {
			reading = false;
		}
	}

	function pick(event: Event & { currentTarget: HTMLInputElement }) {
		const input = event.currentTarget;
		void readFile(input.files?.[0]);
		input.value = "";
	}
	function drop(event: DragEvent) {
		event.preventDefault();
		dragging = false;
		void readFile(event.dataTransfer?.files?.[0]);
	}

	function applyLoaded() {
		if (!loaded || loaded.plan.blocked) return;
		const { doc, plan } = loaded;
		try {
			extensions.importConfiguration(doc);
			const summary = planSummary(plan).join(" · ") || t("변경 사항이 없습니다.");
			onimport(null);
			savedAt = backupSavedAt(app.serverId);
			canRestore = hasBackup(app.serverId);
			app.toast(`${t("가져왔습니다.")} ${summary}`, "ok");
		} catch (e) {
			app.toast(errorText(e, t("가져오지 못했습니다")), "error");
		}
	}

	/* ---------- restore ---------- */
	let canRestore = $state(hasBackup(app.serverId));
	let savedAt = $state(backupSavedAt(app.serverId));
	$effect(() => {
		const sid = app.serverId;
		canRestore = hasBackup(sid);
		savedAt = backupSavedAt(sid);
	});
	let confirmingRestore = $state(false);
	function restore() {
		try {
			extensions.restoreConfiguration();
			confirmingRestore = false;
			app.toast(t("가져오기 전 상태로 되돌렸습니다. 확장은 모두 꺼진 상태입니다."), "ok");
		} catch (e) {
			app.toast(errorText(e, t("되돌리지 못했습니다")), "error");
		}
	}

</script>

<section class="set-group" aria-labelledby="bk-export">
	<h3 id="bk-export" class="section-label">{t("내보내기")}</h3>
	<p class="hint">{t("서버 주소, 테마, 알림음, 단축키 중 고른 항목만 저장합니다. 전체 기기 설정 파일은 기기 설정 이전 탭에서 다룹니다.")}</p>
	<div class="list">
		{#each rows as r (r.key)}
			<div class="item" class:off={!parts[r.key]}>
				<span class="txt">
					<span class="t">{t(r.title)} <span class="n">{r.key === "preferences" ? t("{n}가지", { n: counts[r.key] }) : t("{n}개", { n: counts[r.key] })}</span></span>
					<span class="s">{t(r.sub)}</span>
				</span>
				<Switch checked={parts[r.key]} label={t("{name} 포함", { name: t(r.title) })} onchange={(on) => (parts[r.key] = on)} />
			</div>
		{/each}
	</div>
	<div class="actions">
		<p class="note"><Icon name="shield" /><span>{t("토큰·비밀번호는 빠지지만, 공유하기 전에 한 번 확인하세요.")}</span></p>
		<Button variant="primary" disabled={nothing} onclick={exportFile}><Icon name="download" /> {t("파일로 내보내기")}</Button>
	</div>
</section>

<section class="set-group" aria-labelledby="bk-import">
	<h3 id="bk-import" class="section-label">{t("가져오기")}</h3>
	<p class="hint">{t("가져온 설정은 이 기기에만 적용되며 연결한 서버의 설정이나 대화는 바뀌지 않습니다.")}</p>

	{#if !loaded}
		<!-- A <label> around the file input: Tab and Enter/Space reach the input itself; the drag handlers only add dropping. -->
		<!-- svelte-ignore a11y_no_static_element_interactions -->
		<label
			class="drop"
			class:over={dragging}
			class:busy={reading}
			ondragover={(e) => { e.preventDefault(); dragging = true; }}
			ondragleave={() => (dragging = false)}
			ondrop={drop}
		>
			<input type="file" accept="application/json,.json" disabled={reading} onchange={pick} />
			<Icon name="file" />
			<span class="dt">{reading ? t("파일을 읽는 중…") : t("설정 파일을 끌어다 놓거나 눌러서 고르세요")}</span>
			<span class="ds">{t("항목별 백업과 기기 설정 이전 파일을 자동으로 구분합니다.")}</span>
		</label>
		{#if loadError}<Notice tone="danger" size="sm" raised animated role="alert">{loadError}</Notice>{/if}
	{:else}
		<ImportReview filename={loaded.filename} plan={loaded.plan} oncancel={() => onimport(null)} onapply={applyLoaded} />
	{/if}
</section>

<section class="set-group" aria-labelledby="bk-restore">
	<h3 id="bk-restore" class="section-label">{t("되돌리기")}</h3>
	{#if canRestore}
		<div class="restore">
			<span class="txt">
				<span class="t">{t("마지막 가져오기 이전 상태")}</span>
				<span class="s">{#if savedAt}<span data-tip={fullTime(savedAt)}>{t("{when} 백업됨", { when: livePast(savedAt) })}</span>{" · "}{/if}{t("이 기기에만 저장되어 있습니다")}</span>
			</span>
			{#if !confirmingRestore}
				<Button size="sm" onclick={() => (confirmingRestore = true)}>{t("되돌리기")}</Button>
			{/if}
		</div>
		{#if confirmingRestore}
			<div class="confirm" in:collapseIn out:collapseOut role="group" aria-label={t("되돌리기 확인")}>
				<p>{t("가져오기 전 상태로 되돌립니다. 그 뒤에 바꾼 내용은 사라지고 확장은 모두 꺼집니다.")}</p>
				<div class="actions">
					<Button size="sm" onclick={() => (confirmingRestore = false)}>{t("취소")}</Button>
					<Button variant="danger" size="sm" onclick={restore}>{t("되돌리기")}</Button>
				</div>
			</div>
		{/if}
	{:else}
		<p class="hint">{t("가져오기를 하면 직전 상태가 자동으로 백업됩니다.")}</p>
	{/if}
</section>

<style>
	section {
		display: flex;
		flex-direction: column;
		gap: 12px;
	}
	.hint {
		margin: 0;
		line-height: 16px;
		word-break: keep-all;
		overflow-wrap: anywhere;
		text-wrap: pretty;
	}
	/* One group, one content rail. Keep the separators inside the existing surface. */
	.list {
		display: flex;
		flex-direction: column;
		border-block: 1px solid var(--border);
	}
	.item {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
		padding: 8px 0;
	}
	.item + .item {
		border-top: 1px solid var(--border);
	}
	.txt {
		display: flex;
		flex-direction: column;
		gap: 4px;
		min-width: 0;
	}
	.t {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 0 8px;
		font-size: var(--fs-md);
		font-weight: 600;
		line-height: 20px; /* whole-pixel rows: the body's 1.55 made each item 68.08px */
	}
	.n {
		line-height: 16px;
		font-weight: 400;
		font-size: var(--fs-xs);
		color: var(--text-faint);
	}
	.s {
		word-break: keep-all;
		overflow-wrap: anywhere;
		font-size: var(--fs-xs);
		color: var(--text-faint);
		line-height: 16px;
	}
	.item.off .t {
		color: var(--text-faint);
	}
	.actions {
		display: flex;
		align-items: center;
		justify-content: flex-end;
		gap: 8px;
		flex-wrap: wrap;
	}
	@media (pointer: coarse) {
		.actions > :global(.btn) { min-height: 44px; }
	}
	@media (max-width: 640px) {
		.actions > :global(.btn) {
			flex: 1 1 100%;
		}
	}
	.actions :global(svg) {
		width: 16px;
		height: 16px;
	}
	.actions :global(.btn svg), .restore :global(.btn svg) {
		stroke-width: 1.9;
	}
	.note {
		display: flex;
		flex: 1 1 280px;
		word-break: keep-all;
		overflow-wrap: anywhere;
		gap: 8px;
		margin: 0;
		font-size: var(--fs-xs);
		line-height: 16px;
		color: var(--text-faint);
	}
	.note :global(svg),
	.drop :global(svg) {
		flex: none;
		stroke-width: 1.9;
	}
	.note :global(svg) {
		width: 14px;
		height: 14px;
		/* 14px icon centred on the 16px first line: (16 - 14) / 2 = 1px */
		margin-top: 1px;
	}

	.drop {
		position: relative;
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 4px;
		padding: 24px 16px;
		border: 1.5px dashed var(--border-strong);
		border-radius: var(--radius);
		color: var(--text-dim);
		text-align: center;
		cursor: pointer;
		transition:
			background var(--motion-fast) var(--ease-std),
			border-color var(--motion-fast) var(--ease-std);
	}
	.drop:focus-within,
	.drop.over {
		background: var(--bg-hover);
		border-color: var(--text-faint);
	}
	@media (hover: hover) {
		.drop:hover {
			background: var(--bg-hover);
			border-color: var(--text-faint);
		}
	}
	.drop.busy {
		opacity: 0.6;
		cursor: default;
	}
	.drop input {
		position: absolute;
		inset: 0;
		width: 100%;
		height: 100%;
		opacity: 0;
		cursor: inherit;
	}
	/* the input fills the label and draws no ring of its own (app.css), so the label shows where the keyboard is */
	.drop:has(input:focus-visible) {
		outline: 2px solid var(--accent);
		outline-offset: 2px;
	}
	.drop :global(svg) {
		width: 24px;
		height: 24px;
	}
	/* whole-pixel line boxes (rule 3) */
	.dt {
		font-size: var(--fs-md);
		line-height: 20px;
		color: var(--text);
		font-weight: 500;
	}
	.ds {
		font-size: var(--fs-xs);
		line-height: 16px;
		color: var(--text-faint);
	}

	/* borderless page-tinted surfaces inside .set-group (no box-in-box, matching ListItem) */
	.restore {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 8px 12px;
		padding: 12px;
		background: var(--item-bg, var(--bg));
		border-radius: var(--radius-sm);
	}
	@media (max-width: 640px) {
		.restore > :global(.btn) {
			width: 100%;
		}
	}
	.confirm {
		display: flex;
		flex-direction: column;
		gap: 8px;
		padding: 12px;
		background: var(--item-bg, var(--bg));
		border-radius: var(--radius-sm);
	}
	.confirm p {
		margin: 0;
		font-size: var(--fs-sm);
		line-height: 1.5;
		color: var(--text-dim);
	}
</style>
