<script lang="ts">
	import Button from "../ui/Button.svelte";
	import Notice from "../ui/Notice.svelte";
	import Segmented from "../ui/Segmented.svelte";
	import { isDeviceOnlyField } from "../../lib/extensions/settings-store";
	import { extensionDrafts } from "../../lib/extensions/form-draft";
	import Switch from "../ui/Switch.svelte";
	import { APPROVAL_HINT, APPROVAL_UPDATE_HINT, CONFIG_REQUIRED, extensions } from "../../lib/extensions/host.svelte";
	import type { ExtensionRow, ExtensionSource } from "../../lib/extensions/source";
	import type { ExtensionTasks } from "../../lib/extension-tasks.svelte";
	import { t } from "../../lib/i18n";
	import SettingRow from "../ui/SettingRow.svelte";
	import Select from "../ui/Select.svelte";
	import ExtensionPage from "./ExtensionPage.svelte";
	import ExtensionMount from "./ExtensionMount.svelte";
	import ExtensionPart from "./ExtensionPart.svelte";
	import PreviewSwitch from "./PreviewSwitch.svelte";
	import PermissionList from "./PermissionList.svelte";
	import RemoveExtensionConfirm from "./RemoveExtensionConfirm.svelte";
	import SettingsForm from "./SettingsForm.svelte";
	import { localizeFields, manifestDescription, manifestName } from "../../lib/extensions/translations";

	/**
	 * The page of one installed extension: on/off switch, its settings (a form when it declares fields, else raw JSON),
	 * what it may do, and reload / export / delete. Doing things is the caller's (`on…`); what is busy and which delete
	 * question is open lives in `tasks`.
	 */
	let {
		entry,
		src,
		tasks,
		draftKey,
		bundledBy,
		pairedServer,
		onopenserver,
		needsServer,
		oninstallserver,
		upgrade,
		previewDisabled,
		onback,
		onenable,
		ondisable,
		onsave,
		onreload,
		onexport,
		onaskremove,
		oncancelremove,
		onremove,
		onsavepartial,
	}: {
		entry: ExtensionRow;
		/** Where the extension lives: the host (runs here) or another server's idle list (only remembers the choice) */
		src: ExtensionSource;
		tasks: ExtensionTasks;
		draftKey: string;
		/** Name of the server extension that carries this one as its client half, if any */
		bundledBy?: string;
		/** The server extension on the open server that names this one as its client half */
		pairedServer?: string;
		/** Open that server extension */
		onopenserver?: () => void;
		/** The server extension this one works with that the open server does not have */
		needsServer?: { id: string; name: string };
		/** Go to the server extensions' marketplace for it */
		oninstallserver?: () => void;
		/** A newer marketplace version of this extension, with what the button does */
		upgrade?: { version: string; busy?: boolean; disabled: boolean; onclick: () => void };
		/** An install or update is running: the preview choice waits for it */
		previewDisabled: boolean;
		onback: () => void;
		onenable: () => void;
		ondisable: () => void;
		onsave: (settings?: Record<string, unknown>) => void;
		onreload: () => void;
		onexport: () => void;
		onaskremove: (event: Event) => void;
		oncancelremove: () => void;
		onremove: (keepSettings: boolean) => void;
		/** `save(partial)` of the extension's own settings section: validated like the form, the other keys stay as they are */
		onsavepartial?: (partial: unknown) => Promise<void>;
	} = $props();

	const id = $derived(entry.package.manifest.id);
	const fields = $derived(entry.package.manifest.settings);
	const displayName = $derived(manifestName(entry.package.manifest));
	const description = $derived(manifestDescription(entry.package.manifest));
	const shownFields = $derived(fields ? localizeFields(fields, entry.package.manifest.translations) : undefined);
	const gated = $derived(!!fields && src.configRequired(id));
	const paused = $derived(src.devicePaused(entry.package.manifest.id));
	const shared = $derived(src.serverEnabled(entry.package.manifest.id));
	const awaitingApproval = $derived(src.needsApproval(entry.package.manifest.id));
	const on = $derived(!paused && (src.runs ? entry.state === "active" || entry.state === "starting" : shared && !awaitingApproval));
	const deviceFields = $derived(shownFields?.filter(isDeviceOnlyField) ?? []);
	const localOnly = $derived(entry.package.manifest.settingsScope === "local" || (deviceFields.length > 0 && deviceFields.length === fields?.length));
	const problem = $derived(on ? "" : gated ? t(CONFIG_REQUIRED) : src.settingsProblem(id));
	const saveLabel = $derived(src.runs && entry.state === "active" ? t("설정 저장 및 다시 불러오기") : t("설정 저장"));
	/** Only this extension may draw its own page (a section or a field) with Svelte, and only when viewing the open server (`src.runs`). */
	const owners = $derived(src.runs ? [id] : []);
	const pageProps = $derived({
		id, extension: id, serverId: null, settings: entry.settings, fields: shownFields ?? [], panel: null, disabled: tasks.busy[id] || entry.state === "starting",
		save: onsavepartial ?? (() => Promise.reject(new Error("saving is not available here"))),
		call: () => Promise.reject(new Error("a client extension's page has no server methods; use sdk.server.call in its code")),
	});
</script>

{#snippet top()}<ExtensionMount slot="extension.page.top" {owners} props={pageProps} />{/snippet}

<ExtensionPage id="extension-{id}" name={displayName} sub={id} busy={tasks.busy[id] || entry.state === "starting"} {upgrade} {onback}>
	{#snippet meta()}<span class="facts">v{entry.package.manifest.version}{#if entry.state === "starting"} · {t("시작 중")}{:else if entry.state === "error"} · {t("오류")}{/if}</span>{/snippet}
	{#snippet control()}
		<Switch
			checked={shared}
			label={t("이 서버에서 {name} 사용", { name: displayName })}
			disabled={tasks.busy[id] || entry.state === "starting" || (!shared && (extensions.safeMode || !!problem))}
			describedby={problem ? `extension-blocked-${id}` : undefined}
			onchange={(next) => (next ? onenable() : ondisable())}
		/>
	{/snippet}

	{#if description}<p class="description">{description}</p>{/if}
	<section class="block set-group">
		<h3 class="section-label">{t("이 기기에서 실행")}</h3>
		<Segmented
			size="sm"
			label={t("이 기기에서 실행")}
			value={paused ? "paused" : "follow"}
			options={[{ id: "follow", label: t("서버 따르기") }, { id: "paused", label: t("이 기기에서 중지") }]}
			disabled={tasks.busy[id]}
			onchange={(next) => void tasks.run(id, () => src.setDevicePaused(id, next === "paused"))}
		/>
		<p class="hint">{t("위 스위치는 같은 서버를 쓰는 모든 기기에 적용됩니다. 여기서 중지해도 다른 기기에는 영향이 없습니다.")}</p>
	</section>
	<div class="notices">
		{#if !src.runs && !paused}<Notice tone="info" animated role="status">{t("이 서버를 열면 실행할 수 있습니다.")}</Notice>{/if}
		{#if pairedServer && !bundledBy && !paused && (on || !shared)}
			<Notice tone={on ? "info" : "warn"} icon="clip" animated role="status">
				{on ? t("‘{name}’ 확장과 함께 작동합니다.", { name: pairedServer }) : t("‘{name}’ 확장과 함께 쓰려면 이 확장을 켜야 합니다.", { name: pairedServer })}
				{#snippet action()}
					{#if on}{#if onopenserver}<button type="button" onclick={onopenserver}>{t("열기")}</button>{/if}
					{:else}<button type="button" disabled={tasks.busy[id] || entry.state === "starting" || extensions.safeMode || !!problem} onclick={onenable}>{t("켜기")}</button>{/if}
				{/snippet}
			</Notice>
		{/if}
		{#if bundledBy}<Notice tone="info" icon="clip" animated role="status">{t("‘{name}’ 확장에 포함되어 있어 함께 설치되고 함께 작동합니다.", { name: bundledBy })}{#snippet action()}{#if onopenserver}<button type="button" onclick={onopenserver}>{t("열기")}</button>{/if}{/snippet}</Notice>{/if}
		{#if needsServer}<Notice tone="warn" icon="clip" animated role="status">{t("‘{name}’ 확장도 설치해야 동작합니다.", { name: needsServer.name })}{#snippet action()}{#if oninstallserver}<button type="button" onclick={oninstallserver}>{t("설치")}</button>{/if}{/snippet}</Notice>{/if}
		{#if entry.error}<Notice tone="danger" animated role="status">{entry.error}</Notice>{/if}
		{#if problem}<Notice tone="warn" animated id="extension-blocked-{id}">{t("켤 수 없습니다.")} {problem}</Notice>
		{:else if awaitingApproval}<Notice tone="warn" animated role="status">{src.approvalReason(id) === "updated" ? t(APPROVAL_UPDATE_HINT) : t(APPROVAL_HINT)}</Notice>{/if}
	</div>
	<PreviewSwitch kind="client" {id} name={displayName} disabled={previewDisabled} />
	{#if src.runs}
		{#each extensions.partChoices(id) as choice (choice.part)}
			{@const label = t("화면 제공자 · {part}", { part: choice.part })}
			<SettingRow {label} hint={t("이 기기에만 적용됩니다. 선택한 확장을 중지하면 기본 화면이 표시됩니다.")}>
				<Select size="sm" width="160px" {label} value={choice.selected} disabled={tasks.busy[id]}
					options={[{ value: "", label: t("기본 화면") }, ...choice.candidates.map(value => ({ value, label: value }))]}
					onchange={(owner) => extensions.choosePart(choice.part, owner)} />
			</SettingRow>
		{/each}
	{/if}
	{@render top()}

	<section class="block set-group">
		<h3 class="section-label">{t("권한과 실행 안내")}</h3>
		<PermissionList pkg={entry.package} raised />
		{#if shared && !paused && !on && !problem}
			<div class="btn-row"><Button size="sm" disabled={tasks.busy[id] || extensions.safeMode} onclick={onenable}>{awaitingApproval ? t("이 기기에서 승인") : t("이 기기에서 실행")}</Button></div>
		{/if}
	</section>

	<section class="block set-group">
		<h3 class="section-label">{t("확장 설정")}</h3>
		{#if localOnly}
			<p class="hint">{t("설정은 이 기기에만 저장됩니다.")}</p>
		{:else}
			<p class="hint">{t("설정은 서버에 저장되어 같은 서버를 쓰는 기기와 공유됩니다.")}{#if fields?.some((f) => f.secret)} {t("비밀 값도 서버에 저장됩니다.")}{/if}</p>
			{#if deviceFields.length}<p class="hint">{t("이 기기에만 저장: {fields}", { fields: deviceFields.map((f) => f.label).join(", ") })}</p>{/if}
		{/if}
		{#if fields}
			{#if gated}<p class="hint">{t("새로 설치한 확장입니다. 기본값을 확인하고 설정을 저장하면 켤 수 있습니다.")}</p>{/if}
			<ExtensionPart part="extension.settings" {owners} props={pageProps}>
				<SettingsForm {id} {draftKey} fields={shownFields!} value={entry.settings} disabled={tasks.busy[id] || entry.state === "starting"} {saveLabel} {onsave} componentOwners={owners} />
			</ExtensionPart>
		{:else}
			<label class="settings-label" for="extension-settings-{id}">{t("설정 JSON 객체")}</label>
			<textarea id="extension-settings-{id}" rows="6" spellcheck="false" value={extensionDrafts.get(draftKey)?.json ?? JSON.stringify(entry.settings, null, 2)} disabled={tasks.busy[id]} oninput={(event) => extensionDrafts.edit(draftKey, { json: event.currentTarget.value })}></textarea>
			<p class="hint">{t("JSON 객체만 저장할 수 있습니다 (최대 16KB). 켜져 있는 확장은 다시 불러와 적용하고, 꺼져 있으면 다음에 켤 때 적용합니다.")}</p>
			<div class="btn-row">
				<Button size="sm" disabled={tasks.busy[id] || entry.state === "starting"} onclick={() => onsave()}>{saveLabel}</Button>
			</div>
		{/if}
	</section>

	<section class="block set-group">
		<h3 class="section-label">{t("관리")}</h3>
		<div class="btn-row">
			{#if src.runs}<Button size="sm" disabled={extensions.safeMode || tasks.busy[id] || entry.state !== "active"} onclick={onreload}>{t("다시 불러오기")}</Button>{/if}
			<Button size="sm" disabled={tasks.busy[id]} onclick={onexport}>{t("내보내기")}</Button>
			<Button variant="danger" size="sm" class="end" disabled={tasks.busy[id]} aria-expanded={tasks.removing === id} onclick={onaskremove}>{t("삭제")}</Button>
		</div>
		{#if tasks.removing === id}
			<RemoveExtensionConfirm name={displayName} busy={tasks.busy[id]} onkeep={() => onremove(true)} onwipe={() => onremove(false)} oncancel={oncancelremove} />
		{/if}
	</section>
</ExtensionPage>

<style>
	.hint { overflow-wrap: anywhere; }
	p { margin: 0; }
	.description { white-space: pre-wrap; overflow-wrap: anywhere; color: var(--text-dim); }
	section { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
	.notices { display: flex; flex-direction: column; gap: 8px; }
	.notices:not(:has(*)) { display: none; }
	.settings-label { font-size: var(--fs-xs); font-weight: 550; }
	textarea { display: block; width: 100%; box-sizing: border-box; min-height: 110px; resize: vertical; padding: 8px 12px; border: 1px solid var(--border-strong); border-radius: var(--radius-control); background: var(--bg-code); color: var(--text); font-family: var(--mono); font-size: var(--fs-xs); line-height: 1.5; transition: border-color var(--motion-fast) var(--ease-std); }
	/* touch: 16px, or iOS zooms the page in when the field takes focus */
	@media (pointer: coarse) { textarea { font-size: var(--fs-lg); } }
	textarea:focus-visible { outline: 2px solid var(--accent); outline-offset: -1px; border-color: var(--accent); }
</style>
