<script lang="ts">
	import { thinkingLabel } from "../../lib/thinking";
	import { untrack } from "svelte";
	import Button from "../ui/Button.svelte";
	import { t } from "../../lib/i18n";
	import { reflow, rowIn, rowOut } from "../../lib/motion";
	import Icon from "../ui/Icon.svelte";
	import Notice from "../ui/Notice.svelte";
	import ServerModelField from "./ServerModelField.svelte";
	import { app } from "../../lib/store.svelte";
	import { PROBLEM_ROLE_LABEL, type ProblemRole } from "../../lib/settings-problems";
	import { Api, errorText } from "../../lib/api";
	import ProviderCard from "./ProviderCard.svelte";
	import { launchPreview } from "../settings/launch-preview";
	import { modelConnectionTab } from "../../lib/settings-search";
	import ConnectionForm, { localPresets } from "./ConnectionForm.svelte";
	import CompactionSection from "./CompactionSection.svelte";
	import SystemModelSection from "./SystemModelSection.svelte";
	import FallbackModelSection from "./FallbackModelSection.svelte";
	import ImageModelSection from "./ImageModelSection.svelte";
	import ProviderAccounts from "./ProviderAccounts.svelte";
	import ConnectModal from "../server/ConnectModal.svelte";
	import { takesTier, tierLabel } from "../../lib/service-tier";
	import { modelDisplayName } from "../../lib/model-name";
	import { isAcpProvider } from "../../lib/agent-family";
	import { fetchNamedModels, resolveLaunch } from "../../lib/session-launch";
	import { flash } from "../../lib/settings-focus";
	import { keepDraft } from "../../lib/settings-drafts.svelte";
	import type {
		ConfigurationInfo,
		CustomProvider,
		DefaultModelSelection,
		ModelInfo,
		ProviderInfo,
		ThinkingLevel,
	} from "../../lib/types";

	/**
	 * Model connection settings live on each server, so this talks to the chosen server directly, not only the open one.
	 * `part` picks what to show: "connections" (the API connections), "defaults" (the server-wide model choices: new
	 * chats, compaction, system, fallback, image, which take any model: API, PI SDK or an agent CLI), or "all" (both).
	 */
	let { serverId, part = "all" }: { serverId: string; part?: "all" | "connections" | "defaults" } = $props();
	const showConnections = $derived(part !== "defaults");
	const showDefaults = $derived(part !== "connections");
	const server = $derived(app.servers.find((s) => s.id === serverId));
	const problems = $derived(app.problemsOf(serverId));
	const link = $derived(app.links[serverId]);
	const defaultResult = $derived(link && resolveLaunch({ default: "server" }, link.launchChoices, link.models, link.serverDefault, undefined, link.endpointDefaults));
	/** A problem's row jumps to the broken field so it can be fixed without hunting for it. */
	const sections: Record<Exclude<ProblemRole, "default"> | ProblemRole, HTMLElement | undefined> = $state({ default: undefined, compaction: undefined, system: undefined, fallback: undefined });
	function goto(role: ProblemRole) {
		const el = sections[role];
		if (el) flash(el.querySelector<HTMLElement>("details.set-group") ?? el);
	}

	let cfg = $state<ConfigurationInfo | null>(null);
	let models = $state<ModelInfo[]>([]);
	/** Every connection the server runs (built-in, custom, agent CLIs), for their names; `cfg.providers` holds only custom ones. */
	let listed = $state<ProviderInfo[]>([]);
	/** Image models never run a chat: they are offered only as the image model. */
	const chatModels = $derived(models.filter((m) => !m.imageGeneration));
	// compaction, background tasks and the fallback run as API calls: the server refuses an agent CLI model for them
	const apiModels = $derived(chatModels.filter((m) => m.api !== "acp" && !isAcpProvider(m.provider)));
	let loading = $state(false);
	let loadError = $state("");
	let busy = $state(false);
	let keyFor = $state<string | null>(null);
	let keyValue = $state("");
	// a key typed for a connection and not saved yet survives leaving the section or Settings
	keepDraft(() => `provider-key:${serverId}`, () => (keyFor && keyValue ? { keyFor, keyValue } : null), (d) => ({ keyFor, keyValue } = d));

	/** The "add connection" picker, and a counter that makes the signed-in account list reload after it changes something. */
	let picking = $state(false);
	/** The edit dialog (ConnectionForm) of one custom connection; null = closed. Adding one is a step inside ConnectModal. */
	let form = $state<{ kind: "edit"; provider: CustomProvider } | null>(null);
	let accountsTick = $state(0);

	/* ---------- loading (per selected server) ---------- */

	let loadSeq = 0;
	/** `quiet` refreshes in place (config changed elsewhere): keeps the current list on screen instead of blanking it. */
	async function load(id: string, quiet = false) {
		const s = app.servers.find((x) => x.id === id);
		if (!quiet) {
			cfg = null;
			models = [];
			listed = [];
			form = null;
			keyFor = null;
		}
		loadError = "";
		if (!s) return;
		const seq = ++loadSeq;
		loading = !quiet;
		try {
			const api = new Api({ baseUrl: s.baseUrl, token: s.token });
			// CLI models named by their account, never the internal profile id; every connection by its name (group headers)
			const [c, m, p] = await Promise.all([api.configuration(), fetchNamedModels(api), api.providers().catch(() => [])]);
			if (seq !== loadSeq) return;
			cfg = c;
			models = m;
			listed = p;
		} catch (e) {
			if (seq !== loadSeq) return;
			loadError = errorText(e);
		} finally {
			if (seq === loadSeq) loading = false;
		}
	}

	$effect(() => {
		void load(serverId);
	});

	// Another client (or this one) changed the open server's configuration: keep the list current.
	let lastTick = app.configTick;
	$effect(() => {
		const tick = app.configTick;
		if (tick === lastTick || busy || form) return; // consume deferred updates only after the draft is closed
		if (serverId === app.serverId) void load(serverId, true);
		lastTick = tick;
	});

	function closeEditor(stale: boolean) {
		form = null;
		if (!stale) return;
		// Also applies to a non-active server without a config tick. A full load clears stale
		// cards synchronously so a quick second click cannot reopen the rejected revision.
		lastTick = app.configTick;
		void load(serverId);
	}

	const api = () => (server ? new Api({ baseUrl: server.baseUrl, token: server.token }) : null);

	/** After any change: refresh this view, and the app's own model list when it is the open server. */
	async function reload() {
		await load(serverId, true);
		if (serverId === app.serverId) await app.refreshProviders();
	}

	/* ---------- defaults ---------- */

	const providerList = $derived.by<ProviderInfo[]>(() => {
		const custom = (cfg?.providers ?? []).map((p) => ({ id: p.id, name: p.name, configured: p.configured, storedCredential: null, ...(p.icon ? { icon: p.icon } : {}) }));
		const ids = new Set(custom.map((p) => p.id));
		return [...custom, ...listed.filter((p) => !ids.has(p.id))];
	});
	const saved = $derived(cfg?.defaults ?? null);
	/** The model the chooser shows: the saved default, else the one new chats really get (the startup default), if any. */
	const shownModel = $derived(saved ?? cfg?.effectiveDefaults ?? null);
	const shownThinking = $derived<ThinkingLevel | null>(saved?.thinkingLevel ?? null);
	const shownInfo = $derived(shownModel ? models.find((m) => m.provider === shownModel.provider && m.id === shownModel.model) : undefined);

	/** The shown model's connection exists but has no usable key (its models are then missing from the list). */
	const shownNoKey = $derived(Boolean(shownModel) && providerList.some((p) => p.id === shownModel!.provider && !p.configured));

	/** The screen is rebuilt per server. A choice still queued when it closes must not follow the prop to the next one. */
	const home = untrack(() => serverId);
	/** Save a new default. The reasoning strength only travels with a model that has reasoning. */
	async function saveDefault(next: DefaultModelSelection | null) {
		const s = app.servers.find((x) => x.id === home);
		if (!s) return false;
		const a = new Api({ baseUrl: s.baseUrl, token: s.token });
		busy = true;
		try {
			const r = await a.setDefaultModel(next);
			if (cfg) cfg = { ...cfg, ...r };
			// The open server's new chats follow the default at once (the same refresh a provider change does).
			if (home === app.serverId) await app.refreshProviders();
			else await app.links[home]?.refreshCatalog();
			return true;
		} catch (e) {
			app.toast(t("기본 모델을 바꾸지 못했습니다: {error}", { error: errorText(e) }), "error");
			return false;
		} finally {
			busy = false;
		}
	}
	/** The model and its strength are one choice, saved together. */
	function pickDefault(c: DefaultModelSelection | null) {
		if (c && shownModel?.provider === c.provider && shownModel.model === c.model && saved?.serviceTier === undefined && c.serviceTier === (shownInfo?.defaultServiceTier ?? null)) {
			// Changing only thinking must not pin a previously inherited per-model speed.
			const { serviceTier: _tier, ...inherited } = c;
			return saveDefault(inherited);
		}
		return saveDefault(c);
	}

	/* ---------- provider actions ---------- */

	async function remove(p: CustomProvider) {
		const a = api();
		if (!a) return;
		busy = true;
		try {
			await a.deleteCustomProvider(p.id);
			await reload();
		} catch (e) {
			app.toast(t("삭제하지 못했습니다: {error}", { error: errorText(e) }), "error");
		} finally {
			busy = false;
		}
	}

	/** Ask the upstream for its model list now: new models are added, ones it no longer lists are marked. */
	let refreshingId = $state<string | null>(null);
	async function refreshModels(p: CustomProvider) {
		const a = api();
		if (!a || refreshingId) return;
		refreshingId = p.id;
		const before = new Set(p.models.map((m) => m.id));
		try {
			const r = await a.refreshCustomProvider(p.id);
			const added = r.models.filter((m) => !before.has(m.id)).length;
			const gone = r.models.filter((m) => m.unavailable).length;
			await reload();
			app.toast(
				added || gone
					? [added ? t("새 모델 {n}개", { n: added }) : "", gone ? t("사용 불가 {n}개", { n: gone }) : ""].filter(Boolean).join(" · ")
					: t("모델 목록이 최신입니다."),
				"ok",
			);
		} catch (e) {
			app.toast(t("모델 목록을 불러오지 못했습니다: {error}", { error: errorText(e) }), "error");
		} finally {
			refreshingId = null;
		}
	}

	/** Every connection with a key, one after another; one toast sums them up. */
	const ALL = "\0all";
	async function refreshAll() {
		const a = api();
		if (!a || refreshingId || !cfg) return;
		refreshingId = ALL;
		let added = 0, gone = 0;
		const failed: string[] = [];
		try {
			for (const p of cfg.providers.filter((x) => x.configured)) {
				const before = new Set(p.models.map((m) => m.id));
				try {
					const r = await a.refreshCustomProvider(p.id);
					added += r.models.filter((m) => !before.has(m.id)).length;
					gone += r.models.filter((m) => m.unavailable).length;
				} catch {
					failed.push(p.name);
				}
			}
			await reload();
			const parts = [added ? t("새 모델 {n}개", { n: added }) : "", gone ? t("사용 불가 {n}개", { n: gone }) : ""].filter(Boolean);
			if (failed.length) app.toast(t("모델 목록을 불러오지 못했습니다: {error}", { error: failed.join(", ") }), "error");
			else app.toast(parts.length ? parts.join(" · ") : t("모델 목록이 최신입니다."), "ok");
		} finally {
			refreshingId = null;
		}
	}

	async function saveKey(p: CustomProvider) {
		const a = api();
		if (!a || !keyValue.trim()) return;
		busy = true;
		try {
			await a.setCredential(p.id, keyValue.trim());
			keyFor = null;
			keyValue = "";
			await reload();
		} catch (e) {
			app.toast(t("키를 저장하지 못했습니다: {error}", { error: errorText(e) }), "error");
		} finally {
			busy = false;
		}
	}

	async function removeKey(p: CustomProvider) {
		const a = api();
		if (!a) return;
		busy = true;
		try {
			await a.removeCredential(p.id);
			await reload();
		} catch (e) {
			app.toast(t("키를 삭제하지 못했습니다: {error}", { error: errorText(e) }), "error");
		} finally {
			busy = false;
		}
	}
</script>

<div class="mc">
	{#if loading && !cfg}
		<p class="hint note">{t("불러오는 중…")}</p>
	{:else if loadError}
		<Notice tone="danger" onretry={() => load(serverId)}>{loadError}</Notice>
	{:else if cfg}
		{@const shownProblems = showDefaults ? problems : []}
		{#if shownProblems.length}
			<Notice tone="danger">
				<strong>{t("설정 문제 {n}", { n: shownProblems.length })}</strong>
				<ul class="problems">
					{#each shownProblems as p (p.role)}
						<li>
							<button type="button" class="jump" onclick={() => goto(p.role)}>{t(PROBLEM_ROLE_LABEL[p.role])}: {modelDisplayName(models, p.model.provider, p.model.model)} — {p.kind === "no-key" ? t("연결에 키가 없음") : t("모델을 찾을 수 없음")}</button>
							<button type="button" class="tap" onclick={() => app.openSettings(modelConnectionTab(p.model.provider, providerList), serverId)}>{t("연결 관리")}</button>
						</li>
					{/each}
				</ul>
			</Notice>
		{/if}
		{#if showConnections}
		<section class="set-group" data-focus="connections">
			<div class="head">
				<span class="section-label">{t("연결")}</span>
				{#if cfg.providers.some((p) => p.configured)}<Button size="sm" variant="ghost" disabled={busy || refreshingId !== null} title={t("업스트림에서 다시 불러오면 삭제한 모델도 다시 추가됩니다.")} onclick={refreshAll}><span class="spinwrap" class:spin={refreshingId === ALL}><Icon name="retry" /></span> {refreshingId === ALL ? t("불러오는 중…") : t("모든 연결 새로고침")}</Button>{/if}
			</div>
			{#if !form}
				<Button variant="dashed" onclick={() => (picking = true)}><Icon name="plus" /> {t("API 연결 추가")}</Button>
			{/if}
			<ProviderAccounts {serverId} refresh={accountsTick} onchange={() => void load(serverId)} />
			{#if cfg.providers.length}
				<div class="plist">
					{#each cfg.providers as p (p.id)}
						<div class="provwrap" animate:reflow in:rowIn out:rowOut>
							<ProviderCard
								models={chatModels}
								{serverId}
								{p}
								conn={server ? { baseUrl: server.baseUrl, token: server.token } : null}
								{busy}
								keying={keyFor === p.id}
								bind:keyValue
								refreshing={refreshingId === p.id}
								anyRefreshing={refreshingId !== null}
								ontogglekey={() => { keyFor = keyFor === p.id ? null : p.id; keyValue = ""; }}
								onsavekey={() => void saveKey(p)}
								onremovekey={() => removeKey(p)}
								onrefresh={() => refreshModels(p)}
								onedit={() => (form = { kind: "edit", provider: p })}
								onremove={() => remove(p)}
							/>
						</div>
					{/each}
				</div>
			{/if}
		</section>
		{/if}

		{#if showDefaults}
		<section class="set-group" bind:this={sections.default} data-focus="defaults">
			<div class="section-label">{t("새 대화 기본 모델")}</div>
			<p class="hint note">{t("직접 고른 연결이나 이 기기의 기본 연결이 있으면 그 연결의 모델이 우선합니다.")}</p>
			{#if link && !link.loadingLaunchProfiles && !busy}
				<p class="hint note" aria-live="polite">{defaultResult ? t("서버 설정에 따른 시작 결과: {model}", { model: launchPreview(defaultResult, link.models, link.launchChoices) }) : t("현재 새 대화에 사용할 수 있는 모델이 없습니다.")}</p>
			{/if}
			<ServerModelField
				{serverId}
				models={chatModels}
				providers={providerList}
				value={shownModel}
				level={shownThinking}
				tier={cfg?.effectiveDefaults?.serviceTier}
				speed
				allowUnset
				unsetLabel={t("서버 기본값")}
				placeholder={t("서버 기본값")}
				disabled={busy}
				label={t("새 대화 기본 모델")}
				onpick={pickDefault}
			/>
			{#if saved || shownNoKey || (shownModel && !shownInfo?.configured)}
				<p class="hint note">
					{#if shownNoKey || (shownInfo && !shownInfo.configured)}
						<span class="bad">{t("이 모델의 연결에 키가 없어 새 대화를 시작하지 못합니다. 키를 설정하거나 다른 모델을 고르세요.")}</span>
					{:else if shownModel && !shownInfo}
						<span class="bad">{t("이 모델을 찾을 수 없어 새 대화를 시작하지 못합니다. 연결이나 모델이 바뀌었는지 확인하고 다른 모델을 고르세요.")}</span>
					{:else if saved && shownInfo && !shownInfo.reasoning}
						{t("이 모델은 추론을 지원하지 않아 추론 강도는 쓰이지 않습니다.")}
					{:else if saved?.thinkingLevel}
						{t("새 대화는 추론 강도 {level}로 시작합니다.", { level: thinkingLabel(saved.thinkingLevel) })}
					{:else if saved}
						{t("추론 강도를 지정하지 않아 새 대화는 이 기기의 마지막 설정으로 시작합니다.")}
					{/if}
				</p>
			{/if}
			{#if takesTier(shownInfo)}
				<p class="hint note">{cfg?.effectiveDefaults?.serviceTier ? t("새 대화는 {tier} 속도로 시작합니다.", { tier: tierLabel(cfg.effectiveDefaults.serviceTier) }) : shownInfo?.openRouterTiers ? t("새 대화의 응답 속도는 OpenRouter 설정을 따릅니다.") : t("새 대화는 속도를 지정하지 않고 시작합니다.")}</p>
				{#if saved && saved.serviceTier !== undefined}
					<Button variant="ghost" size="sm" disabled={busy} onclick={() => { if (saved) { const { serviceTier: _tier, ...inherited } = saved; void saveDefault(inherited); } }}>{t("모델의 기본 속도 따르기")}</Button>
				{/if}
			{/if}
		</section>

		<div bind:this={sections.compaction}><CompactionSection {serverId} models={apiModels} providers={providerList} /></div>

		<div bind:this={sections.system}><SystemModelSection {serverId} models={apiModels} providers={providerList} /></div>

		<div bind:this={sections.fallback}><FallbackModelSection {serverId} models={apiModels} providers={providerList} /></div>

		<ImageModelSection {serverId} {models} providers={providerList} />
		{/if}

		{#if picking}
			<ConnectModal
				{serverId}
				locals={localPresets}
				taken={new Set(cfg.providers.map((x) => x.id))}
				onclose={() => (picking = false)}
				onchange={() => { accountsTick++; void load(serverId, true); }}
				onsaved={() => { picking = false; void reload(); }}
			/>
		{/if}

		{#if form}
			<!-- nested inside another (transformed) modal, so it lifts itself to <body> -->
			<ConnectionForm {api} start={form} onclose={closeEditor} onsaved={() => { form = null; void reload(); }} />
		{/if}
	{/if}
</div>


<style>

	.set-group > .head {
		display: flex;
		align-items: center;
		gap: 8px;
	}
	.set-group > .head > :global(.btn) {
		margin-left: auto;
	}
	.spinwrap {
		display: inline-flex;
	}
	.mc {
		display: flex;
		flex-direction: column;
		gap: 24px;
	}
	/* borderless page-tinted surface inside .set-group (no box-in-box, matching ListItem) */
	.plist {
		display: flex;
		flex-direction: column;
		background: var(--item-bg, var(--bg));
		border-radius: var(--radius-sm);
		overflow: hidden;
	}
	section {
		display: flex;
		flex-direction: column;
		gap: 8px;
	}
	.note {
		margin: 0;
	}
	.bad {
		color: var(--danger);
	}
	.problems {
		margin: 4px 0 0;
		padding: 0;
		list-style: none;
	}
	.jump {
		font: inherit;
		color: inherit;
		text-align: left;
		cursor: pointer;
		padding: 0;
		background: none;
		border: 0;
	}
	.jump::before {
		content: "•";
		margin-right: 8px;
	}
	@media (hover: hover) {
		.jump:hover {
			text-decoration: underline;
		}
	}
	.provwrap:last-child :global(.prov) {
		border-bottom: 0;
	}
</style>
