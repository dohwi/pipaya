<script lang="ts">
	import { onDestroy, tick, untrack } from "svelte";
	import Badge from "../ui/Badge.svelte";
	import Select from "../ui/Select.svelte";
	import SearchField from "../ui/SearchField.svelte";
	import { fadeIn, paneIn } from "../../lib/motion";
	import { ACTIONS, shownBinding, formatCombo } from "../../lib/keys";
	import Notice from "../ui/Notice.svelte";
	import Modal from "../ui/Modal.svelte";
	import GeneralPane from "./GeneralPane.svelte";
	import SearchHits from "./SearchHits.svelte";
	import SettingsNav from "./SettingsNav.svelte";
	import type { ListHeading } from "../../lib/list-heading";
	import ModalHeader from "../ui/ModalHeader.svelte";
	import Shortcuts from "./Shortcuts.svelte";
	import VoicePane from "./VoicePane.svelte";
	import SchedulesPane from "./SchedulesPane.svelte";
	import GuardPane from "./GuardPane.svelte";
	import AgentProfilesPane from "./AgentProfilesPane.svelte";
	import TemplatesPane from "./TemplatesPane.svelte";
	import Extensions from "../extensions/Extensions.svelte";
	import type { BackupImport } from "./backup-format";
	import SettingsTransfer from "./SettingsTransfer.svelte";
	import Backup from "../server/Backup.svelte";
	import ServerForm from "../server/ServerForm.svelte";
	import Segmented from "../ui/Segmented.svelte";
	import IconButton from "../ui/IconButton.svelte";
	import Button from "../ui/Button.svelte";
	import Icon from "../ui/Icon.svelte";
	import Pin from "../ui/Pin.svelte";
	import { connectionState, orderServers, unreachable } from "../../lib/sidebar-model";
	import { Api } from "../../lib/api";
	import { app } from "../../lib/store.svelte";
	import { serverUpdater } from "../../lib/server-update.svelte";
	import { extensionUpdates } from "../../lib/extension-updates.svelte";
	import { DEVICE_SECTIONS, deviceSection, SETTINGS_TABS, isModelsSub, offlineTab, nextSearchHit, queryWords, resolveSettingsTab, searchSettings, shownModelsSub, type DeviceSection, type Hit, type ModelsSub, type SettingsTabId } from "../../lib/settings-search";
	import PiSdkPane from "../models/PiSdkPane.svelte";
	import { t } from "../../lib/i18n";
	import { backLayer } from "../../lib/dialog";
	import { backSteps, backTrail } from "../../lib/back-steps.svelte";
	import { viewport } from "../../lib/viewport.svelte";
	import { phoneBack, phoneStart } from "../../lib/settings-phone";
	import { isTouchOnlyDevice, readSettingsDeviceCaps, showVoiceDucking, subscribeSettingsDeviceCaps, type SettingsDeviceCaps } from "../../lib/settings-device";
	import { afterMotion, flash, watchTarget, type SettingsFocus } from "../../lib/settings-focus";

	// App.svelte mounts this only while open, so the tab requested at open time is read once.
	// svelte-ignore state_referenced_locally
	const initial = resolveSettingsTab(app.settingsTab);
	let tab = $state<string>(initial.tab);
	let generalSub = $state<DeviceSection>(deviceSection(initial.tab === "general" ? initial.sub : undefined));
	/** Sub-tabs inside grouped sections ("info": info|devices, "tools": tools|guard, "sessions": sessions|templates|voice). */
	let infoSub = $state<"info" | "devices">(initial.tab === "info" && initial.sub === "devices" ? "devices" : "info");
	let toolsSub = $state<"tools" | "guard">(initial.tab === "tools" && initial.sub === "guard" ? "guard" : "tools");
	/**
	 * "모델": "defaults" (the server-wide model choices, which take any model), "pisdk" (subscription sign-ins), "api"
	 * (model connections) or one agent CLI's accounts (`acp:<agent>`; the server names the CLIs).
	 */
	let modelsSub = $state<ModelsSub>(initial.tab === "models" && isModelsSub(initial.sub) ? initial.sub : "defaults");
	let sessionsSub = $state<"sessions" | "templates" | "voice">(
		initial.tab === "sessions" && (initial.sub === "templates" || initial.sub === "voice") ? initial.sub : "sessions",
	);

	/**
	 * Phone (≤600px): two steps. "list" shows every section (and the search), "detail" one section under a back arrow.
	 * Wider screens are always "detail": the nav is a column beside the section. Opened for a given section → straight to it.
	 */
	// svelte-ignore state_referenced_locally
	let step = $state<"list" | "detail">(phoneStart(app.settingsDirect));
	const listing = $derived(viewport.phone && step === "list");
	const detailPhone = $derived(viewport.phone && step === "detail");
	let device = $state<SettingsDeviceCaps>(readSettingsDeviceCaps());
	$effect(() => subscribeSettingsDeviceCaps((next) => { device = next; }));
	const touch = $derived(isTouchOnlyDevice(device));

	/** The nav separates device settings, the chosen server’s sections, and backup. */
	const tabs = SETTINGS_TABS;
	type TabId = SettingsTabId;
	/** The extension open in the "확장" panes; the sidebar lists them under their section. */
	let extId = $state<string | null>(null);
	let listHeading = $state.raw<ListHeading | null>(null);
	let dir = $state(1);
	/** A server extension to look up in the marketplace once the server tab opens (set from a client extension that needs it). */
	let marketFor = $state<string | null>(null);
	/** A client extension to download and preview for install as soon as the device tab opens (set from the clip of a server extension whose client half is missing). */
	let installFor = $state<string | null>(null);
	/**
	 * Opened on one row (the graph view's "설정 열기"): once its section has loaded the row, scroll to it and outline it.
	 * Moving to another section or server first drops the jump. The request is cleared when it is done (the model list
	 * reads it to fold its connection open).
	 */
	let layout = $state<HTMLElement>();
	// The modal loses 48px to gutters and 2px to its border. CSS zoom does not change media queries.
	let layoutWidth = $state(0);
	const strip = $derived(!viewport.phone && layoutWidth > 0 && layoutWidth <= 710);
	let stopFocus: (() => void) | null = null;
	const dropFocus = () => {
		stopFocus?.();
		stopFocus = null;
		app.settingsFocus = null;
	};
	onDestroy(dropFocus);
	$effect(() => {
		const root = layout;
		const seq = app.settingsSeq;
		const f = untrack(() => app.settingsFocus);
		if (!root || !f) return;
		// A second deep link can arrive while the window is open. Wait for its new pane, not the old one.
		let canceled = false;
		void tick().then(() => {
			if (canceled || seq !== app.settingsSeq || app.settingsFocus !== f) return;
			stopFocus = watchTarget(root, f, (el) => {
				stopFocus = null;
				if (el) void afterMotion(root).then(() => !canceled && el.isConnected && flash(el));
				app.settingsFocus = null;
			});
		});
		return () => {
			canceled = true;
			stopFocus?.();
			stopFocus = null;
		};
	});
	function go(next: TabId) {
		if (next !== tab) {
			dropFocus();
			imported = null;
		}
		extId = null;
		if (next === tab) return;
		dir = tabs.findIndex((x) => x.id === next) > tabs.findIndex((x) => x.id === tab) ? 1 : -1;
		tab = next;
	}
	const current = $derived(tabs.find((x) => x.id === tab) ?? tabs[0]);
	const title = $derived(t(tab === "general" ? DEVICE_SECTIONS.find(x => x.id === generalSub)!.label : current.label));
	/**
	 * The server whose sections are shown. Picking one here only changes what this window shows: it never switches the
	 * open server, and nothing in here touches the open chat.
	 */
	// opened for a given server (the graph view's "설정 열기"): its sections; otherwise the open server's
	// svelte-ignore state_referenced_locally
	let sid = $state<string | null>(app.settingsServer && app.settingsServer !== "new" ? app.settingsServer : app.serverId);
	function showServer(id: string) {
		if (id !== sid) {
			dropFocus();
			extId = null;
			previousSearch = null;
		}
		sid = id; // the section stays: a common one keeps showing, a server one now shows for this server
	}
	/** Update state is only known for the open server: a newer server build, or server and app out of step. */
	const needsUpdate = (id: string) => id === app.serverId && (serverUpdater.available || app.compat !== "ok");
	/** An extension update on any saved server lights the sidebar's settings dot: the picker says which server it is on. */
	const extensionUpdate = (id: string) => extensionUpdates.serverCount(id) > 0;
	const server = $derived(app.servers.find((s) => s.id === sid) ?? app.servers.find((s) => s.id === app.serverId) ?? null);
	// without a server there is nothing server-specific left to show
	$effect(() => {
		if (!server && current.server) {
			trail.skip();
			tab = "general";
		}
	});
	/** Same order as the sidebar: up, checking, then unreachable (shown only; the saved order is untouched). */
	const chips = $derived(orderServers(app.servers.map((s) => ({ s, local: s.local, state: connectionState(app.links[s.id]?.net ?? "connecting") }))));
	function serverHint(id: string) {
		const n = app.issueCount(id);
		if (n) return t("설정 문제 {n}", { n });
		if (needsUpdate(id)) return app.compat === "ok" ? t("서버 업데이트 있음") : t("업데이트 필요");
		return extensionUpdate(id) ? t("업데이트 있음") : undefined;
	}
	const attention = $derived.by(() => {
		const others = chips.filter(({ s }) => s.id !== server?.id);
		return (others.find(({ s }) => app.issueCount(s.id)) ?? others.find(({ s }) => serverHint(s.id)))?.s;
	});
	// The open server supplies the initial choice; switching settings scope does not switch the chat.
	const scopeIcon = $derived(server?.local ? "monitor" : "server");
	const serverOptions = $derived(chips.map(({ s, state }) => ({
		value: s.id,
		label: app.serverLabel(s),
		hint: [
			s.id === app.serverId ? t("현재 서버") : undefined,
			serverHint(s.id) ?? (unreachable(state) ? t("서버에 연결되어 있지 않습니다") : undefined),
		].filter(Boolean).join(" · "),
	})));
	const serverOnline = $derived(!server || app.links[server.id]?.net === "online");
	/** The agent CLIs the server can run (empty hides the CLI tab on older servers). */
	let cliAgents = $state<{ server: string; list: { id: string; name: string }[] } | null>(null);
	$effect(() => {
		const s = server;
		if (!s || !serverOnline || tab !== "models") return;
		if (cliAgents?.server === s.id) return;
		const a = new Api({ baseUrl: s.baseUrl, token: s.token });
		void a.acpProfiles().then((r) => { cliAgents = { server: s.id, list: r.agents.map((x) => ({ id: x.id, name: x.name })) }; }).catch(() => {});
	});
	const cliKnown = $derived(Boolean(server && cliAgents?.server === server.id));
	const cliTabs = $derived(server && cliAgents?.server === server.id ? cliAgents.list : []);
	/** All agent CLIs share one "CLI" tab; deep links (`acp:<agent>`) also open it and highlight that CLI's group. */
	const modelSubShown = $derived(shownModelsSub(modelsSub, cliKnown ? cliTabs.map((a) => a.id) : null));
	/** Deep-link target (`acp:<agent>`) paired with its request seq so re-issuing the same link re-highlights it. */
	// svelte-ignore state_referenced_locally
	let focusAgent = $state<{ agent: string; seq: number } | null>(
		initial.tab === "models" && initial.sub?.startsWith("acp:") ? { agent: initial.sub.slice(4), seq: app.settingsSeq } : null,
	);
	const cliFaultTotal = $derived(server ? app.cliFaultsOf(server.id).length : 0);
	const pickModelTop = (v: "defaults" | "pisdk" | "api" | "acp") => {
		focusAgent = null;
		modelsSub = v;
	};
	/** Asked again while Settings is open (the connection dialog's link to one CLI's accounts). */
	// svelte-ignore state_referenced_locally
	let seenSeq = app.settingsSeq;
	$effect(() => {
		const seq = app.settingsSeq;
		if (seq === seenSeq) return;
		seenSeq = seq;
		const want = resolveSettingsTab(untrack(() => app.settingsTab));
		untrack(() => {
			const focus = app.settingsFocus;
			const target = app.settingsServer;
			if (target && target !== "new" && app.servers.some((s) => s.id === target)) showServer(target);
			if (want.tab === "models" && isModelsSub(want.sub)) {
				modelsSub = want.sub;
				focusAgent = want.sub.startsWith("acp:") ? { agent: want.sub.slice(4), seq } : null;
			} else {
				focusAgent = null;
			}
			if (want.tab === "general") generalSub = deviceSection(want.sub);
			if (want.tab === "info") infoSub = want.sub === "devices" ? "devices" : "info";
			if (want.tab === "tools") toolsSub = want.sub === "guard" ? "guard" : "tools";
			if (want.tab === "sessions") sessionsSub = want.sub === "templates" || want.sub === "voice" ? want.sub : "sessions";
			go(want.tab);
			app.settingsFocus = focus;
			query = "";
			previousSearch = null;
			step = "detail";
		});
	});
	/**
	 * The shown server does not answer: its sections are off, only "정보" stays so the address or token can be fixed.
	 * The section it left is kept and comes back once the server answers again: a phone that went to the browser to sign
	 * in reconnects on return, and the sign-in must not land on another section.
	 */
	let parked: string | null = null;
	$effect(() => {
		const next = offlineTab({ tab, parked, online: serverOnline });
		parked = next.parked;
		if (next.tab === tab) return;
		if (next.tab === "info") extId = null;
		trail.skip();
		tab = next.tab;
	});


	/* ---------- search: settings sections and shortcuts in one list ---------- */
	let query = $state("");
	let backupSub = $state<"backup" | "transfer">("backup");
	let imported = $state.raw<BackupImport | null>(null);
	function openBackup(result: BackupImport | null) {
		if (tab !== "backup") return;
		imported = result;
		if (result) backupSub = result.kind;
	}
	function pickBackup(v: "backup" | "transfer") {
		imported = null;
		backupSub = v;
	}
	let previousSearch = $state<{ query: string; key: string } | null>(null);
	let searchBar = $state<HTMLElement>();
	let searchWidth = $state(0);
	const resultsId = $props.id();
	let selection = $state<{ query: string; key: string } | null>(null);
	const hitId = (h: Hit) => `${resultsId}-${encodeURIComponent(h.key)}`;
	function searchKeys(e: KeyboardEvent) {
		if (!active || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
		if (e.key === "Enter") {
			e.preventDefault();
			pick(active);
		} else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
			e.preventDefault();
			const next = nextSearchHit(hits, active.key, e.key === "ArrowDown" ? 1 : -1);
			if (!next) return;
			selection = { query, key: next.key };
			document.getElementById(hitId(next))?.scrollIntoView({ block: "nearest" });
		}
	}
	async function returnToSearch() {
		const prev = previousSearch;
		if (!prev) return;
		searchJump = null;
		step = "list";
		query = prev.query;
		selection = prev;
		previousSearch = null;
		await tick();
		searchBar?.querySelector("input")?.focus();
		if (active) document.getElementById(hitId(active))?.scrollIntoView({ block: "nearest" });
	}
	/** Filter handed to the shortcut list when a shortcut result is opened. */
	let keyFilter = $state("");
	const words = $derived(queryWords(query));
	// A scrolled pane shares its scroller with search. Keep the first hit visible on a new query.
	$effect(() => {
		if (words.length && selection?.query !== query) layout?.querySelector(".body")?.scrollTo(0, 0);
	});
	const hits = $derived(
		searchSettings(words, {
			hasServer: !!server,
			serverOnline,
			device,
			tools: server ? app.links[server.id]?.toolsInfo : null,
			shortcuts: ACTIONS.map((a) => {
				const combo = shownBinding(a.id, app.prefs.bindings, app.prefs.sendKey);
				return { id: a.id, label: a.label, hint: a.hint, combo, shown: formatCombo(combo) };
			}),
		}),
	);
	const active = $derived((selection?.query === query && hits.find(h => h.key === selection?.key)) || hits[0]);
	/** Choose the sub-tab of a section (its first one when `sub` names none). */
	function showSub(of: string, sub: string | undefined) {
		if (of === "general") {
			generalSub = deviceSection(sub);
		} else if (of === "backup") {
			pickBackup(sub === "transfer" ? "transfer" : "backup");
		} else if (of === "info") {
			infoSub = sub === "devices" ? "devices" : "info";
		} else if (of === "tools") {
			toolsSub = sub === "guard" ? "guard" : "tools";
		} else if (of === "models") {
			modelsSub = isModelsSub(sub) ? sub : "defaults";
			focusAgent = null;
		} else if (of === "sessions") {
			sessionsSub = sub === "templates" || sub === "voice" ? sub : "sessions";
		}
	}
	async function pick(h: Hit) {
		previousSearch = { query, key: h.key };
		if (h.target.keyFilter !== undefined) keyFilter = h.target.keyFilter;
		showSub(h.target.tab, h.target.sub);
		go(h.target.tab);
		step = "detail";
		query = "";
		// a tool lands on its switch; any other setting (not a section or a shortcut) on the row or group its label names
		const focus: SettingsFocus | null = h.target.tool ? { kind: "tool", name: h.target.tool } : h.key.startsWith("item:") ? { kind: "label", text: h.title } : null;
		searchJump = focus ? { focus, tab: h.target.tab, serverId: server?.id ?? null } : null;
		await tick();
		layout?.closest(".modal")?.querySelector<HTMLButtonElement>("[data-detail-start], [data-return-search], [data-back]")?.focus({ preventScroll: true });
	}

	/** From the server's voice pane to the device-only voice row in 입력 (same jump as a search hit). */
	function openVoiceDevice() {
		generalSub = "input";
		go("general");
		searchJump = { focus: { kind: "label", text: t("녹음 중 미디어 소리 줄이기") }, tab: "general", serverId: server?.id ?? null };
	}

	/** The row a search result points at, brought into view once its section (and the list in it) is shown. */
	let searchJump = $state<{ focus: SettingsFocus; tab: SettingsTabId; serverId: string | null } | null>(null);
	$effect(() => {
		const jump = searchJump;
		if (!jump) return;
		const root = layout;
		if (!root || tab !== jump.tab || listing || (server?.id ?? null) !== jump.serverId || words.length || (jump.focus.kind === "tool" && toolsSub !== "tools")) {
			searchJump = null;
			return;
		}
		let canceled = false;
		const stop = watchTarget(root, jump.focus, (el) => {
			void afterMotion(root).then(() => {
				if (canceled || searchJump !== jump) return;
				if (el?.isConnected) {
					const control = el.querySelector<HTMLElement>('[role="switch"]') ?? (el.hasAttribute("tabindex") ? el : null);
					if (jump.focus.kind === "tool") control?.focus({ preventScroll: true });
					flash(el);
				}
				searchJump = null;
			});
		});
		return () => { canceled = true; stop(); };
	});

	/**
	 * Back walks through the sections, sub-tabs, servers, extension pages and search results shown before, then closes the
	 * window. A phone's list of sections is the bottom of its own steps (`back` below), so the trail starts anew from it.
	 */
	type Found = { query: string; key: string };
	type Place = { sid: string | null; tab: string; sub: string; extId: string | null; search: Found | null; from: Found | null };
	const sub = $derived(
		tab === "general" ? generalSub
		: tab === "backup" ? backupSub
		: tab === "info" ? infoSub
		: tab === "tools" ? toolsSub
		: tab === "sessions" ? sessionsSub
		: tab === "models" ? (modelsSub.startsWith("acp:") ? "acp" : modelsSub)
		: "",
	);
	const trail = backTrail<Place>({
		place: () => (listing ? null : { sid, tab, sub, extId, search: words.length ? { query, key: active?.key ?? "" } : null, from: previousSearch }),
		key: (p) => (p.search ? "search" : JSON.stringify([p.sid, p.tab, p.sub, p.extId])),
		up: (a, b) =>
			a.search ? !b.from // the search was cleared, not followed
			: b.search ? !!a.from // back to the results this page came from
			: !!a.extId && !b.extId && a.tab === b.tab && a.sid === b.sid,
		restore: (p) => {
			dropFocus();
			searchJump = null;
			sid = p.sid;
			if (p.tab !== tab) {
				imported = null;
				dir = tabs.findIndex((x) => x.id === p.tab) > tabs.findIndex((x) => x.id === tab) ? 1 : -1;
				tab = p.tab;
			}
			if (p.sub !== sub) showSub(p.tab, p.sub);
			extId = p.extId;
			previousSearch = p.search ?? p.from;
			if (p.search) void returnToSearch();
			else query = "";
		},
	});
	/** Phone: a section page is a step too: back (arrow, hardware or browser) leaves an open extension, then the section, then the window. */
	function back() {
		if (previousSearch && !extId) { void returnToSearch(); return; }
		const next = phoneBack({ step, extId });
		step = next.step;
		extId = next.extId;
	}
	$effect(() => {
		if (!detailPhone) return;
		return backLayer({ onclose: back });
	});

	const close = () => (app.settingsOpen = false);
	const comeBack = app.ui.settingsReturn;
	backSteps(() => (comeBack ? 1 : 0), () => {
		close();
		comeBack?.();
	});
</script>

{#snippet search()}
	<div class="searchbar" bind:this={searchBar} bind:clientWidth={searchWidth}>
		<SearchField label={t("설정·단축키 검색")} placeholder={searchWidth && searchWidth < 288 ? t("검색") : undefined} bind:value={query} role="combobox" aria-autocomplete="list"
			aria-expanded={!!words.length} aria-controls={words.length ? resultsId : undefined}
			aria-activedescendant={active ? hitId(active) : undefined} onkeydown={searchKeys} />
	</div>
{/snippet}

{#snippet serverPicker(inPane = false)}
	<div class="srvbar" class:aligned={!inPane && chips.length > 1}>
		{#if !chips.length}
			<Button variant="ghost" size="sm" onclick={() => (app.serverForm = "new")}><Icon name="plus" /> {t("서버 추가")}</Button>
		{:else}
			{#if chips.length > 1}
				<div class="target" class:external={server && !server.local}>
					<Select size="sm" centered={!inPane} centerMenu={!inPane} label={t("설정 범위")} value={server?.id ?? ""} onchange={showServer}
						indicator={attention ? { tone: app.issueCount(attention.id) ? "danger" : "ok", label: `${app.serverLabel(attention)} · ${serverHint(attention.id)}` } : undefined}
						leadingIcon={scopeIcon} options={serverOptions} />
				</div>
			{:else if server}
				<span class="srvname" data-tip={app.serverLabel(server)}>{app.serverLabel(server)}</span>
			{/if}
			<IconButton icon="plus" size="sm" label={t("서버 추가")} tip onclick={() => (app.serverForm = "new")} />
		{/if}
	</div>
{/snippet}

<Modal onlistheading={(page) => (listHeading = page)} listInHeader={detailPhone} closeShortcut="settings" onclose={close} label={t("설정")} width="min(var(--modal-w-2xl), 960px)" height="calc(700px * var(--modal-h-scale))" maxHeight="700px" gutter="48px" safeArea>
	<ModalHeader detail={detailPhone ? listHeading : null} title={detailPhone ? title : t("설정")} onclose={close} onback={detailPhone ? back : undefined}>
		{#snippet actions()}
			{#if server && chips.length > 1 && current.server && !listing && !words.length}
				{@const name = app.serverLabel(server)}
				<span class="scope">
					<Badge tone={server.local ? "neutral" : "info"} title={t("설정 대상: {name}", { name })}>
						<Icon name={scopeIcon} /><span class="scope-name">{name}</span>
					</Badge>
				</span>
			{/if}
			{#if !viewport.phone}{@render search()}{/if}
		{/snippet}
	</ModalHeader>
	{#if viewport.phone && !detailPhone}
		<div class="phone-search">{@render search()}</div>
	{/if}

	<div class="layout" class:strip bind:clientWidth={layoutWidth} class:phone={viewport.phone} class:single={detailPhone || !!words.length} bind:this={layout}>
		{#if !detailPhone && !words.length}
		<SettingsNav bind:tab bind:extId bind:dir bind:installFor bind:generalSub {serverPicker} {server} {serverOnline} phone={viewport.phone} {strip} {touch} onopen={() => { step = "detail"; previousSearch = null; query = ""; }} />
		{/if}

		{#if !listing || words.length}
		<div class="body editor-scroll">
			{#if words.length}
				<div class="pane" role="region" aria-label={t("검색 결과")} in:fadeIn>
					{#if chips.length > 1}{@render serverPicker(true)}{/if}
					<SearchHits {hits} {resultsId} {hitId} activeKey={active?.key} onpick={pick} />
				</div>
			{:else}
			<!-- Switching server on the same section must not replay the pane fade (it blanked the content for a moment = flicker);
			     ServerForm is keyed by server id below and swaps in place. Only the extensions list reads the server from a prop. -->
			{#key tab === "general" ? generalSub : tab + (tab === "srvext" ? (server?.id ?? "") : "")}
			<div class="pane" role="tabpanel" in:paneIn={{ x: dir * 18 }}>
			{#if !listHeading && !detailPhone}
				<div class="phead" class:from-search={!!previousSearch}>
					{#if previousSearch}<IconButton icon="chevron-left" size="sm" label={t("검색 결과로 돌아가기")} tip data-return-search onclick={returnToSearch} />{/if}
					<h3>{title}</h3>
					{#if !previousSearch && tab !== "general" && current.sub}<p>{t(current.sub)}</p>{/if}
				</div>
			{/if}
			{#if tab === "srvext"}
				<Extensions serverId={server?.id ?? null} bind:selected={extId} bind:marketFor bind:installFor />
			{:else if tab === "backup"}
				<div class="subtabs">
					<Segmented tabs variant="underline" label={t("백업 형식")} value={backupSub} onchange={pickBackup}
						options={[{ id: "backup" as const, label: t("항목별 백업") }, { id: "transfer" as const, label: t("기기 설정 이전") }]} />
				</div>
				{#if backupSub === "transfer"}<section class="set-group"><SettingsTransfer {imported} onimport={openBackup} /></section>
				{:else}<Backup {imported} onimport={openBackup} />{/if}
			{:else if tab === "schedules" && server}
				{#key server.id}<SchedulesPane serverId={server.id} />{/key}
			{:else if tab === "keys"}
				<Shortcuts bind:filter={keyFilter} />
			{:else if tab === "general"}
				<GeneralPane {device} section={generalSub} />
			{:else if tab === "info" && server}
				{#if serverOnline}
					<div class="subtabs">
						<Segmented
							tabs
							variant="underline"
							label={t("서버 세부 구역")}
							value={infoSub}
							onchange={(v) => (infoSub = v)}
							options={[{ id: "info" as const, label: t("연결 정보") }, { id: "devices" as const, label: t("접속 기기") }]}
						/>
					</div>
				{/if}
				{#key `${server.id}:${infoSub}`}
					<ServerForm target={server.id} embedded section={serverOnline ? infoSub : "info"} />
				{/key}
			{:else if tab === "tools" && server}
				<div class="subtabs">
					<Segmented
						tabs
						variant="underline"
						label={t("에이전트 세부 구역")}
						value={toolsSub}
						onchange={(v) => (toolsSub = v)}
						options={[{ id: "tools" as const, label: t("도구 · 위임") }, { id: "guard" as const, label: t("명령 보호") }]}
					/>
				</div>
				{#if toolsSub === "guard"}
					{#key server.id}<GuardPane serverId={server.id} />{/key}
				{:else}
					{#key server.id}<ServerForm target={server.id} embedded section="tools" />{/key}
				{/if}
			{:else if tab === "sessions" && server}
				{#if !listHeading}
					<div class="subtabs">
						<Segmented
							tabs
							variant="underline"
							label={t("대화 세부 구역")}
							value={sessionsSub}
							onchange={(v) => (sessionsSub = v)}
							options={[
								{ id: "sessions" as const, label: t("기본 설정") },
								{ id: "templates" as const, label: t("프롬프트 템플릿") },
								{ id: "voice" as const, label: t("음성 입력") },
							]}
						/>
					</div>
				{/if}
				{#if sessionsSub === "templates"}
					{#key server.id}<TemplatesPane serverId={server.id} />{/key}
				{:else if sessionsSub === "voice"}
					{#key server.id}<VoicePane serverId={server.id} ondevice={showVoiceDucking(device) ? openVoiceDevice : undefined} />{/key}
				{:else}
					{#key server.id}<ServerForm target={server.id} embedded section="sessions" />{/key}
				{/if}
			{:else if tab === "models" && server}
				<div class="subtabs">
					<Segmented
						tabs
						variant="underline"
						label={t("모델 세부 구역")}
						value={modelSubShown}
						onchange={pickModelTop}
						options={[{ id: "defaults" as const, label: t("기본 모델") }, { id: "api" as const, label: "API" }, ...(cliKnown && !cliTabs.length ? [] : [{ id: "acp" as const, label: "CLI" }]), { id: "pisdk" as const, label: "PI SDK" }]}
					>
						{#snippet option({ id, label })}
							{@const broken = id === "acp" ? cliFaultTotal : id === "defaults" && server ? app.problemsOf(server.id).length : 0}
							<span class="subopt">{label}{#if broken}<Pin tone="danger" size="sm" label={id === "defaults" ? t("설정 문제 {n}", { n: broken }) : t("{name} 연결 오류 {n}", { name: label, n: broken })} />{/if}</span>
						{/snippet}
					</Segmented>
				</div>
				{#if modelSubShown === "api" && (modelsSub === "acp" || modelsSub.startsWith("acp:"))}
					<Notice tone="warn">{t("이 서버에는 사용할 수 있는 CLI가 없어 API 연결을 표시합니다.")}</Notice>
				{/if}
				{#if modelSubShown === "acp"}
					{#key server.id}<AgentProfilesPane serverId={server.id} {focusAgent} />{/key}
				{:else if modelSubShown === "pisdk"}
					{#key server.id}<PiSdkPane serverId={server.id} />{/key}
				{:else}
					{#key `${server.id}:${modelSubShown}`}<ServerForm target={server.id} embedded section="models" modelsPart={modelSubShown === "defaults" ? "defaults" : "connections"} />{/key}
				{/if}
			{:else if current.server && server}
				{#key server.id}<ServerForm target={server.id} embedded section={current.id as "models" | "mcp"} only={current.id === "mcp" && extId?.startsWith("mcp:") ? extId.slice(4) : null} onselectmcp={(name) => (extId = name ? `mcp:${name}` : null)} />{/key}
			{/if}
			</div>
			{/key}
			{/if}
		</div>
		{/if}
	</div>
</Modal>

<style>
	.scope {
		display: flex;
		max-width: clamp(80px, var(--vw) / 2 - 248px, 200px); /* reserve the title and search field on narrow tablets */
		margin-right: 8px;
	}
	.scope-name {
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.searchbar {
		/* Leave the translated title a full line, including when a server badge is present. */
		width: min(440px, var(--vw) / 2, max(88px, var(--vw) - 256px));
		margin-right: 8px;
	}
	.scope + .searchbar { width: min(440px, var(--vw) / 2, max(76px, var(--vw) - 336px)); }
	@media (max-width: 600px) {
		/* Match the scrollport, including classic scrollbar space, before results arrive. */
		.phone-search {
			flex: none;
			overflow: hidden;
			scrollbar-gutter: stable;
			padding-block: 4px;
			margin-block: -4px; /* keep the focus bleed inside the original header spacing */
		}
		.scope { max-width: calc(var(--vw) * 0.32); margin-right: 0; }
		.searchbar {
			width: auto;
			margin: 0 var(--dlg-px) var(--dlg-foot-t);
		}
	}
	@media (pointer: coarse) {
		.phone-search :global(input) { min-height: 44px; }
	}
	.srvbar {
		display: flex;
		align-items: center;
		gap: 8px;
		min-width: 0;
	}
	.pane > .srvbar { width: min(100%, 240px); }
	/* Start at the section icons; put the add glyph on the phone rows’ chevron axis. */
	.srvbar.aligned { padding-inline: 12px 4px; }
	.target.external { --sel-icon: var(--info); }
	.subopt { position: relative; --pin-ring: var(--bg); }
	.target, .srvname { flex: 1; min-width: 0; }
	.srvname {
		line-height: 20px;
		padding-left: 12px;
		font-size: var(--fs-xs);
		font-weight: 600;
		color: var(--text-dim);
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.layout {
		flex: 1;
		min-height: 0;
		display: grid;
		grid-template-columns: 220px minmax(0, 1fr);
		border-top: 1px solid var(--border);
	}
	/* the pane's one-line summary sits beside its title, wrapping under it only when it does not fit */
	.phead {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 4px 12px;
	}
	.phead.from-search {
		gap: 4px;
		margin-left: -8px; /* centre the 16px glyph of the 32px Back button on the gutter */
	}
	/* whole-pixel line boxes: the body's 1.55 made the head 27.89px and every row under it sat on a fractional y */
	.phead h3 {
		margin: 0;
		font-size: var(--fs-xl);
		line-height: 28px;
	}
	.phead p {
		margin: 0;
		font-size: var(--fs-sm);
		line-height: 20px;
		color: var(--text-faint);
	}
	.body {
		min-width: 0;
		padding: var(--dlg-body-t) var(--dlg-px) var(--dlg-body-b);
		overflow-y: auto;
		scrollbar-gutter: stable; /* Short, loading and tall panes must give the tab labels the same width. */
		overflow-x: clip; /* the incoming pane starts a few px to the side */
		scroll-padding-block: 12px; /* Tab scrolls the focused control in with its focus ring, not flush with the edge */
	}
	.pane:has(> :global(.schedule-editor)) { min-height: 100%; }
	.pane {
		display: flex;
		flex-direction: column;
		gap: var(--dlg-gap);
		/* fills the body; the dialog itself stops at 960px (680px of content) instead of growing with the big-screen 2xl width, which only added blank room */
	}
	.layout.strip {
		grid-template-columns: minmax(0, 1fr);
		grid-template-rows: auto minmax(0, 1fr);
	}
	.layout.strip .phead:not(.from-search) {
		display: none;
	}
	.layout.phone,
	.layout.single {
		grid-template-columns: minmax(0, 1fr);
		grid-template-rows: minmax(0, 1fr);
	}
</style>
