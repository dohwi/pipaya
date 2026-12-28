<script lang="ts">
	import { untrack } from "svelte";
	import Accordion from "../ui/Accordion.svelte";
	import ConfirmDialog from "../ui/ConfirmDialog.svelte";
	import Button from "../ui/Button.svelte";
	import Icon from "../ui/Icon.svelte";
	import Notice from "../ui/Notice.svelte";
	import RemoveExtensionConfirm from "./RemoveExtensionConfirm.svelte";
	import { app } from "../../lib/store.svelte";
	import { extensions } from "../../lib/extensions/host.svelte";
	import { extensionUpdates } from "../../lib/extension-updates.svelte";
	import { removalHint, flagVariable, serverFields, serverProvides, serverText, serverTitle, srvKey, type ServerExt } from "../../lib/server-extension";
	import { t } from "../../lib/i18n";
	import ExtensionPage from "./ExtensionPage.svelte";
	import ExtensionMount from "./ExtensionMount.svelte";
	import ExtensionPart from "./ExtensionPart.svelte";
	import PreviewSwitch from "./PreviewSwitch.svelte";
	import ExtensionSurface from "./ExtensionSurface.svelte";
	import SettingsForm from "./SettingsForm.svelte";
	import { serverPanelView } from "../../lib/server-panel";
	import { ownPageUis } from "../../lib/extensions/own-ui.svelte";
	import SettingRow from "../ui/SettingRow.svelte";
	import Switch from "../ui/Switch.svelte";
	import Select from "../ui/Select.svelte";
	import type { Api, ExtensionExecutionChange } from "../../lib/api";
	import type { UIEvent } from "../../lib/extensions/ui";

	/**
	 * The page of one extension that runs inside the server: execution and settings apply to all devices.
	 * It says so when the client half it needs is not installed on the server.
	 */
	let {
		ext,
		readProblem,
		draftKey,
		onconfigure,
		settings,
		configuredSecrets,
		page,
		api = null,
		onsavepartial,
		oncall,
		onpageevent,
		busy,
		upgrade,
		previewDisabled,
		onback,
		onsave,
		serverId = null,
		oninstallclient,
		onopenclient,
		onenableclient,
		removing,
		onaskremove,
		oncancelremove,
		onremove,
	}: {
		/** The delete question is open */
		removing: boolean;
		onaskremove: (event: Event) => void;
		oncancelremove: () => void;
		onremove: (keepSettings: boolean) => void;
		ext: ServerExt;
		readProblem: string;
		draftKey: string;
		onconfigure?: (change: ExtensionExecutionChange) => void;
		/** The server this extension runs on (the one picked in settings); the open one when unset */
		serverId?: string | null;
		/** Saved settings of this extension (`GET /extensions/settings`, by `settingsId`) */
		settings: Record<string, unknown> | undefined;
		/** Secret keys currently holding a non-empty value on the server (so required secrets stay valid without re-entry) */
		configuredSecrets?: readonly string[];
		/** The page the extension shows (`pi.ui.setPanel`) as the server holds it now; unset when it has none */
		page?: unknown;
		/** The connection of the server this page belongs to, to fetch the extension's own components from */
		api?: Api | null;
		/** `save(partial)` of the extension's own settings section: validated like the form, only those keys are written */
		onsavepartial: (partial: unknown) => Promise<void>;
		/** `call(method, params)` of that section: one of the extension's methods, on the server this page belongs to */
		oncall: (method: unknown, params: unknown) => Promise<unknown>;
		/** What the user did on the page (a button, a form), for the server to hand to the extension */
		onpageevent: (event: UIEvent) => Promise<unknown>;
		busy: boolean;
		/** A newer marketplace version of this extension, with what the button does */
		upgrade?: { version: string; busy?: boolean; disabled: boolean; onclick: () => void };
		/** An install or update is running: the preview choice waits for it */
		previewDisabled: boolean;
		onback: () => void;
		onsave: (settings: Record<string, unknown>) => void;
		/** Download the client half and open its install preview. */
		oninstallclient: (id: string) => void;
		/** Open the installed client half (id, name); absent when it lives in another section */
		onopenclient?: (id: string) => void;
		/** Turn the installed client half on */
		onenableclient?: (id: string) => void;
	} = $props();

	const form = $derived(serverFields(ext));
	const provides = $derived(serverProvides(ext));
	/** A server extension whose client half is not installed on this server runs only half. */
	const clients = $derived((void app.extensionStoreTick, app.clientExtensionsOf(serverId ?? app.serverId)));
	const client = $derived(ext.companion ? clients.find((e) => e.id === ext.companion) : undefined);
	const clientOff = $derived(!!client && !client.live);
	const missingClient = $derived(!!ext.companion && !client);

	/** The page, in the language in use and validated like a client extension's UI. */
	const shownPage = $derived(serverPanelView(page, ext.translations));
	const run = (event: UIEvent) => onpageevent(event).then(() => {});
	const removalProblem = $derived(readProblem || removalHint(ext, !!onconfigure));
	const surface = $derived(shownPage.view ? { owner: ext.name, id: "page", view: shownPage.view, run } : null);
	/**
	 * Who may draw this page with Svelte: the client extension this one names as its client half (`pipaya.companion`). Its
	 * components run in the open server's app, so another server's page, whose client half is not running here, gets the
	 * plain form. Nobody else can replace or add to the page.
	 */
	const owners = $derived(ext.companion && (!serverId || serverId === app.serverId) ? [ext.companion] : []);
	/** The extension's own Svelte (`pipaya.components`): runs only after this device agreed to exactly this code. */
	const uiServer = $derived(serverId ?? app.serverId ?? "");
	const ownKey = $derived(JSON.stringify(ext.ui ?? null) + (ext.version ?? ""));
	const own = $derived(ext.ui ? ownPageUis.stateOf(uiServer, ext.name) : ({ status: "off" } as const));
	$effect(() => {
		void ownKey; void extensions.safeMode;
		const server = uiServer, name = ext.name, id = ext.settingsId;
		if (ext.ui && api && server) untrack(() => { void ownPageUis.ensure(server, api, name, id); });
	});
	const ownReady = $derived(own.status === "ready" ? own.ui : null);
	// The source cache isn't reactive. Track the new review state even when the
	// extension name and status are unchanged between two code revisions.
	const review = $derived(own.status === "ask" || own.status === "changed"
		? { ...own, settingsId: ext.settingsId, fingerprint: ownPageUis.seenFingerprint(uiServer, ext.name) }
		: null);
	// Bind each confirmation to one review, not just a component name or a reusable fingerprint.
	let pending = $state.raw<typeof review>(null);
	const canReview = $derived(ext.enabled !== false && !extensions.safeMode && !!review?.fingerprint);
	$effect(() => {
		if (pending && (!canReview || pending !== review || busy)) pending = null;
	});
	function approve(request: NonNullable<typeof review>) {
		if (busy || !canReview || request !== pending || request !== review || !request.fingerprint) return;
		pending = null;
		void ownPageUis.allow(uiServer, ext.name, request.settingsId, request.fingerprint);
	}
	/** Only expose declared fields of this extension's schema (with `secret` values masked) to its Svelte components (`ext.settings` and `props.settings`). */
	const projectedSettings = $derived.by(() => {
		const raw = settings ?? {};
		if (!form.fields?.length) return {};
		const out: Record<string, unknown> = {};
		for (const f of form.fields) {
			if (!Object.hasOwn(raw, f.key)) continue;
			out[f.key] = f.secret ? "" : raw[f.key];
		}
		return out;
	});
	const effectiveConfiguredSecrets = $derived.by(() => {
		if (configuredSecrets) return configuredSecrets;
		const raw = settings ?? {};
		return (form.fields ?? []).filter((f) => f.secret && typeof raw[f.key] === "string" && raw[f.key] !== "").map((f) => f.key);
	});
	$effect(() => { const server = uiServer, name = ext.name, value = projectedSettings; if (server) untrack(() => ownPageUis.setSettings(server, name, value)); });
	const pageProps = $derived({
		id: ext.settingsId, extension: ext.name, serverId: serverId ?? app.serverId, settings: projectedSettings, fields: form.fields ?? [],
		panel: shownPage.view, disabled: busy, save: onsavepartial, call: oncall,
	});
</script>

<!-- A snippet, because `slot=` directly inside another component reads as a named-slot assignment -->
{#snippet top()}<ExtensionMount slot="extension.page.top" {owners} props={pageProps} />{/snippet}

{#snippet ownTop()}
	{#if ownReady}
		{#each ownReady.mounts as m (m.key)}
			<svelte:boundary onerror={(cause) => extensions.log(ext.name, `${m.key}: ${cause instanceof Error ? cause.message : String(cause)}`)}>
				<m.component {...pageProps} />
				{#snippet failed()}{/snippet}
			</svelte:boundary>
		{/each}
	{/if}
{/snippet}

{#snippet settingsSection()}
	<ExtensionPart part="extension.settings" {owners} props={pageProps}>
		{#if form.fields}
			<SettingsForm id={ext.settingsId} {draftKey} fields={form.fields} value={projectedSettings} configuredSecrets={effectiveConfiguredSecrets} disabled={busy} saveLabel={t("설정 저장")} {onsave} componentOwners={owners} ownComponents={ownReady?.components} />
		{:else if form.problem}
			<Notice tone="warn" size="sm" raised role="status">{form.problem}</Notice>
		{:else}
			<p class="hint">{t("이 확장은 편집할 수 있는 설정이 없습니다.")}</p>
		{/if}
	</ExtensionPart>
{/snippet}

<ExtensionPage id="extension-{srvKey(ext.name)}" name={serverTitle(ext)} sub={ext.name} {busy} {upgrade} {onback}>
	{#snippet meta()}
		{#if ext.enabled === false}<span class="facts">{t("실행 중지됨")}</span>{/if}
		{#if ext.version}<span class="facts">v{ext.version}</span>{/if}
	{/snippet}

	{#if ext.enabled !== false && ext.ui}
		<span class="sr-only" role="status">{review?.status === "changed" ? t("코드 변경 · 재승인 필요") : ""}</span>
	{/if}
	{#if ext.enabled !== false && !extensions.safeMode && (review || ownReady)}
		{@const label = t("확장 설정 화면 사용")}
		<div class="page-permission set-group">
			<Icon name="shield" />
			<SettingRow {label} hint={review?.status === "changed" ? t("코드 변경 · 재승인 필요") : t("이 기기에서만 적용됩니다.")}>
				<Switch {label} checked={!!ownReady} disabled={!ownReady && (busy || !canReview)}
					onchange={(on) => { if (on) pending = review; else ownPageUis.revoke(uiServer, ext.name); }} />
			</SettingRow>
		</div>
		{#if pending && pending === review && canReview}
			{@const request = pending}
			<ConfirmDialog id="extension-page-consent" icon="shield" tone="danger"
				title={t("‘{name}’의 화면 코드를 허용할까요?", { name: ext.name })}
				description={t("허용하면 코드가 격리 없이 실행되어 대화와 서버 토큰 등 모든 데이터에 접근할 수 있습니다. 신뢰하는 확장만 허용하세요.")}
				oncancel={() => pending = null}
				actions={[
					{ label: t("이 기기에서 허용"), variant: "danger", onclick: () => approve(request) },
					{ label: t("취소"), focus: true, onclick: () => pending = null },
				]}>
				{#if request.status === "changed"}<p class="hint">{t("이 확장이 화면 코드를 바꿨습니다.")}</p>{/if}
				<code class="components">{request.names.join(", ")}</code>
			</ConfirmDialog>
		{/if}
	{/if}

	{#if readProblem}<Notice tone="warn" role="status">{readProblem}</Notice>{/if}
	{#if serverText(ext)}<p class="description">{serverText(ext)}</p>{/if}
	{#if onconfigure && ext.enabled !== undefined}
		<SettingRow label={t("서버에서 실행")} hint={t("이 서버의 모든 기기에 적용됩니다. 실행을 중지해도 파일과 설정은 유지됩니다.")}>
			<Switch checked={ext.enabled} label={t("서버에서 {name} 실행", { name: serverTitle(ext) })} disabled={busy} onchange={(enabled) => onconfigure?.({ enabled })} />
		</SettingRow>
	{/if}
	<PreviewSwitch kind="server" id={ext.name} name={serverTitle(ext)} disabled={previewDisabled} />
	{#each ext.conflicts ?? [] as choice (`${choice.kind}:${choice.name}`)}
		{@const label = choice.kind === "tool" ? t("도구 제공자 · {name}", { name: choice.name }) : t("명령 제공자 · /{name}", { name: choice.name })}
		<SettingRow {label} hint={choice.builtin ? t("확장을 선택하면 내장 도구를 대체합니다.") : t("이 이름은 확장 하나만 사용할 수 있습니다.")}>
			<Select size="sm" width="160px" {label} disabled={busy || !onconfigure}
				value={choice.selected ?? ""} options={[{ value: "", label: choice.builtin ? t("내장 도구") : choice.candidates.length > 1 || !choice.selected ? t("사용 안 함") : t("자동 선택") }, ...choice.candidates.map(value => ({ value, label: value }))]}
				onchange={(value) => onconfigure?.({ kind: choice.kind, name: choice.name, provider: value || null })} />
		</SettingRow>
	{/each}
	{#if ext.error}<Notice tone="danger" animated role="status">{ext.error}</Notice>{/if}
	{#if ext.enabled !== false}
	<div class="notices">
		{#if missingClient}
			<Notice tone="warn" icon="clip" animated role="status">
				{t("‘{name}’ 확장도 설치해야 동작합니다.", { name: (ext.companion && extensionUpdates.clientName(ext.companion)) || ext.companion || "" })}
				{#snippet action()}<button type="button" disabled={busy} onclick={() => oninstallclient(ext.companion ?? "")}>{t("설치")}</button>{/snippet}
			</Notice>
		{/if}

		{#if client && clientOff}
			<Notice tone="warn" icon="clip" animated role="status">
				{t("함께 쓰는 ‘{name}’ 확장이 꺼져 있습니다. 켜야 제대로 동작합니다.", { name: client.name })}
				{#snippet action()}{#if onenableclient}<button type="button" disabled={busy} onclick={() => onenableclient(client.id)}>{t("켜기")}</button>{/if}{/snippet}
			</Notice>
		{:else if client && onopenclient}
			<Notice tone="info" icon="clip" animated role="status">
				{t("‘{name}’ 확장과 함께 작동합니다.", { name: client.name })}
				{#snippet action()}<button type="button" onclick={() => onopenclient(client.id)}>{t("열기")}</button>{/snippet}
			</Notice>
		{/if}

		{#if own.status === "error"}
			<Notice tone="warn" animated role="status">
				{t("확장의 화면 코드를 실행하지 못했습니다: {message}", { message: own.message })}
				{#snippet action()}
					{#if ownPageUis.hasConsent(uiServer, ext.name)}
						<button type="button" onclick={() => ownPageUis.revoke(uiServer, ext.name)}>{t("허용 취소")}</button>
					{/if}
				{/snippet}
			</Notice>
		{/if}
	</div>
	{@render top()}
	{@render ownTop()}

	{#if surface}
		<section class="block set-group status-page">
			<h3 class="section-label">{t("현재 상태")}</h3>
			<ExtensionSurface panel={surface} />
		</section>
	{:else if shownPage.problem}
		<Notice tone="warn" role="status">{t("확장이 보낸 화면을 표시하지 못했습니다.")}</Notice>
	{/if}

	<section class="block set-group">
		<h3 class="section-label">{t("확장 설정")}</h3>
		{#if ownReady?.settings}
			{@const Section = ownReady.settings}
			<svelte:boundary onerror={(cause) => extensions.log(ext.name, `settings: ${cause instanceof Error ? cause.message : String(cause)}`)}>
				<Section {...pageProps} fallback={settingsSection} />
				{#snippet failed()}{@render settingsSection()}{/snippet}
			</svelte:boundary>
		{:else}
			{@render settingsSection()}
		{/if}
	</section>

	{#if provides.length || ext.flags.length}
		<Accordion>
			{#snippet head()}
				<span>{t("제공 기능")}</span><span class="summary">{provides.length + ext.flags.length}</span>
			{/snippet}
			<div class="features">
				{#each provides as name}<code>{name}</code>{/each}
				{#each ext.flags as flag (flag.name)}
					<p class="hint"><code>{flagVariable(flag.name)}</code>{flag.description ? ` — ${flag.description}` : ""}{flag.value !== undefined ? ` (${t("현재 값")}: ${String(flag.value)})` : ""}</p>
				{/each}
			</div>
		</Accordion>
	{/if}
	{/if}

	{#if !readProblem}
		{#if removalProblem}
			<p class="hint">{removalProblem}</p>
		{:else}
			<div class="btn-row management">
				<span class="section-label">{t("관리")}</span>
				<Button variant="danger" size="sm" class="end" disabled={busy} aria-expanded={removing} onclick={onaskremove}>{t("삭제")}</Button>
			</div>
			{#if removing}
				<RemoveExtensionConfirm name={ext.name.split("/")[0] ?? ext.name} busy={busy} onkeep={() => onremove(true)} onwipe={() => onremove(false)} oncancel={oncancelremove} />
			{/if}
		{/if}
	{/if}
</ExtensionPage>

<style>
	.page-permission {
		display: grid;
		grid-template-columns: 20px minmax(0, 1fr);
		align-items: center;
		gap: 12px;
		background: var(--bg-active);
		border-color: var(--border-strong);
	}
	.page-permission :global(svg) { width: 20px; height: 20px; }
	.page-permission :global(.text > span) { font-weight: 600; }
	.management { border-top: 1px solid var(--border); padding-top: 12px; }
	.management :global(.btn.end) { flex: none; margin-left: auto; }

	/* Match the settings strip below, including horizontal scrolling for long translations. */
	.status-page :global(.tablist [role="tablist"] > [role="tab"]) { flex: 1 0 0; min-width: max-content; padding-inline: 8px; }
	/* Keep the icon and heading together, independent of the width of the explanation. */
	.status-page :global(.inline-alert.tone-warning:has(> strong)) {
		grid-template-columns: minmax(16px, 1fr) minmax(0, max-content) minmax(16px, 1fr);
		place-content: center;
		text-align: center;
		text-wrap: balance;
		padding: 12px;
		border-radius: var(--radius-control);
		background: var(--bg-active);
	}
	.status-page :global(.inline-alert.tone-warning > strong + span) { grid-column: 1 / -1; }
	.status-page :global(.inline-alert.tone-warning:has(> strong) > .alert-icon) { justify-self: end; }
	.status-page :global(.alert.tone-warning:not(.inline-alert)) {
		background: var(--bg-active);
		color: var(--text);
		border-inline-start: 2px solid var(--warn);
	}
	.status-page :global(.list li.tone-warning:has(> .badge)) { background: transparent; }
	.status-page :global(.list li.tone-warning:has(> .badge) .muted) { color: var(--text-dim); }
	.hint { overflow-wrap: anywhere; }
	p { margin: 0; }
	.description { white-space: pre-wrap; overflow-wrap: anywhere; color: var(--text-dim); }
	.components { max-width: 100%; overflow-wrap: anywhere; white-space: normal; color: var(--text-dim); font-size: var(--fs-xs); }
	.summary { margin-inline-start: auto; font-size: var(--fs-xs); color: var(--text-dim); }
	.features { display: flex; flex-wrap: wrap; gap: 4px 12px; padding-bottom: 8px; overflow-wrap: anywhere; }
	.features > p { flex-basis: 100%; }
	.features code { min-width: 0; font-size: var(--fs-xs); white-space: normal; }
	section { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
	.notices { display: flex; flex-direction: column; gap: 8px; }
	.notices:not(:has(*)) { display: none; }
</style>
