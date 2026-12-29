<script lang="ts">
	import { onDestroy } from "svelte";
	import { TOKEN_PATH } from "../../lib/first-run";
	import { isAcpChat } from "../../lib/agent-family";
	import SessionLaunchSetting from "../settings/SessionLaunchSetting.svelte";
	import Button from "../ui/Button.svelte";
	import FormField from "../ui/FormField.svelte";
	import Notice from "../ui/Notice.svelte";
	import Segmented from "../ui/Segmented.svelte";
	import Select from "../ui/Select.svelte";
	import SettingRow from "../ui/SettingRow.svelte";
	import Switch from "../ui/Switch.svelte";
	import { t, tc } from "../../lib/i18n";
	import { ESCALATE_CHOICES } from "../../lib/notification-contract";
	import type { NotificationPolicy } from "../../lib/server-prefs.svelte";
	import { paneIn } from "../../lib/motion";
	import Icon from "../ui/Icon.svelte";
	import Modal from "../ui/Modal.svelte";
	import ModalHeader from "../ui/ModalHeader.svelte";
	import ConfirmButton from "../ui/ConfirmButton.svelte";
	import DialogFooter from "../ui/DialogFooter.svelte";
	import ModelConnections from "../models/ModelConnections.svelte";
	import ToolSettings from "../settings/ToolSettings.svelte";
	import McpSettings from "../settings/McpSettings.svelte";
	import DirPicker from "./DirPicker.svelte";
	import DevicesPanel from "./DevicesPanel.svelte";
	import RetentionSection from "./RetentionSection.svelte";
	import SystemPromptSection from "./SystemPromptSection.svelte";
	import ServerUpdate from "./ServerUpdate.svelte";
	import LocalServerSettings from "./LocalServerSettings.svelte";
	import { app, defaultServerUrl } from "../../lib/store.svelte";
	import { Api, ApiError, describeConnectError, errorText, normalizeUrl, sameServerOrigin, serverAddress, verifyServer } from "../../lib/api";
	import type { WorkdirInfo } from "../../lib/types";
	import { isPlainHttpOnOpenNetwork } from "../../lib/pairing";
	import { keepDraft } from "../../lib/settings-drafts.svelte";
	import { backTrail } from "../../lib/back-steps.svelte";

	/**
	 * `"new"` to add, or the id of the server being edited. `embedded` draws it as a page inside the settings window
	 * (with a back button) instead of a modal of its own; `onclose` is then how it hands control back to the list.
	 */
	type Section = "info" | "agent" | "models" | "tools" | "mcp" | "sessions" | "devices";
	/** `section` pins one pane of an existing server (the settings window's sidebar picks it): no header, no tabs. */
	/** `modelsPart`: the settings window splits the model pane into its connections ("API") and the server-wide model choices ("기본 모델"). */
	let { target, embedded = false, onclose, section, only = null, onselectmcp, modelsPart = "all" }: { target: string | "new"; embedded?: boolean; onclose?: () => void; section?: Section; only?: string | null; onselectmcp?: (name: string | null) => void; modelsPart?: "all" | "connections" | "defaults" } = $props();

	// App.svelte re-mounts this component per target ({#key}), so reading `target` once is intended.
	// svelte-ignore state_referenced_locally
	const editing = target === "new" ? null : (app.servers.find((s) => s.id === target) ?? null);

	/** Editing a server has four panes: its connection details, the agent (model connections and tools), its conversations (with the default folder), and its devices. */
	// svelte-ignore state_referenced_locally
	let tab = $state<Section>(section ?? "info");
	const tabOrder: Section[] = ["info", "agent", "models", "tools", "mcp", "sessions", "devices"];
	let dir = $state(1);
	function go(next: Section) {
		if (next === tab) return;
		dir = tabOrder.indexOf(next) > tabOrder.indexOf(tab) ? 1 : -1;
		tab = next;
	}
	backTrail({ place: () => tab, key: (p) => p, restore: go });
	let name = $state(editing?.name ?? "");
	let url = $state(editing?.baseUrl ?? (app.servers.length ? "" : defaultServerUrl()));
	let token = $state(editing?.token ?? "");
	/** The server as stored now (the form may have saved since it opened). */
	const saved = () => (editing ? (app.servers.find((s) => s.id === editing.id) ?? null) : null);
	// edits of the address, name or token survive leaving the section or Settings until they are saved or cancelled
	keepDraft(
		() => `server:${target}`,
		() => ({ name, url, token }),
		(d) => ({ name, url, token } = d),
		(d) => (saved() ? d.name !== (saved()!.name ?? "") || d.url !== saved()!.baseUrl || d.token !== saved()!.token : !!(d.name || d.token || (d.url && d.url !== defaultServerUrl()))),
	);
	let showToken = $state(false);
	let busy = $state(false);
	let error = $state("");

	const close = () => {
		cancelled = true;
		if (onclose) return onclose();
		if (section) {
			// pinned inside settings: nothing to go back to; "cancel" just restores the saved values
			const cur = app.servers.find((s) => s.id === editing?.id);
			name = cur?.name ?? "";
			url = cur?.baseUrl ?? "";
			token = cur?.token ?? "";
			error = "";
			return;
		}
		app.serverForm = null;
	};
	const openHttp = $derived(isPlainHttpOnOpenNetwork(url));
	let cancelled = false;
	onDestroy(() => { cancelled = true; });

	function changeAddress(next: string) {
		if (token && !sameServerOrigin(url, next)) {
			token = "";
			showToken = false;
		}
		url = next;
		error = "";
	}

	/* ---------- default working directory (saved on the server itself) ---------- */
	let pickDir = $state(false);
	let wd = $state<WorkdirInfo | null>(null);
	let wdError = $state("");
	const isOpen = $derived(!!editing && editing.id === app.serverId);
	const focused = $derived(isOpen ? app.session(app.activeId) : undefined);
	const focusedAcp = $derived(isAcpChat(focused) ? app.chat?.acp : undefined);
	const serverOnline = $derived(!!editing && app.links[editing.id]?.net === "online");
	// the open server's value is kept current by the app; any other server is asked directly
	const shownWd = $derived(isOpen ? (app.workdirInfo ?? wd) : wd);

	/* ---------- notification policy (saved per server, shared across devices of that server) ---------- */
	let remotePolicy = $state<NotificationPolicy | null>(null);
	let policyLoading = $state(false);
	let policyLoadFailed = $state(false);
	let policyLoadTick = $state(0);
	let policyBusy = $state(false);
	let policyError = $state("");
	const policy = $derived<NotificationPolicy>(
		!editing
			? { quietPeers: true, escalateMinutes: 3 }
			: isOpen
				? { quietPeers: app.quietPeers, escalateMinutes: app.escalateMinutes }
				: (remotePolicy ?? app.notificationPolicy(editing.id)),
	);
	const escalateLabel = (m: number) => (m === 0 ? t("보내지 않음") : m < 60 ? t("{n}분", { n: m }) : t("{n}시간", { n: m / 60 }));

	$effect(() => {
		void policyLoadTick;
		if (!editing || tab !== "sessions") return;
		const id = editing.id;
		policyError = "";
		policyLoadFailed = false;
		if (isOpen) {
			remotePolicy = null;
			policyLoading = false;
			return;
		}
		remotePolicy = app.notificationPolicy(id);
		if (!serverOnline) {
			policyLoading = false;
			return;
		}
		const ac = new AbortController();
		policyLoading = true;
		void app.loadNotificationPolicy(id, ac.signal).then(
			(p) => {
				if (!ac.signal.aborted) {
					remotePolicy = p;
					policyLoadFailed = false;
					policyLoading = false;
				}
			},
			(e) => {
				if (!ac.signal.aborted) {
					policyLoadFailed = true;
					policyLoading = false;
					policyError = t("알림 정책을 불러오지 못했습니다: {error}", { error: errorText(e) });
				}
			},
		);
		return () => {
			ac.abort();
			policyLoading = false;
		};
	});

	async function updatePolicy(patch: Partial<NotificationPolicy>) {
		if (!editing || !serverOnline || policyBusy || policyLoading || policyLoadFailed) return;
		const id = editing.id;
		policyError = "";
		if (isOpen) {
			await app.saveNotificationPolicy(id, patch);
			return;
		}
		const before = policy;
		remotePolicy = { ...before, ...patch };
		policyBusy = true;
		try {
			remotePolicy = await app.saveNotificationPolicy(id, patch);
		} catch (e) {
			remotePolicy = before;
			policyError = t("알림 정책을 저장하지 못했습니다: {error}", { error: errorText(e) });
		} finally {
			policyBusy = false;
		}
	}

	$effect(() => {
		if (!editing || tab !== "sessions" || isOpen) return;
		const s = editing;
		wdError = "";
		new Api({ baseUrl: s.baseUrl, token: s.token })
			.configuration()
			.then((c) => (wd = c.workdir ?? null))
			.catch((e) => (wdError = errorText(e)));
	});

	let urlEl = $state<HTMLInputElement>();
	let tokenEl = $state<HTMLInputElement>();
	// The submit button is disabled while checking, which drops its focus to <body>: a keyboard user would start over
	// from the top. Focus goes to the field the message is about (a rejected token, else the address).
	const refocus = (el: HTMLInputElement | undefined) => queueMicrotask(() => el?.focus({ preventScroll: false }));

	async function submit(e: SubmitEvent) {
		e.preventDefault();
		if (busy) return;
		error = "";
		const baseUrl = normalizeUrl(url);
		if (!baseUrl) return void ((error = t("서버 주소를 입력하세요.")), refocus(urlEl));
		if (!serverAddress(url)) return void ((error = t("잘못된 서버 주소")), refocus(urlEl));
		if (!token.trim()) return void ((error = t("액세스 토큰을 입력하세요.")), refocus(tokenEl));
		const input = { name, baseUrl, token: token.trim() };
		cancelled = false;
		busy = true;
		try {
			await verifyServer(baseUrl, input.token);
		} catch (err) {
			if (cancelled) return;
			error = describeConnectError(err, baseUrl);
			const status = err instanceof ApiError ? err.status : 0;
			refocus(status === 401 || status === 403 || (err instanceof ApiError && err.code === "auth_throttled") ? tokenEl : urlEl);
			return;
		} finally {
			busy = false;
		}
		if (cancelled) return;
		if (editing) {
			app.updateServer(editing.id, input);
			app.toast(t("서버 정보를 저장했습니다"), "ok");
			if (section) return; // stays on its page; the saved values are what the fields show now
		} else {
			const before = app.servers.length;
			app.addServer(input);
			app.toast(app.servers.length > before ? t("서버를 추가했습니다") : t("이미 등록된 주소라 정보를 갱신했습니다"), "ok");
		}
		close();
	}

	function remove() {
		if (!editing) return;
		app.removeServer(editing.id);
		app.toast(t("서버를 삭제했습니다"));
		close();
	}
</script>

{#snippet inner()}
	{#if !section}
	{#if embedded}
		<header>
			<button type="button" class="back" onclick={close}><Icon name="chevron-left" /> {t("서버")}</button>
			<div class="title">
				<h2>{editing ? app.serverLabel(editing) : t("서버 추가")}</h2>
				{#if editing && tab !== "info"}<span class="sub mono">{editing.baseUrl}</span>{/if}
			</div>
		</header>
	{:else}
		<ModalHeader title={editing ? app.serverLabel(editing) : t("서버 추가")} sub={tab === "info" ? undefined : editing?.baseUrl} subMono onclose={close} />
	{/if}
	{/if}

	{#if editing && !section}
		<div class="tabs">
			<Segmented tabs variant="underline" label={t("서버 설정 구역")} value={tab} onchange={go}
				options={[{ id: "info" as const, label: t("정보") }, { id: "devices" as const, label: t("기기") }, { id: "agent" as const, label: t("에이전트") }, { id: "sessions" as const, label: t("대화") }]} />
		</div>
	{/if}

	{#if editing && tab === "devices"}
		<div class="body pane" role="tabpanel" in:paneIn={{ x: dir * 18 }}>{#key editing.id}<DevicesPanel serverId={editing.id} />{/key}</div>
	{:else if editing && tab === "sessions"}
		<div class="body pane" role="tabpanel" in:paneIn={{ x: dir * 18 }}>
			{#if focused && focusedAcp?.modes.length}
				<div class="set-group">
					<Button size="sm" onclick={() => { if (focused && editing) app.openSessionSettings(focused.id, editing.id); }}>{t("CLI 권한 모드")} · {focused.title || focused.name}</Button>
				</div>
			{/if}
			{#key editing.id}<SessionLaunchSetting serverId={editing.id} />{/key}
			<section class="set-group wd-group">
				<div class="section-label">{t("기본 작업 폴더")}</div>
	{#if wdError && !shownWd}
			<Notice tone="danger" raised>{wdError}</Notice>
	{:else}
			<div class="wd">
				<Icon name="folder" />
				<span class="mono wdpath" data-tip={shownWd?.effective}>{shownWd?.effective ?? "…"}</span>
				<Button size="sm" disabled={!shownWd} onclick={() => (pickDir = true)}>{t("변경")}</Button>
			</div>
			<p class="hint">{t("새 대화가 시작되는 폴더입니다. 바꾸면 바로 저장됩니다.")}</p>
	{/if}
			</section>
			{#key editing.id}<SystemPromptSection serverId={editing.id} />{/key}
			<section class="set-group policy-group">
				<div class="section-label">{t("알림 정책")}</div>
				<SettingRow label={t("에이전트 간 대화는 알림 안 함")} hint={t("다른 대화의 메시지로 시작된 작업은 알리지 않습니다. 내 메시지에 대한 답과 확인 질문만 알립니다")}>
					<Switch checked={policy.quietPeers} label={t("에이전트 간 대화는 알림 안 함")} disabled={!serverOnline || policyBusy || policyLoading || policyLoadFailed} onchange={(on) => void updatePolicy({ quietPeers: on })} />
				</SettingRow>
				<SettingRow label={t("폰으로 다시 알림")} hint={t("어느 기기에서도 확인하지 않으면 이 시간 뒤 폰으로 보냅니다")} for="escalate">
					<Select id="escalate" size="sm" width="auto" value={policy.escalateMinutes} disabled={!serverOnline || policyBusy || policyLoading || policyLoadFailed} onchange={(m) => void updatePolicy({ escalateMinutes: m })} options={ESCALATE_CHOICES.map((m) => ({ value: m, label: escalateLabel(m) }))} />
				</SettingRow>
				{#if policyError}<Notice tone="danger" size="sm" raised onretry={policyLoadFailed ? () => policyLoadTick++ : undefined}>{policyError}</Notice>{/if}
			</section>
			{#key editing.id}<RetentionSection serverId={editing.id} />{/key}
		</div>
	{:else if editing && (tab === "agent" || tab === "models" || tab === "tools" || tab === "mcp")}
		<!-- the modal keeps one "에이전트" tab with all three; the settings window pins one of them per section -->
		<div class="body pane" class:editor-scroll={!embedded} role="tabpanel" in:paneIn={{ x: dir * 18 }}>{#key editing.id}{#if tab === "agent" || tab === "models"}<ModelConnections serverId={editing.id} part={tab === "models" ? modelsPart : "all"} />{/if}{#if tab === "agent" || tab === "tools"}<ToolSettings serverId={editing.id} />{/if}{#if tab === "agent" || tab === "mcp"}<McpSettings serverId={editing.id} {only} onselect={onselectmcp} />{/if}{/key}</div>
	{:else}
		<form onsubmit={submit} in:paneIn={{ x: dir * 18 }}>
			<div class="body">
				<div class="set-group fields">
				<FormField label={t("서버 주소")}>
					<input
						class="field mono"
						bind:this={urlEl}
						bind:value={() => url, changeAddress}
						readonly={busy}
						placeholder="http://100.x.x.x:8787"
						inputmode="url"
						autocapitalize="off"
						autocomplete="off"
						spellcheck="false"
					/>
				</FormField>
				{#if openHttp}<Notice tone="warn" raised>{t("암호화되지 않은 http 주소입니다. Tailscale 주소나 https를 권장합니다.")}</Notice>{/if}
				<FormField label={t("액세스 토큰")}>
					<div class="tokenrow">
						<input
							class="field mono"
							bind:this={tokenEl}
							type={showToken ? "text" : "password"}
							bind:value={token}
							readonly={busy}
							placeholder={t("토큰 붙여넣기")}
							autocapitalize="off"
							autocomplete="off"
							spellcheck="false"
						/>
						<Button variant="ghost" class="eye" onclick={() => (showToken = !showToken)} aria-pressed={showToken}>
							{showToken ? t("숨기기") : t("보기")}
						</Button>
					</div>
				</FormField>

				<p class="hint">{editing && !sameServerOrigin(saved()?.baseUrl ?? "", url) ? t("서버 주소가 바뀌었습니다. 토큰을 다시 입력하세요.") : t("서버의 기본 토큰 위치는 {path}입니다. 토큰은 이 기기에만 저장됩니다.", { path: TOKEN_PATH })}</p>
				<FormField label={`${t("이름")} (${tc("optional", "선택")})`}>
					<input class="field" bind:value={name} readonly={busy} placeholder={t("예: 집 서버")} autocomplete="off" maxlength="40" />
				</FormField>
				{#if error}<Notice tone="danger" raised>{error}</Notice>{/if}
				</div>
				{#if editing && isOpen}<section class="set-group"><ServerUpdate /></section>{/if}
				{#if editing?.local}<section class="set-group"><LocalServerSettings /></section>{/if}
			</div>

			<DialogFooter safe>
				{#snippet start()}
					{#if editing && !editing.local}
						<ConfirmButton danger confirmLabel={t("정말 삭제")} onconfirm={remove}>{t("삭제")}</ConfirmButton>
					{/if}
				{/snippet}
				<Button variant="ghost" onclick={close}>{t("취소")}</Button>
				<Button variant="primary" type="submit" {busy}>
					{busy ? t("확인 중…") : editing ? t("저장") : t("추가")}
				</Button>
			</DialogFooter>
		</form>
	{/if}
{/snippet}

{#if embedded}
	<div class="embedded">{@render inner()}</div>
{:else}
	<!-- an existing server gets the wider dialog, the same on every tab so it does not jump when switching -->
	<Modal onclose={close} label={editing ? t("서버 설정") : t("서버 추가")} width={editing ? "l" : "m"} maxHeight="680px" layer={2}>
		{@render inner()}
	</Modal>
{/if}

{#if pickDir && editing}
	<DirPicker mode="default" serverId={editing.id} info={shownWd} onsaved={(i) => (wd = i)} onclose={() => (pickDir = false)} />
{/if}

<style>
	form {
		display: flex;
		flex-direction: column;
		min-height: 0;
	}
	/* a page of the settings window: it fills the content area and has no frame of its own */
	.embedded {
		display: flex;
		flex-direction: column;
		min-height: 0;
		flex: 1;
	}
	/* the settings window already pads its content: the page itself adds no side padding */
	.embedded header {
		padding: 0 0 4px;
	}
	.embedded .tabs {
		padding: 0;
	}
	/* It still scrolls, and a scroller clips: 4px of side room (taken back by the margin, so the content stays aligned
	   with the page) keeps full-width fields' and edge buttons' focus rings whole */
	.embedded .body,
	.embedded .body.pane {
		margin: 0 -4px;
		padding: 0 4px 8px; /* the settings pane already spaces its title from the content */
		overflow: visible; /* the settings page scrolls, not this box: a scroll box of its own (that never scrolled) held a sticky form footer in place */
	}
	/* in the settings pane the page already has the gutters: no side padding of its own (footer.df outranks DialogFooter's .safe) */
	.embedded :global(footer.df) {
		padding: 12px 0 0;
	}
	.back {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		height: var(--control-h-sm);
		margin: 0 8px 0 -8px; /* the button's hover fill bleeds 8px left: its chevron glyph stays on the page gutter */
		padding: 0 8px 0 4px;
		border-radius: var(--radius-control);
		color: var(--text-dim);
		font-size: var(--fs-sm);
		line-height: 20px;
	}
	@media (hover: hover) {
		.back:hover {
			background: var(--bg-hover);
			color: var(--text);
		}
	}
	.back :global(svg) {
		width: 18px;
		height: 18px;
		stroke-width: 1.9;
	}
	header {
		display: flex;
		align-items: center;
		justify-content: space-between;
		padding: var(--dlg-head-t) calc(var(--dlg-px) - 9px) 4px var(--dlg-px);
	}
	.title {
		display: flex;
		align-items: center; /* the small sub on the title's centre line, not its baseline (design-system.md) */
		gap: 8px;
		min-width: 0;
	}
	h2 {
		margin: 0;
		font-size: var(--fs-xl);
	}
	.sub {
		font-size: var(--fs-xs);
		color: var(--text-faint);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.tabs {
		margin-top: 4px;
		padding: 0 var(--dlg-px);
	}
	.tabs :global(.utabs > button) {
		font-family: var(--mono); /* the section names read like the server's own fields */
	}
	.body {
		display: flex;
		flex-direction: column;
		gap: var(--dlg-gap);
		padding: var(--dlg-body-t) var(--dlg-px) 8px;
		overflow-x: hidden;
		overflow-y: auto;
		scroll-padding-block: 12px;
	}
	.body.pane {
		padding: var(--dlg-body-t) var(--dlg-px) var(--dlg-body-b);
	}
	.wd-group {
		display: flex;
		flex-direction: column;
		gap: 8px;
	}
	.policy-group {
		display: flex;
		flex-direction: column;
		gap: 12px;
	}
	/* borderless page-tinted surface inside .set-group (no box-in-box, matching ListItem) */
	.wd {
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 8px 12px;
		border-radius: var(--radius-sm);
		background: var(--item-bg, var(--bg));
	}
	.wd > :global(svg) {
		flex: none;
		width: 16px;
		height: 16px;
		stroke: var(--text-dim);
		stroke-width: 1.9;
	}
	.wdpath {
		flex: 1;
		min-width: 0;
		font-size: var(--fs-sm);
		line-height: 20px; /* whole-pixel line box: the body's 1.55 made the path's box 21.69px (rule 3) */
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.fields .field:not(:focus-visible) {
		border-color: color-mix(in srgb, var(--text) 54%, var(--bg));
	}
	.fields .field::placeholder {
		color: var(--text-faint);
		opacity: 1;
	}
	@media (pointer: fine) {
		.field.mono { font-size: var(--fs-md); }
	}
	.fields { display: flex; flex-direction: column; gap: var(--dlg-gap); }
	.tokenrow .field { flex: 1; min-width: 0; }
	.tokenrow {
		display: flex;
		gap: 4px;
	}
	.tokenrow :global(.btn.eye) {
		flex: none;
		height: var(--control-h);
		padding: 0 12px;
		font-size: var(--fs-sm);
	}
	.hint {
		margin: 0;
	}
	@media (max-width: 640px) {
		.body.pane {
			padding-bottom: calc(var(--dlg-body-b) + var(--sab));
		}
	}
</style>
