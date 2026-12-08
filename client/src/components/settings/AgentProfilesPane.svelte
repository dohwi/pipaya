<script lang="ts">
	import { usageFeedOf } from "../../lib/account-limit-view.svelte";
	import AcpCompactionSection from "../models/AcpCompactionSection.svelte";
	import AcpModelSheet from "../models/AcpModelSheet.svelte";
	import AcpNetworkSheet from "../models/AcpNetworkSheet.svelte";
	import SettingRow from "../ui/SettingRow.svelte";
	import EndpointDefaultField from "../models/EndpointDefaultField.svelte";
	import Accordion from "../ui/Accordion.svelte";
	import Badge from "../ui/Badge.svelte";
	import Button from "../ui/Button.svelte";
	import ConfirmButton from "../ui/ConfirmButton.svelte";
	import EmptyState from "../ui/EmptyState.svelte";
	import ExtrasIntro from "../ui/ExtrasIntro.svelte";
	import Icon from "../ui/Icon.svelte";
	import IconButton from "../ui/IconButton.svelte";
	import Notice from "../ui/Notice.svelte";
	import InlineRenameField from "../ui/InlineRenameField.svelte";
	import Spinner from "../ui/Spinner.svelte";
	import Switch from "../ui/Switch.svelte";
	import { Api, ApiError, errorText } from "../../lib/api";
	import { AcpLoginWatches, type LoginView } from "../../lib/acp-login";
	import { copyText } from "../../lib/clipboard";
	import { t } from "../../lib/i18n";
	import { app } from "../../lib/store.svelte";
	import { openExternal } from "../../lib/tauri";
	import { capsFor, nextProfile, planLabel, profileInput as inputOf, withModelOptions, withModelShown } from "../../lib/acp-profiles";
	import { tierLabel } from "../../lib/service-tier";
	import type { AcpCompactionPatch, AcpFailoverEntry, AcpModelCaps, AcpModelOptions, AcpProfile, AcpProfileInput, AcpProfilesInfo } from "../../lib/types";
	import { untrack } from "svelte";

	/**
	 * The accounts of one official agent CLI on a server (the server names the CLIs: the app carries no product names).
	 * A session can run on an account instead of pipaya's own loop. The server installs the CLI itself; the person only
	 * signs in, here: the server runs the CLI's own login and this shows its link and code. Each account keeps its own
	 * login folder and lists the models its CLI offers. Order is priority: it is the order in the model picker, and the
	 * order automatic switching goes down (off by default, per CLI) when a chat's account spends its usage limit. Each
	 * account can go out through its own proxy (the "네트워크" sheet).
	 *
	 * Laid out like the API tab's connections: one bordered section ("계정", refresh-all on its header) holding a card per
	 * account (name, account line and state badge on top, the default model, then one row of labelled action buttons),
	 * the model switches folded away under the card, and the limits preference as a setting row of its own section.
	 */
	let { serverId, agent }: { serverId: string; agent: string } = $props();

	let list = $state<{ id: string; data: AcpProfilesInfo } | null>(null);
	let error = $state("");
	let busy = $state(false);
	/** The account whose name is being edited, and the draft. */
	let renaming = $state<{ id: string; value: string } | null>(null);
	let seq = 0;
	let watches = $state.raw<AcpLoginWatches | null>(null);
	let loginViews = $state<Record<string, LoginView>>({});
	let codes = $state<Record<string, string>>({});

	const apiOf = (id: string) => {
		const s = app.servers.find((x) => x.id === id);
		return s ? new Api({ baseUrl: s.baseUrl, token: s.token }) : null;
	};

	$effect(() => {
		void app.configTick;
		const id = serverId;
		const mine = ++seq;
		error = "";
		apiOf(id)
			?.acpProfiles()
			.then((data) => {
				if (mine === seq) list = { id, data };
			})
			.catch((e) => {
				if (mine === seq) error = errorText(e);
			});
		return () => { seq++; };
	});

	const info = $derived(list && list.id === serverId ? list.data : null);
	/** Every account of every CLI, in saved order (a save sends them all; this pane shows one CLI's). */
	const all = $derived(info?.profiles ?? null);
	const shown = $derived(all ? all.filter((p) => p.agent === agent) : null);
	const hasEnabled = $derived(!!shown?.some(p => p.enabled));
	const agentInfo = $derived(info?.agents.find((a) => a.id === agent));
	const agentName = $derived(agentInfo?.name ?? agent);
	/** This CLI's automatic switching (a server from before it sends none: the section is left out). */
	const failover = $derived(info?.failover?.[agent]);
	/** Accounts that switching can move a chat to: switched on, signed in and not left out. */
	const switchable = $derived((shown ?? []).filter((p) => p.enabled && p.autoSwitch !== false && !p.setup.pending));

	$effect(() => {
		const api = apiOf(serverId);
		loginViews = {};
		codes = {};
		if (!api) { watches = null; return; }
		const mounted = new AcpLoginWatches(api, (id, view) => {
			if (view) loginViews[id] = view;
			else delete loginViews[id];
			if (!view?.state?.needsCode) delete codes[id];
		}, (state) => {
			app.configTick++;
			if (state.status === "done") app.toast(t("로그인됨"), "ok");
		}, (err) => { error = errorText(err); });
		watches = mounted;
		return () => mounted.close();
	});
	$effect(() => {
		const controller = watches;
		const profiles = shown;
		if (profiles) untrack(() => controller?.sync(profiles));
	});

	/** An account by its name (its email once signed in), never its internal id. */
	const labelOf = (id: string) => all?.find((x) => x.id === id)?.label?.trim() || agentName;
	/**
	 * The account this one repeats: one signed in as the same account that was added before it. The email is the account,
	 * so the later one is the extra (pickers call it "me@x.com (2)" until it is removed); the first one keeps quiet.
	 */
	const repeatOf = (p: AcpProfile): string | undefined => {
		const order = all?.map((x) => x.id) ?? [];
		const at = order.indexOf(p.id);
		return p.sameAccountAs.find((id) => order.indexOf(id) >= 0 && order.indexOf(id) < at);
	};
	/** The line under the name: the account (its email only when the name is not already it) and its organization. */
	function accountLine(p: AcpProfile): string {
		const parts = p.account
			? [p.label === p.account.email ? "" : p.account.email, p.account.organization ?? ""]
			: [p.setup.loggedIn === true ? t("로그인됨 · 계정 정보를 읽지 못했습니다") : t("로그인 전")];
		return parts.filter(Boolean).join(" · ");
	}

	async function save(next: AcpProfileInput[]): Promise<boolean> {
		const a = apiOf(serverId);
		if (!a || busy) return false;
		busy = true;
		error = "";
		try {
			list = { id: serverId, data: await a.setAcpProfiles(next) };
			return true;
		} catch (e) {
			error = errorText(e);
			return false;
		} finally {
			busy = false;
		}
	}

	/**
	 * Like a new chat: the server keeps one account per CLI waiting for its first sign-in and hands it back while it waits,
	 * so tapping again resumes that sign-in instead of adding another. Nobody signing in for five minutes removes it again.
	 * Signing in names it after the account (its email). The sign-in starts at once when the CLI is there (the server
	 * installs a missing one first).
	 */
	async function add() {
		const a = apiOf(serverId);
		if (!all || !a || busy) return;
		busy = true;
		error = "";
		let id: string | undefined;
		try {
			const { added, ...data } = await a.addAcpProfile(agent);
			list = { id: serverId, data };
			id = added;
		} catch (e) {
			if (!(e instanceof ApiError && e.status === 404)) error = errorText(e);
		} finally {
			busy = false;
		}
		if (id === undefined) {
			if (error || !all) return;
			// a server from before pending accounts: save a new one the old way
			const next = nextProfile(agent, agentName, all.map((p) => p.id));
			if (!(await save([...all.map(inputOf), next]))) return;
			id = next.id;
		}
		const made = shown?.find((p) => p.id === id);
		if (made?.setup.installed) void watches?.start(made.id);
	}

	/** This CLI's automatic switching; the answer is the whole list again. */
	async function saveFailover(change: Partial<AcpFailoverEntry>) {
		const a = apiOf(serverId);
		if (!a || busy) return;
		busy = true;
		error = "";
		try {
			list = { id: serverId, data: await a.setAcpFailover({ [agent]: change }) };
		} catch (e) {
			error = errorText(e);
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
			list = { id: serverId, data: await a.clearAcpSpent(p.id) };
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

	/** The account whose network sheet is open. */
	let network = $state<string | null>(null);
	const networkProfile = $derived(network ? shown?.find((p) => p.id === network) : undefined);
	async function saveNetwork(next: { proxy: string; autoSwitch: boolean }) {
		const p = networkProfile;
		if (!p) return;
		if (await edit(p, { proxy: next.proxy || undefined, autoSwitch: next.autoSwitch })) network = null;
	}
	async function checkProxy(proxy: string) {
		const a = apiOf(serverId);
		if (!a || !networkProfile) throw new Error(t("서버에 연결되어 있지 않습니다"));
		return a.checkAcpProxy(networkProfile.id, proxy);
	}

	/** The CLI's compaction settings (every account of it); the answer is the whole list again. */
	async function saveCompaction(patch: AcpCompactionPatch): Promise<boolean> {
		const a = apiOf(serverId);
		if (!a || busy) return false;
		busy = true;
		error = "";
		try {
			list = { id: serverId, data: await a.setAcpCompaction(patch) };
			return true;
		} catch (e) {
			error = errorText(e);
			return false;
		} finally {
			busy = false;
		}
	}

	/** One account changed: every account is sent (a key set to undefined, like a cleared proxy, is left out). */
	const edit = (p: AcpProfile, change: Partial<AcpProfileInput>) => all && save(all.map((x) => (x.id === p.id ? withoutUnset({ ...inputOf(x), ...change }) : inputOf(x))));
	const withoutUnset = (o: AcpProfileInput): AcpProfileInput => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as unknown as AcpProfileInput;
	const toggle = (p: AcpProfile, on: boolean) => edit(p, { enabled: on });
	const remove = (p: AcpProfile) => all && save(all.filter((x) => x.id !== p.id).map(inputOf));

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

	/** The model whose settings sheet is open: its CLI value (`default` = the account's own entry), name and offer. */
	let sheet = $state<{ profile: string; value: string; cliName: string; description?: string; caps: AcpModelCaps } | null>(null);
	const sheetProfile = $derived(sheet ? shown?.find((p) => p.id === sheet!.profile) : undefined);
	async function saveModelOptions(next: AcpModelOptions) {
		const p = sheetProfile;
		if (!p || !sheet) return;
		if (await edit(p, { modelOptions: withModelOptions(p.modelOptions, sheet.value, next, sheet.caps) })) sheet = null;
	}
	/** What a model row says it takes: its strengths and fast mode, or that it has neither. */
	const offerLine = (c: AcpModelCaps) => [c.levels.length ? c.levels.join(" · ") : t("강도 없음"), ...(c.fast ? ["fast"] : [])].join(" · ");
	/** The chosen starting strength and speed, when there are any. */
	const choiceLine = (o: AcpModelOptions | undefined) => [o?.defaultThinkingLevel ? t("기본 {level}", { level: o.defaultThinkingLevel }) : "", o?.defaultServiceTier ? tierLabel(o.defaultServiceTier) : ""].filter(Boolean).join(" · ");

	/**
	 * Moves an account one place up or down among this CLI's accounts. The saved list holds every CLI's accounts: the
	 * two swap places there, so the other CLIs' order stays as it was.
	 */
	function move(p: AcpProfile, by: -1 | 1) {
		if (!all || !shown) return;
		const i = shown.findIndex((x) => x.id === p.id);
		const other = shown[i + by];
		if (!other) return;
		const next = [...all];
		const a = next.findIndex((x) => x.id === p.id);
		const b = next.findIndex((x) => x.id === other.id);
		[next[a], next[b]] = [next[b]!, next[a]!];
		void save(next.map(inputOf));
	}

	/** One account's model list and limits, read again now (the limits only when they are shown). */
	async function refreshModels(p: AcpProfile) {
		const a = apiOf(serverId);
		if (!a) return;
		error = "";
		try {
			list = { id: serverId, data: await a.refreshAcp(p.id) };
		} catch (e) {
			error = errorText(e);
		}
	}

	/** Accounts whose model list is unfolded (folded by default, like a connection's models behind 수정). */
	let modelsOpen = $state<Record<string, boolean>>({});

	/** Every switched-on account of every CLI: model lists and limits read again now (they also refresh on their own). */
	let refreshingAll = $state(false);
	async function refreshAll() {
		const a = apiOf(serverId);
		if (!a || refreshingAll) return;
		refreshingAll = true;
		error = "";
		try {
			list = { id: serverId, data: await a.refreshAcp() };
			// limits show in the header strip now; asking again here still refreshes what it reads
			await usageFeedOf(a).fetch(true);
		} catch (e) {
			error = errorText(e);
		} finally {
			refreshingAll = false;
		}
	}

	/** While a CLI installs or reads its models, the list is asked again now and then (the server also says when it is done). */
	const installing = $derived((shown ?? []).some((p) => p.setup.installing || p.models.loading));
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
			list = { id: serverId, data: await a.checkAcpProfile(p.id) };
		} catch (e) {
			error = errorText(e);
		} finally {
			checking[p.id] = false;
		}
	}

	async function install(p: AcpProfile) {
		const a = apiOf(serverId);
		if (!a) return;
		error = "";
		try {
			list = { id: serverId, data: await a.installAcpTool(p.agent) };
		} catch (e) {
			error = errorText(e);
		}
	}

	async function copy(text: string) {
		const ok = await copyText(text);
		app.toast(ok ? t("복사됨") : t("복사하지 못했습니다"), ok ? "ok" : "error");
	}
</script>

<svelte:document onvisibilitychange={() => { if (document.visibilityState === "visible") watches?.refresh(); }} />

<div class="body">
	<ExtrasIntro
		what={t("대화를 pipaya 자체 엔진 대신 {name} 공식 CLI로 실행합니다. 계정을 추가하면 서버가 CLI를 설치하고, 로그인하면 그 계정의 모델이 모델 선택에 나타납니다.", { name: agentName })}
		how={t("로그인 정보는 계정별로 저장됩니다. 목록의 위쪽에 있는 계정일수록 모델 선택에 먼저 표시되고, 자동 전환도 이 순서를 따릅니다. 예약 작업에는 쓸 수 없습니다.")}
	/>
	{#if error}<Notice tone="danger" size="sm">{error}</Notice>{/if}

	{#if !shown && !error}
		<EmptyState loading />
	{:else if shown}
		<section class="set-group">
			<div class="head">
				<span class="section-label">{t("계정")}</span>
				{#if shown.length}<span class="count">{t("{n}개", { n: shown.length })}</span>{/if}
				{#if hasEnabled}<Button size="sm" variant="ghost" disabled={refreshingAll} title={t("모델 목록은 몇 시간마다, 잔량은 쓰는 계정이면 몇 분마다 서버가 저절로 갱신합니다.")} onclick={refreshAll}><span class="spinwrap" class:spin={refreshingAll}><Icon name="retry" /></span> {refreshingAll ? t("불러오는 중…") : t("모든 계정 새로고침")}</Button>{/if}
			</div>
			{#if shown.length}
			<ul class="plist" aria-label={t("계정")}>
				{#each shown as p, i (p.id)}
					{@const request = loginViews[p.id]}
					{@const l = request?.state}
					{@const repeat = repeatOf(p)}
					<li class="acct" class:off={!p.enabled} data-profile={p.id}>
						<div class="phead">
							<Switch checked={p.enabled} disabled={busy} onchange={(on) => toggle(p, on)} label={p.label} />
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
									{#if accountLine(p)}<span class="pid">{accountLine(p)}</span>{/if}
								{/if}
							</div>
							{#if planLabel(p.account?.plan)}<Badge variant="outline">{planLabel(p.account?.plan)}</Badge>{/if}
							{#if p.setup.installing}<Badge tone="info">{t("설치 중")}</Badge>
							{:else if !p.setup.installed}<Badge tone="warn">{t("설치 필요")}</Badge>
							{:else if p.setup.fault}<Badge tone="danger">{t("오류")}</Badge>
							{:else if p.spent}<Badge tone="warn" title={t("이 계정은 {time}까지 자동 전환 대상에서 제외됩니다.", { time: untilLabel(p.spent.until) })}>{t("한도 소진 · {time}까지", { time: untilLabel(p.spent.until) })}</Badge>
							{:else if p.setup.loggedIn === true}<Badge tone="ok">{t("사용 가능")}</Badge>
							{:else if p.setup.loggedIn === false}<Badge tone="warn">{t("로그인 필요")}</Badge>{/if}
						</div>
						{#if p.setup.pending && p.setup.loggedIn !== true}<p class="note">{t("5분 안에 로그인하지 않으면 이 계정은 사라집니다.")}</p>{/if}
						<!-- how the account goes out and whether switching may pick it: only when either is not the default -->
						{#if p.proxy || p.autoSwitch === false || (failover?.enabled && shown.length > 1)}
							<p class="facts">
								{#if failover?.enabled && shown.length > 1}<span>{p.autoSwitch === false ? t("자동 전환 제외") : t("우선순위 {n}", { n: i + 1 })}</span>{/if}
								{#if p.proxy}<span class="mono" title={p.proxy}><Icon name="globe" /> {p.proxy}</span>{/if}
							</p>
						{/if}
						{#if p.spent}
							<p class="note spent">
								{p.spent.reason === "limit" ? t("대화 중 사용량 한도에 도달해 이 계정이 자동 전환 대상에서 잠시 제외됐습니다.") : t("대화 중 로그아웃되어 이 계정이 자동 전환 대상에서 잠시 제외됐습니다.")}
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
							<details class="manual">
								<summary>{t("직접 설치")}</summary>
								<div class="cmd">
									<code>{p.binary.install}</code>
									<IconButton size="sm" icon="copy" label={t("설치 명령 복사")} onclick={() => copy(p.binary.install)} />
								</div>
							</details>
						{:else if l?.status === "running" || request?.pending}
							<div class="flow" role="status" aria-live="polite">
								{#if l?.url}
									<p class="note">{l.userCode ? t("아래 링크를 열고 코드를 입력하세요.") : t("아래 링크를 열어 로그인하세요.")}</p>
									<div class="row">
										<Button size="sm" variant="primary" onclick={() => openExternal(l.url!)}><Icon name="globe" /> {t("로그인 페이지 열기")}</Button>
										<IconButton size="sm" icon="copy" label={t("링크 복사")} onclick={() => copy(l.url!)} />
									</div>
									{#if l.userCode}<code class="device">{l.userCode}</code>{/if}
									{#if l.needsCode}
										<form class="row" onsubmit={(e) => { e.preventDefault(); void watches?.answer(p.id, codes[p.id] ?? ""); }}>
											<input class="field" bind:value={codes[p.id]} placeholder={t("코드 붙여넣기")} autocomplete="off" autocapitalize="off" spellcheck="false" aria-label={t("로그인 코드")} />
											<Button size="sm" variant="primary" type="submit" disabled={request?.pending || !codes[p.id]?.trim()}>{t("확인")}</Button>
										</form>
									{:else}
										<p class="note status"><Spinner size={12} tone="muted" /> {t("로그인을 마치면 자동으로 완료됩니다.")}</p>
									{/if}
								{:else}
									<p class="note status"><Spinner size={12} tone="muted" /> {t("로그인을 준비하고 있습니다.")}</p>
								{/if}
								{#if l?.status === "running"}<div class="row"><Button size="sm" variant="ghost" disabled={request?.pending} onclick={() => watches?.cancel(p.id)}>{t("취소")}</Button></div>{/if}
							</div>
						{:else}
							{#if p.setup.fault}
								<Notice tone="danger" size="sm" onretry={checking[p.id] ? undefined : () => check(p)}>
									{t("{name}에 연결하지 못했습니다: {error}", { name: p.agentName, error: p.setup.fault.message })}
								</Notice>
							{/if}
							{#if l?.status === "error"}<Notice tone="danger" size="sm">{l.error ?? t("로그인하지 못했습니다")}</Notice>{/if}
							<!-- the models a past sign-in read stay choosable while signed out (an expired login keeps its choices) -->
							{#if p.setup.loggedIn === true || p.models.list.length}
								<EndpointDefaultField {serverId} endpoint={{provider:p.provider, profile:p.id}} />
								<Accordion variant="text" bind:open={() => !!modelsOpen[p.id], (v) => (modelsOpen[p.id] = v)}>
									{#snippet head()}
										<span class="msummary">
											{#if p.models.loading && !p.models.list.length}<Spinner size={12} tone="muted" label={t("모델 목록을 불러오는 중")} /> {t("모델 목록을 불러오는 중")}
											{:else}{t("모델 {n}개", { n: p.models.list.filter((m) => !m.hidden).length + 1 })}{#if p.models.list.some((m) => m.hidden)}<span class="gone">{t("꺼짐 {n}개", { n: p.models.list.filter((m) => m.hidden).length })}</span>{/if}{/if}
										</span>
									{/snippet}
									{#if p.models.list.length}
										<p class="note">{t("끈 모델은 모델 선택에 나오지 않습니다. 이 계정의 기본 모델은 늘 나옵니다. 모델마다 이름과 새 대화의 강도·속도를 정할 수 있습니다.")}</p>
										{@const baseCaps = capsFor(p, p.models.base)}
										{@const baseOpts = p.modelOptions?.default}
										<ul class="mlist">
											<li class="mrow">
												<span class="mname">{t("기본 모델 (CLI가 선택)")}<span class="mdesc">{offerLine(baseCaps)}</span>{#if choiceLine(baseOpts)}<span class="mchoice">{choiceLine(baseOpts)}</span>{/if}</span>
												<IconButton size="sm" icon="settings" label={t("{name} 설정", { name: t("기본 모델 (CLI가 선택)") })} disabled={busy} onclick={() => (sheet = { profile: p.id, value: "default", cliName: p.models.defaultModel?.name ?? t("기본 모델 (CLI가 선택)"), caps: baseCaps })} />
												<Switch checked disabled label={t("기본 모델 (CLI가 선택)")} onchange={() => {}} />
											</li>
											{#each p.models.list as m (m.id)}
												{@const caps = capsFor(p, m)}
												{@const o = p.modelOptions?.[m.value]}
												<li class="mrow" class:off={m.hidden}>
													<span class="mname" title={m.description}>
														<span class="mtitle">{o?.name || m.name}{#if o?.name}<span class="malias">{m.name}</span>{/if}</span>
														<span class="mdesc">{offerLine(caps)}</span>{#if choiceLine(o)}<span class="mchoice">{choiceLine(o)}</span>{/if}
													</span>
													<IconButton size="sm" icon="settings" label={t("{name} 설정", { name: o?.name || m.name })} disabled={busy} onclick={() => (sheet = { profile: p.id, value: m.value, cliName: m.name, description: m.description, caps })} />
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
						<!-- one row of labelled actions, like a connection card: the main step first, then the routine ones, delete last -->
						<div class="actions">
							{#if p.setup.installing}
								<!-- nothing to press while the server installs -->
							{:else if !p.setup.installed}
								<Button size="sm" variant="primary" onclick={() => install(p)}>{t("설치")}</Button>
							{:else if !(l?.status === "running" || request?.pending)}
								{#if p.setup.loggedIn !== true}
									<Button size="sm" variant="primary" onclick={() => watches?.start(p.id)}>{t("로그인")}</Button>
								{/if}
								{#if p.setup.loggedIn === true || p.models.list.length}
									<Button size="sm" disabled={!p.enabled || p.models.loading} onclick={() => refreshModels(p)}><span class="spinwrap" class:spin={p.models.loading}><Icon name="retry" /></span> {p.models.loading ? t("불러오는 중…") : t("모델 새로고침")}</Button>
								{/if}
								{#if p.setup.loggedIn === true}
									<Button size="sm" onclick={() => watches?.start(p.id)}>{t("다시 로그인")}</Button>
								{/if}
							{/if}
							{#if p.account && !p.autoLabel && p.label !== p.account.email}
								<Button size="sm" variant="ghost" disabled={busy} onclick={() => followAccount(p)}>{t("계정 이메일을 이름으로 사용")}</Button>
							{/if}
							<!-- the account's own housekeeping, kept small on the right so the steps above read first -->
							<span class="manage">
								<IconButton size="sm" icon="globe" label={t("네트워크 · 전환 설정")} disabled={busy} onclick={() => (network = p.id)} />
								<IconButton size="sm" icon="pencil" label={t("이름 바꾸기")} disabled={busy} onclick={() => (renaming = { id: p.id, value: p.label })} />
								{#if shown.length > 1}
									<IconButton size="sm" icon="arrow-up" label={t("우선순위 올리기")} disabled={busy || i === 0} onclick={() => move(p, -1)} />
									<IconButton size="sm" icon="arrow-down" label={t("우선순위 내리기")} disabled={busy || i === shown.length - 1} onclick={() => move(p, 1)} />
								{/if}
								<ConfirmButton size="sm" danger confirmLabel={t("정말 삭제")} disabled={busy} onconfirm={() => remove(p)}>{t("삭제")}</ConfirmButton>
							</span>
						</div>
					</li>
				{/each}
			</ul>
			{:else}
				<EmptyState>{t("{name} 계정이 없습니다.", { name: agentName })}</EmptyState>
			{/if}
			<Button variant="dashed" onclick={add} disabled={busy}><Icon name="plus" /> {t("계정 추가")}</Button>
		</section>
		<!-- a server from before automatic switching sends none: the section is left out -->
		{#if failover}
			<section class="set-group">
				<div class="section-label">{t("자동 계정 전환")}</div>
				<SettingRow label={t("사용량 한도에 도달하면 전환")} hint={t("대화 중 사용량 한도에 도달하면 위 목록의 순서에 따라 다음 계정으로 전환합니다. 다음 계정은 이전 대화를 기억하지 못하므로 같은 메시지를 최근 대화 내용과 함께 다시 보냅니다.")}>
					<Switch checked={failover.enabled} label={t("사용량 한도에 도달하면 전환")} disabled={busy} onchange={(v) => void saveFailover({ enabled: v })} />
				</SettingRow>
				<SettingRow label={t("로그아웃 시에도 전환")} dim={!failover.enabled} hint={t("현재 계정이 로그아웃된 상태일 때도 다음 계정으로 전환합니다.")}>
					<Switch checked={failover.onSignedOut} label={t("로그아웃 시에도 전환")} disabled={busy || !failover.enabled} onchange={(v) => void saveFailover({ onSignedOut: v })} />
				</SettingRow>
				{#if failover.enabled && switchable.length < 2}
					<p class="hint">{t("자동 전환에 사용할 수 있는 계정이 하나뿐입니다. 계정을 하나 더 추가해 로그인하면 자동 전환을 사용할 수 있습니다.")}</p>
				{/if}
			</section>
		{/if}
		<!-- a server from before CLI compaction settings sends none: the section is left out -->
		{#if agentInfo?.compaction && info?.compaction?.[agent]}
			<AcpCompactionSection name={agentName} caps={agentInfo.compaction} value={info.compaction[agent]} {busy} onsave={(change) => saveCompaction({ [agent]: change })} />
		{/if}

	{/if}
</div>

{#if network && networkProfile}
	{#key networkProfile.id}
		<AcpNetworkSheet name={networkProfile.label} proxy={networkProfile.proxy ?? ""} autoSwitch={networkProfile.autoSwitch !== false} switching={!!failover?.enabled}
			{busy} {error} oncheck={checkProxy} onsave={saveNetwork} onclose={() => (network = null)} />
	{/key}
{/if}

{#if sheet && sheetProfile}
	{#key `${sheet.profile}:${sheet.value}`}
		<AcpModelSheet value={sheet.value} cliName={sheet.cliName} description={sheet.description} caps={sheet.caps}
			options={sheetProfile.modelOptions?.[sheet.value] ?? {}} {busy} {error} onsave={saveModelOptions} onclose={() => (sheet = null)} />
	{/key}
{/if}

<style>
	.body { display: flex; flex-direction: column; gap: 24px; } /* sections 24 apart, like the API tab */
	section { display: flex; flex-direction: column; gap: 8px; }
	.set-group > .head { display: flex; align-items: center; gap: 8px; }
	.set-group > .head > :global(.btn) { margin-left: auto; }
	.head .count { font-size: var(--fs-xs); line-height: 20px; color: var(--text-faint); }
	.spinwrap { display: inline-flex; }
	/* the account cards: one page-tinted surface with hairlines between cards, as the API tab's connection list */
	.plist { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; background: var(--item-bg, var(--bg)); border-radius: var(--radius-sm); overflow: hidden; }
	.acct { display: flex; flex-direction: column; gap: 8px; padding: 12px; border-bottom: 1px solid var(--border); }
	.acct:last-child { border-bottom: 0; }
	.phead { display: flex; align-items: center; gap: 8px; min-height: 22px; } /* the 22px switch sets the row */
	.phead > :global(.badge) { flex: none; }
	/* name and account share one line; a long email wraps under the name */
	.pname { flex: 1; min-width: 0; display: flex; flex-wrap: wrap; align-items: baseline; column-gap: 8px; }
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
	section > .hint { margin: 0; }
	.status { display: flex; align-items: center; gap: 8px; }
	.msummary { display: inline-flex; align-items: center; gap: 8px; line-height: 20px; }
	.msummary .gone { color: var(--text-faint); }
	.actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
	.manage { margin-left: auto; display: inline-flex; align-items: center; gap: 4px; }
	.row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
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
	.device { align-self: flex-start; padding: 4px 8px; border-radius: var(--radius-xs); background: var(--bg-code); font-family: var(--mono); font-size: var(--fs-lg); line-height: 24px; font-weight: 700; letter-spacing: 0.1em; /* a code read off the screen and typed: spaced like the device-code UIs */ user-select: all; }
	.manual summary { cursor: pointer; font-size: var(--fs-xs); line-height: 20px; color: var(--text-dim); }
	.manual .cmd { margin-top: 8px; }
	.cmd { display: flex; align-items: center; gap: 8px; min-width: 0; }
	.cmd code { flex: 1; min-width: 0; overflow-x: auto; white-space: nowrap; padding: 4px 8px; border-radius: var(--radius-xs); background: var(--bg-code); font-family: var(--mono); font-size: var(--fs-xs); line-height: 20px; }
</style>
