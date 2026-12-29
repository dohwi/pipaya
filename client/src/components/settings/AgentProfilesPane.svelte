<script lang="ts">
	import { tick, untrack } from "svelte";
	import { accountUsage, usageFeedOf } from "../../lib/account-limit-view.svelte";
	import AcpCliSettingsSheet from "../models/AcpCliSettingsSheet.svelte";
	import AcpModelSheet from "../models/AcpModelSheet.svelte";
	import AcpNetworkSheet from "../models/AcpNetworkSheet.svelte";
	import EndpointDefaultField from "../models/EndpointDefaultField.svelte";
	import ModelLogo from "../models/ModelLogo.svelte";
	import Accordion from "../ui/Accordion.svelte";
	import Badge from "../ui/Badge.svelte";
	import InlineFacts from "../ui/InlineFacts.svelte";
	import Button from "../ui/Button.svelte";
	import ConfirmButton from "../ui/ConfirmButton.svelte";
	import DialogBody from "../ui/DialogBody.svelte";
	import EmptyState from "../ui/EmptyState.svelte";
	import ExtrasIntro from "../ui/ExtrasIntro.svelte";
	import Icon from "../ui/Icon.svelte";
	import IconButton from "../ui/IconButton.svelte";
	import InlineRenameField from "../ui/InlineRenameField.svelte";
	import Modal from "../ui/Modal.svelte";
	import Notice from "../ui/Notice.svelte";
	import Spinner from "../ui/Spinner.svelte";
	import Switch from "../ui/Switch.svelte";
	import { Api, ApiError, errorText } from "../../lib/api";
	import { AcpLoginWatches, type LoginView } from "../../lib/acp-login";
	import { MAX_CONCURRENT, parseLimit } from "../../lib/connection-form";
	import { copyText } from "../../lib/clipboard";
	import { t } from "../../lib/i18n";
	import { flash } from "../../lib/settings-focus";
	import { app } from "../../lib/store.svelte";
	import { openExternal } from "../../lib/tauri";
	import { ProfileLoadOrder, profileLogin, capsFor, groupProfilesByAgent, pendingProfile, planLabel, profileInput as inputOf, swapProfileInAgent, withModelOptions, withModelShown, type AcpAgentInfo } from "../../lib/acp-profiles";
	import { tierLabel } from "../../lib/service-tier";
	import type { AcpCompactionPatch, AcpFailoverEntry, AcpModelCaps, AcpModelOptions, AcpProfile, AcpProfileInput, AcpProfilesInfo } from "../../lib/types";

	/**
	 * Every official agent CLI's accounts on a server, managed in one place (the server names the CLIs: the app carries no
	 * product names). Adding an account asks which CLI to add; accounts are grouped by CLI so per-CLI priority (model
	 * picker order and automatic switching order) stays clear, and each CLI's shared settings (automatic switching and
	 * context compaction) open from its group header.
	 *
	 * Laid out like the API tab's connections: one bordered section ("계정", refresh-all on its header) holding grouped
	 * account cards, the model switches folded away under each card, and a dashed "+ 계정 추가" button at the bottom.
	 */
	let { serverId, focusAgent = null }: { serverId: string; focusAgent?: { agent: string; seq: number } | null } = $props();

	let root = $state<HTMLElement>();
	let list = $state<{ id: string; data: AcpProfilesInfo } | null>(null);
	let error = $state("");
	/** Error inside an open modal sheet (kept apart from pane load/login errors so neither leaks into the other). */
	let sheetError = $state("");
	let busy = $state(false);
	/** True while the "choose which CLI to add" sheet is open. */
	let picking = $state(false);
	/** The CLI whose shared settings sheet (failover + compaction) is open. */
	let cliSettings = $state<string | null>(null);
	/** A CLI asked for via deep link (`acp:<agent>`) that has no accounts yet: offers a one-click add prompt. */
	let missingFocusAgent = $state<string | null>(null);
	/** The account whose name is being edited, and the draft. */
	let renaming = $state<{ id: string; value: string } | null>(null);
	const loadOrder = new ProfileLoadOrder();
	let watches = $state.raw<AcpLoginWatches | null>(null);
	let loginViews = $state<Record<string, LoginView>>({});
	let codes = $state<Record<string, string>>({});

	const apiOf = (id: string) => {
		const s = app.servers.find((x) => x.id === id);
		return s ? new Api({ baseUrl: s.baseUrl, token: s.token }) : null;
	};

	/** Applies a mutation's returned profile list and invalidates any earlier in-flight background read. */
	function applyList(id: string, data: AcpProfilesInfo) {
		loadOrder.invalidate();
		list = { id, data };
	}

	/** Refresh/check/install can overlap deleting an account. Never restore their older snapshots after a save. */
	async function applyRefresh(result: Promise<AcpProfilesInfo>) {
		const mine = loadOrder.current;
		const data = await result;
		if (loadOrder.acceptRead(mine)) applyList(serverId, data);
	}

	$effect(() => {
		void app.configTick;
		const id = serverId;
		const mine = loadOrder.startRead();
		error = "";
		apiOf(id)
			?.acpProfiles()
			.then((data) => {
				if (loadOrder.acceptRead(mine)) list = { id, data };
			})
			.catch((e) => {
				if (loadOrder.acceptRead(mine)) error = e instanceof ApiError && e.status === 404 ? t("CLI 계정을 관리하려면 서버를 업데이트하세요.") : errorText(e);
			});
		return () => loadOrder.invalidate();
	});

	const info = $derived(list && list.id === serverId ? list.data : null);
	const agents = $derived(info?.agents ?? []);
	const agentById = $derived(new Map(agents.map((a) => [a.id, a])));
	const agentNameOf = (id: string) => agentById.get(id)?.name ?? id;
	/** Every account of every CLI, in saved order. */
	const all = $derived(info?.profiles.map(pendingProfile) ?? null);
	const groups = $derived(all ? groupProfilesByAgent(agents, all) : []);
	const hasEnabled = $derived(!!all?.some((p) => p.enabled));
	const usage = accountUsage(() => hasEnabled ? apiOf(serverId) : null);

	const hasCliSettings = (a: AcpAgentInfo) => Boolean(info?.failover?.[a.id] || (a.compaction && info?.compaction?.[a.id]));
	const cliSettingsAgent = $derived(cliSettings ? agents.find((a) => a.id === cliSettings) : undefined);
	const cliSettingsSwitchable = $derived(
		cliSettings ? (all ?? []).filter((p) => p.agent === cliSettings && p.enabled && p.autoSwitch !== false && !p.setup.pending).length : 0,
	);

	// Deep links (`acp:<agent>`, e.g. from a fault notice or ConnectModal) highlight that CLI's group once loaded,
	// or offer a one-click prompt when that CLI has no accounts yet.
	let handledFocusKey: string | null = null;
	$effect(() => {
		const target = focusAgent;
		if (!target) {
			handledFocusKey = null;
			missingFocusAgent = null;
			return;
		}
		if (!info || !root) return;
		const key = `${target.seq}:${target.agent}`;
		if (handledFocusKey === key) return;
		handledFocusKey = key;
		const el = root.querySelector<HTMLElement>(`[data-agent="${CSS.escape(target.agent)}"]`);
		if (el) {
			missingFocusAgent = null;
			el.scrollIntoView({ block: "nearest" });
			flash(el);
		} else if (agentById.has(target.agent)) {
			missingFocusAgent = target.agent;
		} else {
			missingFocusAgent = null;
		}
	});

	$effect(() => {
		const api = apiOf(serverId);
		loginViews = {};
		managing = {};
		codes = {};
		if (!api) { watches = null; return; }
		const mounted = new AcpLoginWatches(api, (id, view) => {
			if (!view?.state?.needsCode || loginViews[id]?.state?.id !== view.state.id) delete codes[id];
			if (view) loginViews[id] = view;
			else delete loginViews[id];
		}, (state) => {
			app.configTick++;
			if (state.status === "done") {
				void usageFeedOf(api).fetch();
				app.toast(t("로그인됨"), "ok");
			}
		}, (err) => { error = errorText(err); });
		watches = mounted;
		return () => mounted.close();
	});
	$effect(() => {
		const controller = watches;
		const profiles = all;
		if (profiles) untrack(() => controller?.sync(profiles));
	});

	/** An account by its name (its email once signed in), never its internal id. */
	const labelOf = (id: string) => {
		const hit = all?.find((x) => x.id === id);
		return hit?.label?.trim() || (hit ? agentNameOf(hit.agent) : "");
	};
	/**
	 * The account this one repeats: one signed in as the same account that was added before it. The email is the account,
	 * so the later one is the extra (pickers call it "me@x.com (2)" until it is removed); the first one keeps quiet.
	 */
	const repeatOf = (p: AcpProfile): string | undefined => {
		const order = all?.filter((x) => !x.setup.pending).map((x) => x.id) ?? [];
		const at = order.indexOf(p.id);
		return p.sameAccountAs.find((id) => order.indexOf(id) >= 0 && order.indexOf(id) < at);
	};
	/** The line under the name: account, organization and plan. Never repeat an email used as the label. */
	function accountLine(p: AcpProfile): string {
		const parts = p.account
			? [p.label === p.account.email ? "" : p.account.email, p.account.organization ?? "", planLabel(p.account.plan)]
			: [];
		return parts.filter(Boolean).join(" · ");
	}

	async function save(next: AcpProfileInput[], toSheet = false): Promise<boolean> {
		const id = serverId;
		const a = apiOf(id);
		if (!a || busy) return false;
		busy = true;
		if (toSheet) sheetError = "";
		else error = "";
		try {
			applyList(id, await a.setAcpProfiles(next, all?.map((p) => p.id)));
			return true;
		} catch (e) {
			// made from an old list: show the current one, so the next try starts from it
			if (e instanceof ApiError && e.data?.reason === "profiles_changed") {
				const now = await a.acpProfiles().catch(() => null);
				if (id !== serverId) return false;
				if (now) applyList(id, now);
				// a toast: a reload clears `error`, and the sheet closes when its account is the one that went
				app.toast(errorText(e), "error");
				if (network && !networkProfile) closeNetwork();
				if (sheet && !sheetProfile) closeModelSheet();
				return false;
			}
			if (toSheet) sheetError = errorText(e);
			else error = errorText(e);
			return false;
		} finally {
			busy = false;
		}
	}

	function startAdd() {
		if (busy || !agents.length) return;
		if (agents.length === 1) void add(agents[0]!.id);
		else picking = true;
	}

	/**
	 * Like a new chat: the server keeps one account per CLI waiting for its first sign-in and hands it back while it waits,
	 * so tapping again resumes that sign-in instead of adding another. Nobody signing in for five minutes removes it again.
	 * Signing in names it after the account (its email). The sign-in starts at once when the CLI is there (the server
	 * installs a missing one first).
	 */
	async function add(agentId: string) {
		const a = apiOf(serverId);
		if (!all || !a || busy) return;
		busy = true;
		error = "";
		const target = serverId;
		const controller = watches;
		try {
			const { added, ...data } = await a.addAcpProfile(agentId);
			if (target !== serverId || controller !== watches) return;
			applyList(target, data);
			const made = data.profiles.find((p) => p.id === added);
			if (made?.enabled && made.agent === agentId && !made.setup.manual && !made.setup.login) {
				if (made.setup.installing) controller?.afterInstall(added, agentId);
				else if (made.setup.installed) void controller?.start(added);
			}
			void tick().then(() => {
				root?.querySelector<HTMLElement>(`[data-profile="${CSS.escape(added)}"]`)?.scrollIntoView({ block: "nearest" });
			});
		} catch (e) {
			if (target !== serverId || controller !== watches) return;
			// Only the server can tell whether a seemingly free id still has a login folder.
			error = e instanceof ApiError && e.status === 404 ? t("CLI 계정을 관리하려면 서버를 업데이트하세요.") : errorText(e);
		} finally {
			busy = false;
		}
	}

	/** One CLI's automatic switching; the answer is the whole list again. */
	async function saveFailover(agentId: string, change: Partial<AcpFailoverEntry>) {
		const a = apiOf(serverId);
		if (!a || busy) return;
		busy = true;
		sheetError = "";
		try {
			applyList(serverId, await a.setAcpFailover({ [agentId]: change }));
		} catch (e) {
			sheetError = errorText(e);
		} finally {
			busy = false;
		}
	}

	/** "자동 전환에 다시 포함": an account marked as spent takes part in switching again now. */
	async function clearSpent(p: AcpProfile) {
		const a = apiOf(serverId);
		if (!a) return;
		error = "";
		try {
			await applyRefresh(a.clearAcpSpent(p.id));
		} catch (e) {
			error = errorText(e);
		}
	}

	/** When a spent account is tried again, as a local clock time (today) or a date and time. */
	function untilLabel(at: number): string {
		const d = new Date(at);
		const sameDay = d.toDateString() === new Date().toDateString();
		return sameDay ? d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }) : d.toLocaleString(undefined, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
	}

	function openCliSettings(agentId: string) {
		sheetError = "";
		cliSettings = agentId;
	}
	function closeCliSettings() {
		sheetError = "";
		cliSettings = null;
	}

	/** The account whose network sheet is open. */
	let network = $state<string | null>(null);
	const networkProfile = $derived(network ? all?.find((p) => p.id === network) : undefined);
	function openNetwork(profileId: string) {
		sheetError = "";
		network = profileId;
	}
	function closeNetwork() {
		sheetError = "";
		network = null;
	}
	async function saveNetwork(next: { proxy: string; autoSwitch: boolean }) {
		const p = networkProfile;
		if (!p) return;
		if (await edit(p, { proxy: next.proxy, autoSwitch: next.autoSwitch }, true)) closeNetwork();
	}
	async function checkProxy(proxy: string) {
		const a = apiOf(serverId);
		if (!a || !networkProfile) throw new Error(t("서버에 연결되어 있지 않습니다"));
		return a.checkAcpProxy(networkProfile.id, proxy);
	}

	/** One CLI's compaction settings (every account of it); the answer is the whole list again. */
	async function saveCompaction(patch: AcpCompactionPatch): Promise<boolean> {
		const a = apiOf(serverId);
		if (!a || busy) return false;
		busy = true;
		sheetError = "";
		try {
			applyList(serverId, await a.setAcpCompaction(patch));
			return true;
		} catch (e) {
			sheetError = errorText(e);
			return false;
		} finally {
			busy = false;
		}
	}

	/** One account changed: every account is sent (a key set to undefined, like a cleared proxy, is left out). */
	const edit = (p: AcpProfile, change: Partial<AcpProfileInput>, toSheet = false) =>
		all && save(all.map((x) => (x.id === p.id ? withoutUnset({ ...inputOf(x), ...change }) : inputOf(x))), toSheet);
	const withoutUnset = (o: AcpProfileInput): AcpProfileInput => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as unknown as AcpProfileInput;
	const toggle = (p: AcpProfile, on: boolean) => edit(p, { enabled: on });
	const remove = (p: AcpProfile) => all && save(all.filter((x) => x.id !== p.id).map(inputOf));

	let limits = $state<Record<string, string>>({});
	async function saveLimit(p: AcpProfile) {
		const key = `${serverId}:${p.id}`;
		const draft = limits[key];
		if (draft === undefined) return;
		const maxConcurrent = parseLimit(draft);
		if (maxConcurrent !== null && maxConcurrent !== p.maxConcurrent && await edit(p, { maxConcurrent })) delete limits[key];
	}

	async function commitRename() {
		const r = renaming;
		const p = r && all?.find((x) => x.id === r.id);
		renaming = null;
		if (!p || !r) return;
		const label = r.value.trim();
		// a name of one's own stops following the account; the account's own email as the name keeps following it
		if (label && label !== p.label) await edit(p, { label, autoLabel: label === p.account?.email });
	}
	/** Back to the account's email as the name. */
	const followAccount = (p: AcpProfile) => edit(p, { label: p.account?.email ?? p.label, autoLabel: true });

	const showModel = (p: AcpProfile, value: string, on: boolean) => edit(p, { hiddenModels: withModelShown(p.hiddenModels, value, on) });

	/** Drops the strength and speed saved for the account's own entry (no model chosen), which has no row of its own. */
	const clearBaseOptions = (p: AcpProfile) => edit(p, { modelOptions: withModelOptions(p.modelOptions, "default", {}, capsFor(p, p.models.base)) });

	/** The model whose settings sheet is open: its CLI value, name and offer. */
	let sheet = $state<{ profile: string; value: string; cliName: string; description?: string; caps: AcpModelCaps } | null>(null);
	const sheetProfile = $derived(sheet ? all?.find((p) => p.id === sheet!.profile) : undefined);
	function openModelSheet(next: { profile: string; value: string; cliName: string; description?: string; caps: AcpModelCaps }) {
		sheetError = "";
		sheet = next;
	}
	function closeModelSheet() {
		sheetError = "";
		sheet = null;
	}
	async function saveModelOptions(next: AcpModelOptions) {
		const p = sheetProfile;
		if (!p || !sheet) return;
		if (await edit(p, { modelOptions: withModelOptions(p.modelOptions, sheet.value, next, sheet.caps) }, true)) closeModelSheet();
	}
	/** What a model row says it takes: its strengths and fast mode, or that it has neither. */
	const offerLine = (c: AcpModelCaps) => [c.levels.length ? c.levels.join(" · ") : t("강도 없음"), ...(c.fast ? ["fast"] : [])].join(" · ");
	/** The chosen starting strength and speed, when there are any. */
	const choiceLine = (o: AcpModelOptions | undefined) => [o?.defaultThinkingLevel ? t("기본 {level}", { level: o.defaultThinkingLevel }) : "", o?.defaultServiceTier ? tierLabel(o.defaultServiceTier) : ""].filter(Boolean).join(" · ");

	/** Moves an account one place up or down among accounts of the same CLI. */
	function move(p: AcpProfile, by: -1 | 1) {
		if (!all) return;
		const next = swapProfileInAgent(all, p.id, by);
		if (next) void save(next.map(inputOf));
	}

	/** One account's model list and limits, read again now (the limits only when they are shown). */
	async function refreshModels(p: AcpProfile) {
		const a = apiOf(serverId);
		if (!a) return;
		error = "";
		try {
			await applyRefresh(a.refreshAcp(p.id));
		} catch (e) {
			error = errorText(e);
		}
	}

	/** Accounts whose model list is unfolded (folded by default, like a connection's models behind 수정). */
	let managing = $state<Record<string, boolean>>({});
	let modelsOpen = $state<Record<string, boolean>>({});

	/** Every switched-on account of every CLI: model lists and limits read again now (they also refresh on their own). */
	let refreshingAll = $state(false);
	async function refreshAll() {
		const a = apiOf(serverId);
		if (!a || refreshingAll) return;
		refreshingAll = true;
		error = "";
		try {
			await applyRefresh(a.refreshAcp());
			// limits show in the header strip now; asking again here still refreshes what it reads
			await usageFeedOf(a).fetch();
		} catch (e) {
			error = errorText(e);
		} finally {
			refreshingAll = false;
		}
	}

	/** While any CLI installs or reads its models, the list is asked again now and then (the server also says when it is done). */
	const installing = $derived((all ?? []).some((p) => p.setup.installing || p.models.loading));
	$effect(() => {
		if (!installing) return;
		const timer = setInterval(() => app.configTick++, 4000);
		return () => clearInterval(timer);
	});

	/** Profiles whose CLI is being checked again (the fault notice's "다시 시도"). */
	let checking = $state<Record<string, boolean>>({});
	async function check(p: AcpProfile) {
		const a = apiOf(serverId);
		if (!a || checking[p.id]) return;
		checking[p.id] = true;
		error = "";
		try {
			await applyRefresh(a.checkAcpProfile(p.id));
		} catch (e) {
			error = errorText(e);
		} finally {
			checking[p.id] = false;
		}
	}

	let installingAgent = $state<Record<string, boolean>>({});
	async function install(p: AcpProfile) {
		const a = apiOf(serverId);
		const controller = watches;
		if (!a || !controller || installingAgent[p.agent]) return;
		installingAgent[p.agent] = true;
		error = "";
		try {
			const mine = loadOrder.current;
			const data = await a.installAcpTool(p.agent);
			if (controller !== watches) return;
			if (p.setup.pending) controller.afterInstall(p.id, p.agent);
			if (loadOrder.acceptRead(mine)) applyList(serverId, data);
			else app.configTick++;
		} catch (e) {
			if (controller === watches) error = errorText(e);
		} finally {
			delete installingAgent[p.agent];
		}
	}

	async function copy(text: string) {
		const ok = await copyText(text);
		app.toast(ok ? t("복사됨") : t("복사하지 못했습니다"), ok ? "ok" : "error");
	}
</script>

<svelte:document onvisibilitychange={() => { if (document.visibilityState === "visible") watches?.refresh(); }} />

{#snippet manualNote(agent: string)}
	<span class="advisory">
		<Icon name="alert" />
		<span>{t("승인 없이 도구를 실행할 수 있으니 신뢰하는 폴더에서만 사용하세요.")}{#if agent === "pi"}{" "}{t("Pi는 pipaya MCP 도구를 지원하지 않습니다.")}{/if}</span>
	</span>
{/snippet}

{#snippet terminalSetup(command: string, agent: string)}
	<div class="flow">
		<p class="note">{agent === "pi" ? t("서버 터미널에서 명령을 실행하고 /login으로 로그인한 뒤 모델을 새로고치세요. PI SDK와는 별개입니다.") : t("서버 터미널에서 명령을 실행하고 공급자에 로그인한 뒤 모델을 새로고치세요.")}</p>
		<div class="row">
			<Button size="sm" onclick={() => copy(command)}><Icon name="copy" /> {t("설정 명령 복사")}</Button>
		</div>
		<Accordion variant="text">
			{#snippet head()}{t("설정 명령 보기")}{/snippet}
			<code class="setup-command">{command}</code>
		</Accordion>
	</div>
{/snippet}

<div class="body" bind:this={root}>
	<ExtrasIntro
		what={t("서버에 설치된 CLI로 대화합니다. 계정을 추가하면 설치와 로그인 방법을 안내합니다.")}
		how={t("로그인 정보는 계정별로 저장됩니다. 같은 CLI 안에서 위쪽에 있는 계정일수록 모델 선택에 먼저 표시되고, 자동 전환도 이 순서를 따릅니다.")}
	/>
	{#if error}<Notice tone="danger" size="sm">{error}</Notice>{/if}

	{#if !all && !error}
		<EmptyState loading />
	{:else if all}
		<section class="set-group">
			<div class="head">
				<span class="section-label">{t("계정")}</span>
				{#if all.length}<span class="count">{t("{n}개", { n: all.length })}</span>{/if}
				{#if hasEnabled}<Button size="sm" variant="ghost" disabled={refreshingAll} title={t("모델 목록은 몇 시간마다, 잔량은 쓰는 계정이면 몇 분마다 서버가 저절로 갱신합니다.")} onclick={refreshAll}><span class="spinwrap" class:spin={refreshingAll}><Icon name="retry" /></span> {refreshingAll ? t("불러오는 중…") : t("모든 계정 새로고침")}</Button>{/if}
			</div>
			{#if missingFocusAgent && !all.some((p) => p.agent === missingFocusAgent)}
				{@const missingName = agentNameOf(missingFocusAgent)}
				<Notice size="sm">
					{t("{name} 계정이 아직 없습니다.", { name: missingName })}
					{#snippet action()}<Button size="sm" variant="primary" disabled={busy} onclick={() => { const id = missingFocusAgent!; missingFocusAgent = null; void add(id); }}>{t("{name} 계정 추가", { name: missingName })}</Button>{/snippet}
				</Notice>
			{/if}
			{#if groups.length}
			<div class="groups">
				{#each groups as g (g.agent.id)}
					{@const agentFailover = info?.failover?.[g.agent.id]}
					<div class="cgroup" data-agent={g.agent.id}>
						<div class="ghead">
							<span class="gtitle">
								<ModelLogo icon={g.agent.logo ?? g.agent.icon} provider={g.agent.provider} size={16} colored />
								<span class="gname">{g.agent.name}</span>
								<span class="count">{t("{n}개", { n: g.profiles.length })}</span>
							</span>
							{#if agentFailover?.enabled || hasCliSettings(g.agent)}
								<span class="gactions">
									{#if agentFailover?.enabled}<InlineFacts items={[t("자동 전환")]} />{/if}
									{#if hasCliSettings(g.agent)}
										<Button size="sm" variant="ghost" aria-label={t("{name} 설정", { name: g.agent.name })} onclick={() => openCliSettings(g.agent.id)}><Icon name="settings" /> {t("CLI 설정")}</Button>
									{/if}
								</span>
							{/if}
						</div>
						{#if g.profiles.some((p) => p.setup.manual)}
							{@render manualNote(g.agent.id)}
						{/if}
						<ul class="plist" aria-label={g.agent.name}>
							{#each g.profiles as p, i (p.id)}
								{@const request = loginViews[p.id]}
								{@const l = request?.state}
								{@const managedCopilot = p.agent === "copilot" && !p.configDirOverride}
								{@const offerFallback = managedCopilot && l?.canAllowFallback && l.userCode}
								{@const signing = l?.status === "running" || request?.pending}
								{@const login = profileLogin(p, usage.readings.get(`${p.provider}\0${p.id}`)?.status)}
								{@const needsLogin = login === "first" || login === "again"}
								{@const manual = p.setup.manual && p.setup.installed && !p.setup.installing && !signing}
								{@const setupNeeded = manual && (needsLogin || !p.models.list.length)}
								{@const repeat = repeatOf(p)}
								{@const limit = limits[`${serverId}:${p.id}`] ?? String(p.maxConcurrent ?? "")}
								{@const parsedLimit = parseLimit(limit)}
								{@const invalid = parsedLimit === null}
								<li class="acct" class:off={!p.enabled} data-profile={p.id}>
									<div class="phead">
										<div class="profile-info">
											<div class="pname">
												{#if renaming?.id === p.id}
													<InlineRenameField
														variant="inline"
														value={renaming.value}
														maxlength={60}
														ariaLabel={t("계정 이름")}
														oninput={(v) => renaming && (renaming.value = v)}
														oncommit={commitRename}
														oncancel={() => (renaming = null)}
													/>
												{:else}
													<span class="ptitle">{p.label}</span>
													{@const account = accountLine(p)}
													{#if account}<span class="pid">{account}</span>{/if}
												{/if}
											</div>
											{#if p.setup.installing}<Badge>{t("설치 중")}</Badge>
											{:else if !p.setup.installed}<Badge tone="warn">{t("설치 필요")}</Badge>
											{:else if signing}<Badge>{t("로그인 중…")}</Badge>
											{:else if p.setup.fault && p.enabled}<Badge tone="danger">{t("CLI 연결 오류")}</Badge>
											{:else if needsLogin}<Badge tone="warn">{login === "again" ? t("다시 로그인 필요") : t("로그인 필요")}</Badge>
											{:else if p.spent?.reason === "limit"}<Badge tone="warn" title={t("이 계정은 {time}까지 자동 전환 대상에서 제외됩니다.", { time: untilLabel(p.spent.until) })}>{t("한도 소진 · {time}까지", { time: untilLabel(p.spent.until) })}</Badge>
											{:else if !p.enabled}<Badge>{t("사용 안 함")}</Badge>
											{:else if p.setup.manual && p.models.list.length}<Badge>{t("모델 확인됨")}</Badge>
											{:else if login === "ready"}<Badge tone="ok">{t("사용 가능")}</Badge>
											{:else}<Badge>{login === "local" ? t("로그인 기록 있음") : t("로그인 미확인")}</Badge>{/if}
										</div>
										<Switch checked={p.enabled} disabled={busy} onchange={(on) => toggle(p, on)} label={p.label} />
									</div>
									{#if p.setup.fault && p.enabled && p.setup.installed && !p.setup.installing && !signing}
										<Notice tone="danger" size="sm" onretry={checking[p.id] ? undefined : () => check(p)}>
											{t("{name}에 연결하지 못했습니다: {error}", { name: p.agentName, error: p.setup.fault.message })}
										</Notice>
									{/if}
									{#if p.setup.pending && !signing && !p.setup.installing && p.setup.loggedIn !== true}<p class="note">{t("5분 안에 로그인하지 않으면 이 계정은 사라집니다.")}</p>{/if}
									<!-- how the account goes out and whether switching may pick it: only when either is not the default -->
									{#if p.proxy || p.autoSwitch === false || (agentFailover?.enabled && g.profiles.length > 1)}
										<p class="facts">
											{#if agentFailover?.enabled && g.profiles.length > 1}<span>{p.autoSwitch === false ? t("자동 전환 제외") : t("우선순위 {n}", { n: i + 1 })}</span>{/if}
											{#if p.proxy}<span class="mono" data-tip={p.proxy}><Icon name="globe" /> {p.proxy}</span>{/if}
										</p>
									{/if}
									{#if needsLogin && !p.setup.manual && !signing && p.setup.installed && !p.setup.installing}
										<div class="row"><Button size="sm" variant="primary" onclick={() => watches?.start(p.id)}>{login === "again" || l?.status === "error" ? t("다시 로그인") : t("로그인")}</Button></div>
									{/if}
									{#if p.spent?.reason === "limit"}
										<p class="note spent">
											{t("대화 중 사용량 한도에 도달해 이 계정이 자동 전환 대상에서 잠시 제외됐습니다.")}
											<Button size="sm" variant="ghost" onclick={() => clearSpent(p)}>{t("자동 전환에 다시 포함")}</Button>
										</p>
									{/if}
									{#if repeat}
										<Notice tone="warn" size="sm">
											{t("같은 계정이 이미 추가되어 있습니다: {name}. 사용량 한도를 함께 쓰니 이 항목은 지워도 됩니다.", { name: labelOf(repeat) })}
											{#snippet action()}<ConfirmButton size="sm" danger confirmLabel={t("정말 삭제")} disabled={busy} onconfirm={() => remove(p)}>{t("이 항목 삭제")}</ConfirmButton>{/snippet}
										</Notice>
									{/if}
									{#if p.setup.installing}
										<p class="note status"><Spinner size={12} tone="muted" /> {t("서버가 {name}을(를) 설치하고 있습니다. 1~2분 걸릴 수 있습니다.", { name: p.agentName })}</p>
									{:else if !p.setup.installed}
										{#if p.setup.installError}<Notice tone="danger" size="sm">{p.setup.installError}</Notice>{/if}
										<details class="manual" open={p.setup.manual && !p.setup.canInstall}>
											<summary>{t("직접 설치")}</summary>
											<div class="cmd">
												<code>{p.binary.install}</code>
												<IconButton size="sm" icon="copy" label={t("설치 명령 복사")} onclick={() => copy(p.binary.install)} />
											</div>
										</details>
									{:else if signing}
										<div class="flow" role="status" aria-live="polite">
											{#if l?.needsPlaintext && managedCopilot}
												<Notice tone="warn" size="sm">{t("서버의 자격 증명 저장소를 사용할 수 없습니다. 대신 토큰을 서버에 평문으로 저장하면 파일을 읽을 수 있는 사람은 누구나 이 계정을 사용할 수 있습니다.")}</Notice>
											{:else if l?.url}
												{#if offerFallback}
													<Notice size="sm">{t("GitHub 연결 시 서버의 보안 저장소를 쓸 수 없으면 토큰을 평문 파일로 저장합니다. 파일을 읽는 사람은 이 계정을 사용할 수 있습니다.")}</Notice>
												{/if}
												{#if l.userCode}
													<p class="note">{t("이 코드를 로그인 페이지에 입력하세요.")}</p>
													<div class="row">
														<code class="device">{l.userCode}</code>
														<IconButton size="sm" icon="copy" label={t("코드 복사")} onclick={() => copy(l.userCode!)} />
													</div>
												{:else if l.needsCode}
													<p class="note">{t("로그인 페이지에서 받은 코드를 아래에 붙여넣으세요.")}</p>
												{/if}
												<div class="row">
													<Button size="sm" variant="primary" onclick={() => {
														if (offerFallback) void watches?.allowFallback(p.id, l.id);
														void openExternal(l.url!);
													}}><Icon name="globe" /> {offerFallback ? t("동의하고 GitHub 열기") : t("로그인 페이지 열기")}</Button>
													<IconButton size="sm" icon="copy" label={t("링크 복사")} onclick={() => copy(l.url!)} />
												</div>
												{#if l.needsCode}
													<form class="row" onsubmit={(e) => { e.preventDefault(); void watches?.answer(p.id, codes[p.id] ?? ""); }}>
														<input class="field" bind:value={codes[p.id]} placeholder={t("코드 붙여넣기")} maxlength={4000} autocomplete="off" autocapitalize="off" spellcheck="false" aria-label={t("로그인 코드")} />
														<Button size="sm" variant="primary" type="submit" disabled={request?.pending || !codes[p.id]?.trim()}>{t("확인")}</Button>
													</form>
												{/if}
											{/if}
											<div class="row">
												{#if l?.needsPlaintext && managedCopilot}
													<Button size="sm" disabled={request?.pending} onclick={() => watches?.consent(p.id, l.id)}>{t("평문 저장 허용")}</Button>
												{:else if !l?.url || !l.needsCode}
													<span class="note status"><Spinner size={12} tone="muted" /> {l?.url || request?.answered ? t("로그인 확인 중…") : t("로그인을 준비하고 있습니다.")}</span>
												{/if}
												{#if l?.status === "running"}<Button size="sm" variant="ghost" disabled={request?.pending} onclick={() => watches?.cancel(p.id)}>{t("취소")}</Button>{/if}
											</div>
										</div>
									{:else}
										{#if setupNeeded}
											{@render terminalSetup(p.loginCommand, p.agent)}
										{/if}
										{#if l?.status === "error"}
											<Notice tone="danger" size="sm">{!l.error || l.error === "the sign-in took too long; start it again" ? t("로그인 요청이 만료됐습니다. 다시 로그인하세요.") : l.error}</Notice>
										{/if}
										<!-- the models a past sign-in read stay choosable while signed out (an expired login keeps its choices) -->
										{#if p.setup.loggedIn === true || p.models.list.length}
											<EndpointDefaultField {serverId} endpoint={{provider:p.provider, profile:p.id}} />
											<Accordion variant="text" bind:open={() => !!modelsOpen[p.id], (v) => (modelsOpen[p.id] = v)}>
												{#snippet head()}
													<span class="msummary">
														{#if p.models.loading && !p.models.list.length}<Spinner size={12} tone="muted" label={t("모델 목록을 불러오는 중")} /> {t("모델 목록을 불러오는 중")}
														{:else}{t("모델 {n}개", { n: p.models.list.filter((m) => !m.hidden).length })}{#if p.models.list.some((m) => m.hidden)}<span class="gone">{t("꺼짐 {n}개", { n: p.models.list.filter((m) => m.hidden).length })}</span>{/if}{/if}
													</span>
												{/snippet}
												{#if p.models.list.length}
													<p class="note">{t("끈 모델은 모델 선택에 나오지 않습니다. 모델마다 이름과 새 대화의 강도·속도를 정할 수 있습니다.")}</p>
													{@const baseChoice = choiceLine(p.modelOptions?.default)}
													{#if baseChoice}
														<!-- saved by an older version for chats started without a model: still applied, so it can be cleared here -->
														<div class="row">
															<span class="note">{t("모델을 정하지 않은 새 대화: {choice}", { choice: baseChoice })}</span>
															<Button size="sm" variant="ghost" disabled={busy} onclick={() => clearBaseOptions(p)}>{t("기본값으로")}</Button>
														</div>
													{/if}
													<ul class="mlist">
														{#each p.models.list as m (m.id)}
															{@const caps = capsFor(p, m)}
															{@const o = p.modelOptions?.[m.value]}
															<li class="mrow" class:off={m.hidden}>
																<span class="mname" data-tip={m.description}>
																	<span class="mtitle">{o?.name || m.name}{#if o?.name}<span class="malias">{m.name}</span>{/if}</span>
																	<span class="mdesc">{offerLine(caps)}</span>{#if choiceLine(o)}<span class="mchoice">{choiceLine(o)}</span>{/if}
																</span>
																<IconButton size="sm" icon="settings" label={t("{name} 설정", { name: o?.name || m.name })} disabled={busy} onclick={() => openModelSheet({ profile: p.id, value: m.value, cliName: m.name, description: m.description, caps })} />
																<Switch checked={!m.hidden} disabled={busy} label={t("{name} 표시", { name: o?.name || m.name })} onchange={(on) => showModel(p, m.value, on)} />
															</li>
														{/each}
													</ul>
												{:else if p.models.loading}
													<p class="note">{t("이 계정에서 쓸 수 있는 모델을 CLI에 묻고 있습니다.")}</p>
												{:else}
													<p class="note">{t("아직 모델 목록이 없습니다. 새로고침하면 이 계정에서 쓸 수 있는 모델을 불러옵니다.")}</p>
												{/if}
											</Accordion>
										{/if}
									{/if}
									<div class="actions">
										{#if p.setup.installing}
											<!-- nothing to press while the server installs -->
										{:else if !p.setup.installed}
											{#if p.setup.manual && !p.setup.canInstall}
												<Button size="sm" onclick={() => refreshModels(p)}>{t("설치 확인")}</Button>
											{:else}
												<Button size="sm" variant="primary" disabled={installingAgent[p.agent]} onclick={() => install(p)}>{p.setup.installError ? t("다시 시도") : t("설치")}</Button>
											{/if}
										{:else if !signing}
											{#if !p.setup.manual && login === "unknown"}
												<Button size="sm" onclick={() => watches?.start(p.id)}>{t("로그인")}</Button>
											{/if}
											{#if p.setup.manual || (!needsLogin && (p.setup.loggedIn === true || p.models.list.length))}
												<Button size="sm" disabled={!p.enabled || p.models.loading} onclick={() => refreshModels(p)}><span class="spinwrap" class:spin={p.models.loading}><Icon name="retry" /></span> {p.models.loading ? t("불러오는 중…") : t("모델 새로고침")}</Button>
											{/if}
											{#if !p.setup.manual && !needsLogin && p.setup.loggedIn === true}
												<Button size="sm" variant="ghost" onclick={() => watches?.start(p.id)}>{t("다시 로그인")}</Button>
											{/if}
										{/if}
										<span class="manage-toggle">
											<Button size="sm" variant="ghost" aria-label={t("{name} 계정 관리", { name: p.label })} aria-expanded={!!managing[p.id]} onclick={() => (managing[p.id] = !managing[p.id])}>{t("계정 관리")} <Icon name="chevron-down" /></Button>
										</span>
									</div>
									{#if managing[p.id]}
										<div class="account-tools">
											{#if manual && !setupNeeded}
												{@render terminalSetup(p.loginCommand, p.agent)}
											{/if}
											<form class="row" onsubmit={(e) => { e.preventDefault(); void saveLimit(p); }}>
												<label class="turn-limit lbl">
													{t("동시 실행 수")}
													<input class="field mono" inputmode="numeric" placeholder={t("제한 없음")} autocomplete="off" disabled={busy}
														value={limit} aria-invalid={invalid} oninput={(e) => (limits[`${serverId}:${p.id}`] = e.currentTarget.value)} />
												</label>
												{#if parsedLimit !== p.maxConcurrent}<Button size="sm" type="submit" disabled={busy || invalid}>{t("저장")}</Button>{/if}
											</form>
											{#if invalid}<Notice tone="danger" size="sm">{t("동시 실행 수는 1부터 {max}까지의 정수여야 합니다.", { max: MAX_CONCURRENT })}</Notice>{/if}
											<div class="actions">
												{#if p.account && !p.autoLabel && p.label !== p.account.email}
													<Button size="sm" variant="ghost" disabled={busy} onclick={() => followAccount(p)}>{t("계정 이메일을 이름으로 사용")}</Button>
												{/if}
												<span class="manage">
													<IconButton size="sm" icon="globe" label={t("네트워크 · 전환 설정")} disabled={busy} onclick={() => openNetwork(p.id)} />
													<IconButton size="sm" icon="pencil" label={t("이름 바꾸기")} disabled={busy} onclick={() => (renaming = { id: p.id, value: p.label })} />
													{#if g.profiles.length > 1}
														<IconButton size="sm" icon="arrow-up" label={t("우선순위 올리기")} disabled={busy || i === 0} onclick={() => move(p, -1)} />
														<IconButton size="sm" icon="arrow-down" label={t("우선순위 내리기")} disabled={busy || i === g.profiles.length - 1} onclick={() => move(p, 1)} />
													{/if}
													<ConfirmButton size="sm" danger confirmLabel={t("정말 삭제")} disabled={busy} onconfirm={() => remove(p)}>{t("삭제")}</ConfirmButton>
												</span>
											</div>
										</div>
									{/if}
								</li>
							{/each}
						</ul>
					</div>
				{/each}
			</div>
			{:else}
				<EmptyState>{t("추가된 CLI 계정이 없습니다.")}</EmptyState>
			{/if}
			<Button variant="dashed" onclick={startAdd} disabled={busy || !agents.length}><Icon name="plus" /> {t("계정 추가")}</Button>
		</section>
	{/if}
</div>

{#if picking}
	<Modal onclose={() => (picking = false)} title={t("계정 추가")} sub={t("OpenCode와 Pi Coding Agent는 서버 터미널에서 설정합니다. 나머지는 앱에서 로그인하세요.")} width="s" layer={4} portal safeArea>
		<DialogBody>
			<ul class="cli-pick">
				{#each agents as a (a.id)}
					{@const count = (all ?? []).filter((p) => p.agent === a.id).length}
					<li>
						<button type="button" class="cli-opt wide" disabled={busy} onclick={() => { picking = false; void add(a.id); }}>
							<ModelLogo icon={a.logo ?? a.icon} provider={a.provider} size={18} colored />
							<span class="cli-name">{a.name}
								{#if a.id === "opencode" || a.id === "pi"}{@render manualNote(a.id)}{/if}
							</span>
							{#if count}<span class="cli-count">{t("{n}개", { n: count })}</span>{/if}
							<Icon name="chevron-right" />
						</button>
					</li>
				{/each}
			</ul>
		</DialogBody>
	</Modal>
{/if}

{#if cliSettings && cliSettingsAgent}
	{#key cliSettingsAgent.id}
		<AcpCliSettingsSheet
			name={cliSettingsAgent.name}
			failover={info?.failover?.[cliSettingsAgent.id]}
			switchableCount={cliSettingsSwitchable}
			compactionCaps={cliSettingsAgent.compaction}
			compaction={info?.compaction?.[cliSettingsAgent.id]}
			{busy}
			error={sheetError}
			onsavefailover={(change) => saveFailover(cliSettingsAgent.id, change)}
			onsavecompaction={(change) => saveCompaction({ [cliSettingsAgent.id]: change })}
			onclose={closeCliSettings}
		/>
	{/key}
{/if}

{#if network && networkProfile}
	{#key networkProfile.id}
		<AcpNetworkSheet name={networkProfile.label} proxy={networkProfile.proxy ?? ""} autoSwitch={networkProfile.autoSwitch !== false} switching={!!(info?.failover?.[networkProfile.agent]?.enabled || info?.failover?.[networkProfile.agent]?.distribute)}
			{busy} error={sheetError} oncheck={checkProxy} onsave={saveNetwork} onclose={closeNetwork} />
	{/key}
{/if}

{#if sheet && sheetProfile}
	{#key `${sheet.profile}:${sheet.value}`}
		<AcpModelSheet value={sheet.value} cliName={sheet.cliName} description={sheet.description} caps={sheet.caps}
			options={sheetProfile.modelOptions?.[sheet.value] ?? {}} {busy} error={sheetError} onsave={saveModelOptions} onclose={closeModelSheet} />
	{/key}
{/if}

<style>
	.body { display: flex; flex-direction: column; gap: 24px; } /* sections 24 apart, like the API tab */
	section { display: flex; flex-direction: column; gap: 8px; }
	.set-group > .head { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
	.set-group > .head > :global(.btn) { margin-left: auto; }
	.head .count { font-size: var(--fs-xs); line-height: 20px; color: var(--text-faint); }
	.groups { display: flex; flex-direction: column; gap: 16px; }
	.cgroup { display: flex; flex-direction: column; gap: 8px; border-radius: var(--radius-sm); }
	.ghead { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-height: 28px; }
	.gtitle { display: inline-flex; align-items: center; gap: 8px; min-width: 0; }
	.gname { font-size: var(--fs-sm); font-weight: 600; line-height: 20px; color: var(--text); }
	.ghead .count { font-size: var(--fs-xs); line-height: 20px; color: var(--text-faint); }
	.gactions { margin-left: auto; display: inline-flex; align-items: center; gap: 8px; }
	.spinwrap { display: inline-flex; }
	/* the account cards: one page-tinted surface with hairlines between cards, as the API tab's connection list */
	.plist { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; background: var(--item-bg, var(--bg)); border-radius: var(--radius-sm); overflow: hidden; }
	.acct { display: flex; flex-direction: column; gap: 8px; padding: 12px; border-bottom: 1px solid var(--border); }
	.acct:last-child { border-bottom: 0; }
	.phead { display: flex; align-items: center; gap: 8px; min-height: 22px; } /* the 22px switch sets the row */
	/* Wrap the status as a unit instead of squeezing the account name to a few letters. */
	.profile-info { flex: 1; min-width: 0; display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; }
	/* name and account share one line; a long email wraps under the name */
	.pname { flex: 1 1 160px; min-width: 0; display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 8px; }
	.ptitle { font-weight: 550; font-size: var(--fs-md); line-height: 20px; overflow-wrap: anywhere; }
	.pid { font-size: var(--fs-xs); line-height: 16px; color: var(--text-faint); overflow-wrap: anywhere; }
	.acct.off .ptitle, .acct.off .pid { color: var(--text-faint); }
	.note { margin: 0; font-size: var(--fs-xs); line-height: 16px; color: var(--text-dim); }
	.note.spent { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
	/* priority and proxy, one quiet line under the name */
	.facts { margin: 0; display: flex; flex-wrap: wrap; align-items: center; column-gap: 12px; font-size: var(--fs-xs); line-height: 16px; color: var(--text-faint); min-width: 0; }
	.facts > span { display: inline-flex; align-items: center; gap: 4px; min-width: 0; }
	.facts :global(.ic) { width: 12px; height: 12px; flex: none; }
	.facts .mono { font-family: var(--mono); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.status { display: flex; align-items: center; gap: 8px; }
	.msummary { display: inline-flex; align-items: center; gap: 8px; line-height: 20px; }
	.msummary .gone { color: var(--text-faint); }
	.actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
	.advisory { display: flex; align-items: flex-start; gap: 8px; color: var(--text-dim); font-size: var(--fs-xs); line-height: 16px; font-weight: 400; }
	.advisory :global(.ic) { flex: none; width: 16px; height: 16px; color: var(--warn); stroke: currentColor; }
	.setup-command { display: block; margin-top: 8px; padding: 8px; border-radius: var(--radius-xs); background: var(--bg-code); font: var(--fs-xs)/20px var(--mono); white-space: pre-wrap; overflow-wrap: anywhere; user-select: all; }
	.manage-toggle { margin-left: auto; }
	.manage-toggle :global([aria-expanded="true"] .ic) { transform: rotate(180deg); }
	.account-tools { display: flex; flex-direction: column; gap: 12px; padding-top: 12px; border-top: 1px solid var(--border); }
	.manage { margin-left: auto; display: inline-flex; align-items: center; gap: 4px; }
	.row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
	.turn-limit { display: inline-flex; align-items: center; gap: 8px; }
	.turn-limit .field { width: 112px; height: var(--control-h-sm); font-weight: 400; }
	.row .field { flex: 1; min-width: 0; }
	.flow { display: flex; flex-direction: column; gap: 8px; }
	/* one row per model with its switch on the right, like a connection's model list */
	.mlist { list-style: none; margin: 8px 0 0; padding: 0; display: flex; flex-direction: column; border-top: 1px solid var(--border); }
	.mrow { display: flex; align-items: center; gap: 12px; padding: 8px 0; border-bottom: 1px solid var(--border); }
	.mrow.off .mname { color: var(--text-faint); }
	.mname { flex: 1; min-width: 0; display: flex; flex-direction: column; font-size: var(--fs-sm); line-height: 20px; }
	.mtitle { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
	/* what a new chat on it starts with, under what it offers */
	.mchoice { font-size: var(--fs-xs); line-height: 16px; color: var(--text); }
	/* the CLI's own name beside an alias, so the model stays recognisable */
	.malias { font-size: var(--fs-xs); line-height: 16px; color: var(--text-faint); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.mdesc { font-size: var(--fs-xs); line-height: 16px; color: var(--text-dim); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.device { padding: 4px 8px; border-radius: var(--radius-xs); background: var(--bg-code); font-family: var(--mono); font-size: var(--fs-lg); line-height: 24px; font-weight: 700; letter-spacing: 0.1em; /* a code read off the screen and typed: spaced like the device-code UIs */ user-select: all; }
	.manual summary { cursor: pointer; font-size: var(--fs-xs); line-height: 20px; color: var(--text-dim); }
	.manual .cmd { margin-top: 8px; }
	.cmd { display: flex; align-items: center; gap: 8px; min-width: 0; }
	.cmd code { flex: 1; min-width: 0; overflow-x: auto; white-space: nowrap; padding: 4px 8px; border-radius: var(--radius-xs); background: var(--bg-code); font-family: var(--mono); font-size: var(--fs-xs); line-height: 20px; }
	.cli-pick { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
	.cli-opt { width: 100%; display: flex; align-items: center; gap: 12px; padding: 12px; line-height: 20px; text-align: left; border: 1px solid var(--border); border-radius: var(--radius); background: var(--bg-elev, var(--bg)); color: var(--text); }
	@media (hover: hover) {
		.cli-opt:hover:not(:disabled) { border-color: var(--border-strong); background: var(--bg-active); }
	}
	.cli-opt:focus-visible { outline-offset: -2px; } /* keep focus ring inside the modal scrollport */
	.cli-opt:disabled { opacity: 0.55; cursor: default; }
	.cli-opt > :global(.ic) { flex: none; width: 16px; height: 16px; stroke: var(--text-faint); stroke-width: 2; }
	.cli-name { display: flex; flex-direction: column; gap: 4px; flex: 1; min-width: 0; font-size: var(--fs-sm); font-weight: 500; line-height: 20px; }
	.cli-count { flex: none; font-size: var(--fs-xs); line-height: 20px; color: var(--text-faint); }
</style>
