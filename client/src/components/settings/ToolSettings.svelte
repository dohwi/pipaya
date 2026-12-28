<script lang="ts">
	import { abortable } from "../../lib/abortable";
	import { untrack } from "svelte";
	import { t } from "../../lib/i18n";
	import { sortActiveFirst } from "../../lib/list-order";
	import { reflow } from "../../lib/motion";
	import { delegateModel, groupTools, roleModelPreview, toolLabel, toolTooltip, usableDelegateModel } from "../../lib/tool-settings";
	import { Api, errorText } from "../../lib/api";
	import { fetchNamedModels } from "../../lib/session-launch";
	import { modelRefHintOf, modelRefName } from "../../lib/model-name";
	import { app } from "../../lib/store.svelte";
	import type { DelegateMode, DelegatePolicy, DelegateRoles, ModelInfo, ProviderInfo, SubagentInfo, ToolsInfo } from "../../lib/types";
	import SubagentsPanel from "../agent/SubagentsPanel.svelte";
	import Badge from "../ui/Badge.svelte";
	import Button from "../ui/Button.svelte";
	import DialogBody from "../ui/DialogBody.svelte";
	import Icon from "../ui/Icon.svelte";
	import IconButton from "../ui/IconButton.svelte";
	import Notice from "../ui/Notice.svelte";
	import Modal from "../ui/Modal.svelte";
	import Segmented from "../ui/Segmented.svelte";
	import Select from "../ui/Select.svelte";
	import Switch from "../ui/Switch.svelte";
	import SettingRow from "../ui/SettingRow.svelte";

	/**
	 * Which agent tools are on for one server: read from and saved to that server only (not the open one, unless it is).
	 * Locked tools are shown but cannot be switched off.
	 */
	let { serverId }: { serverId: string } = $props();

	let cfg = $state<{ id: string; tools: ToolsInfo | null } | null>(null);
	let error = $state("");
	/** Delegate save errors show inside the delegate section, next to the switches that caused them. */
	let delegateError = $state("");

	const apiOf = (id: string) => {
		const s = app.servers.find((x) => x.id === id);
		return s ? new Api({ baseUrl: s.baseUrl, token: s.token }) : null;
	};

	/** What the server last said it holds: shown again when a save fails. */
	let held: typeof cfg = null;
	let loadSeq = 0;
	function load(id: string) {
		const seq = ++loadSeq;
		apiOf(id)
			?.configuration()
			// while a save is out, its own answer (or the read after it) is the newer one
			.then((c) => { if (seq === loadSeq && !saving) cfg = held = { id, tools: c.tools }; })
			.catch((e) => { if (seq === loadSeq) error = errorText(e); });
	}
	$effect(() => {
		void app.configTick;
		const id = serverId;
		error = "";
		untrack(() => load(id));
	});

	/**
	 * Each save sends the whole list, built from what is on screen, so they go out one by one in the order of the clicks.
	 * Only the last answer is shown; after a failure the server is asked what really holds.
	 */
	let saving = 0;
	let saves: Promise<unknown> = Promise.resolve();
	function saveTools(next: ToolsInfo, put: (a: Api) => Promise<ToolsInfo>, fail: (message: string) => void) {
		const id = serverId;
		cfg = { id, tools: next };
		saving++;
		saves = saves.then(async () => {
			let tools: ToolsInfo | null = null;
			try {
				tools = await put(apiOf(id)!);
				if (id === serverId) held = { id, tools };
			} catch (e) {
				if (id === serverId) fail(errorText(e));
			}
			if (--saving || id !== serverId) return;
			if (tools) cfg = { id, tools };
			else {
				if (held?.id === id) cfg = held;
				load(id);
			}
		});
	}

	/** A load that finished for another server is not this server's. */
	const shown = $derived(cfg && cfg.id === serverId ? cfg : null);

	let rolesRefresh = $state(0);
	let failedCatalog = $state<string | null>(null);
	const modelsStale = $derived(failedCatalog === serverId);
	let models = $state<{ id: string; list: ModelInfo[]; providers: ProviderInfo[] } | null>(null);
	$effect(() => {
		const id = serverId;
		const a = apiOf(id);
		if (!a) return;
		// CLI models named by their account, never the internal profile id; connections by name for the picker's groups
		void rolesRefresh;
		void app.configTick;
		return abortable((signal) => {
			const api = a.scoped(signal);
			return Promise.all([fetchNamedModels(api), api.providers()]);
		}, {
			ok: ([list, providers]) => {
				models = { id, providers, list: list.filter(delegateModel) };
				failedCatalog = null;
			},
			fail: () => (failedCatalog = id),
		});
	});
	const modelList = $derived(models && models.id === serverId ? models.list : []);
	const providerList = $derived(models && models.id === serverId ? models.providers : []);
	const modelsReady = $derived(models?.id === serverId && !modelsStale);
	const firstUsable = $derived(modelsReady && modelList.find(m => usableDelegateModel(m, providerList)));

	/** Compact global role summary + separate management modal (like ProviderCard -> ConnectionForm). */
	let rolesOpen = $state(false);
	let rolesData = $state<{ id: string; list: SubagentInfo[] | null } | null>(null);
	let modalCount = $state<{ on: number; total: number } | null>(null);

	$effect(() => {
		if (rolesOpen) return; // the modal has its own live list; read the summary again on close
		void app.skillsTick;
		void rolesRefresh;
		const id = serverId;
		const api = apiOf(id);
		if (!api) return;
		return abortable(signal => api.subagents(undefined, signal), {
			ok: r => (rolesData = { id, list: r.subagents.filter(x => x.scope === "global") }),
			fail: () => (rolesData = { id, list: null }),
		});
	});
	// If Settings was opened specifically for a role (e.g. from Graph view), open the management modal automatically.
	$effect(() => {
		const f = app.settingsFocus;
		if (f && (f.kind === "role" || f.kind === "roles")) rolesOpen = true;
	});
	const globalRoles = $derived(rolesData && rolesData.id === serverId ? rolesData.list : null);
	const rolesActive = $derived(globalRoles ? globalRoles.filter((r) => r.enabled).length : 0);
	const invalidRoles = $derived(globalRoles?.filter(r => r.enabled && roleModelPreview(r.model, modelList, providerList, modelsReady).invalid).length ?? 0);
	const rolesDisabled = $derived(globalRoles ? globalRoles.filter((r) => !r.enabled).length : 0);
	const rolesHint = $derived.by(() => {
		if (!globalRoles) return rolesData?.id === serverId ? t("목록을 불러오지 못했습니다") : "~/.agents/subagents";
		if (!globalRoles.length) return t("등록된 전역 역할이 없습니다. 관리 창에서 새 역할을 추가하세요.");
		const names = globalRoles.filter((r) => r.enabled).slice(0, 4).map((r) => r.name);
		const more = rolesActive > names.length ? ` +${rolesActive - names.length}` : "";
		return names.length ? `${names.join(", ")}${more}` : t("켜진 전역 역할이 없습니다.");
	});

	const modes: { id: DelegateMode; label: string }[] = [
		{ id: "defined", label: t("정의된 모델만") },
		{ id: "allowlist", label: t("허용 목록") },
		{ id: "any", label: t("자유") },
	];
	const modeHint: Record<DelegateMode, string> = {
		defined: t("서브에이전트는 역할 파일에 적힌 모델만 씁니다. 에이전트가 모델을 고르려 하면 거절됩니다"),
		allowlist: t("에이전트는 아래에서 켠 모델 중에서만 고를 수 있습니다"),
		any: t("에이전트가 연결된 모델 중 아무거나 고를 수 있습니다"),
	};
	const roleModes: { id: DelegateRoles; label: string }[] = [
		{ id: "defined", label: t("정의된 역할만") },
		{ id: "any", label: t("자유") },
	];
	const roleHint: Record<DelegateRoles, string> = {
		defined: t("역할 파일로 정의된 역할만 씁니다. 다른 이름은 거절됩니다"),
		any: t("파일 없는 이름도 허용합니다. 그 서브에이전트는 읽기 전용 도구만 쓰고 작업 내용이 곧 지침입니다"),
	};
	/** The choices, with the saved value among them even when an agent or the API set one in between. */
	const nums = (xs: number[], saved: number) => [...new Set([...xs, saved])].sort((a, b) => a - b).map((n) => ({ value: n, label: String(n) }));

	/** Like `nums`, with "no limit" (0) first on a server that knows it. */
	const limits = (xs: number[], saved: number, none: boolean, label: (n: number) => string = String) => [
		...(none ? [{ value: 0, label: t("제한 없음") }] : []),
		...nums(xs, saved).filter((o) => o.value > 0).map((o) => ({ ...o, label: label(o.value) })),
	];
	const minutes = (n: number) => t("{n}분", { n });

	function saveDelegate(patch: Partial<DelegatePolicy>) {
		const cur = shown?.tools?.delegate;
		if (!cur) return;
		const next = { ...cur, ...patch };
		// The server refuses this too (in English); say it in the UI language without the round trip.
		if (next.policy === "allowlist" && !next.models.length) {
			delegateError = t("허용 목록에는 모델이 하나 이상 필요합니다");
			return;
		}
		delegateError = "";
		saveTools({ ...shown!.tools!, delegate: next }, (a) => a.setDelegatePolicy(next), (m) => (delegateError = m));
	}
	const toggleModel = (key: string, on: boolean) => {
		const cur = shown?.tools?.delegate;
		if (cur) void saveDelegate({ models: on ? [...cur.models, key] : cur.models.filter((m) => m !== key) });
	};

	function save(name: string, on: boolean, approvalMode?: ToolsInfo["approvalMode"]) {
		if (!shown?.tools) return;
		const before = shown.tools;
		const disabled = on ? before.disabled.filter((n) => n !== name) : [...new Set([...before.disabled, name])];
		error = "";
		saveTools({ ...before, disabled, approvalMode: approvalMode ?? before.approvalMode }, (a) => a.setDisabledTools(disabled, approvalMode), (m) => (error = m));
	}
	const toolList = $derived(shown?.tools ? groupTools(shown.tools) : null);
	type AllowlistRow = { key: string; label: string; switchLabel: string; hint: string; on: boolean; missing: boolean };
	const allowlistRows = $derived.by((): AllowlistRow[] => {
		const d = shown?.tools?.delegate;
		if (!modelsReady || !d || d.policy !== "allowlist") return [];
		const present: AllowlistRow[] = modelList.map((m) => {
			const key = `${m.provider}/${m.id}`;
			const missing = !usableDelegateModel(m, providerList);
			// an agent CLI model is told apart by its account ("<CLI> - me@x.com"), not by its id, which holds the internal profile id
			// "any account" (`*/<model>`) is named by its CLI: its id is no name to show
			const cliName = m.acpAuto ? (providerList.find((p) => p.id === m.provider)?.name ?? m.provider) : undefined;
			return { key, label: m.name.trim() || m.id, switchLabel: m.account ? `${m.account} · ${m.name}` : cliName ? `${cliName} · ${m.name}` : m.name.trim() || key, hint: [m.account ?? cliName ?? key, missing && t("모델 사용 불가")].filter(Boolean).join(" · "), on: d.models.includes(key), missing };
		});
		const known = new Set(present.map((r) => r.key));
		const missing: AllowlistRow[] = d.models
			.filter((key) => !known.has(key))
			// an agent CLI model's key holds the account's internal id: it is named by what is left of it
			.map((key) => { const label = modelRefHintOf(key) || modelRefName([], key); return { key, label, switchLabel: label, hint: t("연결에서 사라진 모델"), on: true, missing: true }; });
		return sortActiveFirst([...present, ...missing], (r) => (!r.on ? 2 : r.missing ? 1 : 0));
	});
</script>

<section class="set-group" data-focus="tools" aria-label={t("에이전트 도구")}>
	<!-- The tab names this section visually; keep its search jump target. -->
	<span class="section-label sr-only">{t("에이전트 도구")}</span>
	<p class="hint tool-note">{t("이 서버의 기본값입니다. 대화나 탭을 우클릭해 세션 설정에서 따로 바꿀 수 있습니다.")}</p>
	{#if toolList}
		{#each toolList as group (group.id)}
			<div class="tool-group" role="group" aria-label={t(group.label)}>
				<div class="tool-group-title">{t(group.label)}</div>
				{#if group.locked.length}
					<div class="locked-tools">
						<div class="hint locked-names">
							{#each group.locked as name, i (name)}
								<!-- svelte-ignore a11y_no_noninteractive_tabindex: tool search can focus this summary item, but Tab skips it -->
								<span class="mono" tabindex="-1" data-tool={name} aria-label={`${toolLabel(name)} (${name}) · ${t("항상 켜짐")}`} data-tip={toolTooltip(name)}>{name}</span>{i < group.locked.length - 1 ? ", " : ""}
							{/each}
						</div>
						<Badge size="sm">{t("항상 켜짐")}</Badge>
					</div>
				{/if}
				{#each group.rows as row (row.name)}
					<div class="tool-row" data-tool={row.name} data-tip={row.name === "ask_user" && shown?.tools?.approvalMode ? undefined : toolTooltip(row.name)}>
						{#if row.name === "ask_user" && shown?.tools?.approvalMode}
							{@const mode = shown.tools.approvalMode}
							{@const legacy = !row.on && mode !== "off"}
							<SettingRow label={t("질문 및 승인")} hint={legacy ? t("기존 설정은 질문만 꺼져 있습니다. 자동 승인하려면 끄기를 선택하세요.") : mode === "always" ? t("도구를 실행할 때마다 서버 소유자에게 묻습니다.") : mode === "off" ? t("소유자가 직접 보낸 요청은 세션 홈·서버 설정 변경과 CLI 일회성 권한까지 자동 승인합니다.") : t("중요한 작업만 묻습니다. 끄면 소유자의 직접 요청은 서버 변경과 CLI 실행까지 자동 승인합니다.")}>
								<Segmented manual size="sm" full={false} label={t("질문 및 승인")} value={legacy ? null : mode}
									options={[{ id: "off" as const, label: t("끄기"), title: t("소유자가 직접 보낸 요청은 세션 홈·서버 설정 변경과 CLI 일회성 권한까지 자동 승인합니다.") }, { id: "smart" as const, label: t("필요할 때만") }, { id: "always" as const, label: t("모두 묻기") }]}
									onchange={(choice) => save(row.name, choice !== "off", choice)} />
							</SettingRow>
						{:else}
							<SettingRow label={toolLabel(row.name)}>
								<Switch checked={row.on} label={toolLabel(row.name)} onchange={(on) => void save(row.name, on)} />
							</SettingRow>
						{/if}
					</div>
				{/each}
			</div>
		{/each}
		{#if toolList.some(({ rows }) => rows.length > 0)}
			<p class="hint tool-note">{t("CLI(ACP) 대화에서는 협업·자동화·이미지 생성·앱 도구만 쓸 수 있습니다.")}</p>
		{/if}
	{:else if !error}
		<span class="hint">{shown ? t("이 서버는 아직 이 기능을 지원하지 않습니다. 서버를 업데이트하세요") : t("불러오는 중…")}</span>
	{/if}
	{#if error}<span class="hint danger" role="alert">{error}</span>{/if}
</section>

{#if shown?.tools?.delegate && shown.tools.toggleable.includes("delegate")}
	{@const d = shown.tools.delegate}
	{@const none = d.stallMinutes !== undefined}
	<section class="set-group" data-focus="delegate">
		<div class="section-label">{t("서브에이전트 위임 설정")}</div>
		<SettingRow label={t("서브에이전트 역할")} hint={roleHint[d.roles]}>
			<Segmented size="sm" full={false} label={t("서브에이전트 역할 선택")} value={d.roles} options={roleModes} onchange={(id) => saveDelegate({ roles: id })} />
		</SettingRow>
		<SettingRow label={t("서브에이전트 모델")} hint={modeHint[d.policy]}>
			<Segmented size="sm" full={false} label={t("서브에이전트 모델 선택")} value={d.policy} options={modes} onchange={(id) => saveDelegate({ policy: id, ...(id === "allowlist" && !d.models.length && firstUsable ? { models: [`${firstUsable.provider}/${firstUsable.id}`] } : {}) })} />
		</SettingRow>
		{#if modelsStale}<Notice size="sm" tone="warn" onretry={() => rolesRefresh++}>{t("모델 목록을 확인하지 못했습니다. 새로고침해 주세요.")}</Notice>{/if}
		{#if d.policy === "allowlist"}
			{#each allowlistRows as r (r.key)}
				<div animate:reflow>
					<SettingRow label={r.label} hint={r.hint} dim={r.missing}>
						<Switch checked={r.on} disabled={r.missing && !r.on} label={r.switchLabel} onchange={(on) => toggleModel(r.key, on)} />
					</SettingRow>
				</div>
			{/each}
		{/if}
		{#if delegateError}<span class="hint danger" role="alert">{delegateError}</span>{/if}
		<SettingRow label={t("동시에 실행할 서브에이전트")} hint={t("한 대화에서 동시에 돌 수 있는 수")}>
			<Select size="sm" width="112px" label={t("동시에 실행할 서브에이전트")} value={d.maxConcurrent} options={nums([1, 2, 3, 4, 6, 8], d.maxConcurrent)} onchange={(n) => saveDelegate({ maxConcurrent: n })} />
		</SettingRow>
		<SettingRow label={t("실행당 위임 횟수")} hint={t("에이전트가 한 번 일하는 동안 부를 수 있는 횟수")}>
			<Select size="sm" width="112px" label={t("실행당 위임 횟수")} value={d.maxCalls} options={limits([12, 20, 30, 50, 100, 200], d.maxCalls, none)} onchange={(n) => saveDelegate({ maxCalls: n })} />
		</SettingRow>
		<SettingRow label={t("서브에이전트 최대 모델 호출")} hint={t("역할 파일이 더 크게 적어도 이 값을 넘지 않습니다")}>
			<Select size="sm" width="112px" label={t("서브에이전트 최대 모델 호출")} value={d.maxTurns} options={limits([12, 20, 30, 50, 100, 200], d.maxTurns, none)} onchange={(n) => saveDelegate({ maxTurns: n })} />
		</SettingRow>
		{#if d.maxMinutes !== undefined}
			<SettingRow label={t("서브에이전트 제한 시간")} hint={t("시간이 다 되면 멈추고 그때까지의 결과를 알립니다")}>
				<Select size="sm" width="112px" label={t("서브에이전트 제한 시간")} value={d.maxMinutes} options={limits([5, 10, 15, 30, 60, 120, 240], d.maxMinutes, none, minutes)} onchange={(n) => saveDelegate({ maxMinutes: n })} />
			</SettingRow>
		{/if}
		{#if d.stallMinutes !== undefined}
			<SettingRow label={t("응답 없는 서브에이전트 중단")} hint={t("이 시간 동안 모델 출력이나 도구 진행이 없으면 멈춥니다. 도구 실행 중이거나 모델 순서를 기다릴 때는 최소 31분을 기다립니다")}>
				<Select size="sm" width="112px" label={t("응답 없는 서브에이전트 중단")} value={d.stallMinutes} options={nums([5, 10, 15, 30, 60], d.stallMinutes).map((o) => ({ ...o, label: minutes(o.value) }))} onchange={(n) => saveDelegate({ stallMinutes: n })} />
			</SettingRow>
		{/if}
	</section>

	<section class="set-group" data-focus="roles">
		<div class="section-label">{t("서브에이전트 역할")}</div>
		<div class="roles-card">
			<div class="roles-info">
				<div class="roles-head">
					<span class="roles-count">
						{#if !globalRoles}
							{rolesData?.id === serverId ? "~/.agents/subagents" : "…"}
						{:else if !globalRoles.length}
							{t("전역 역할 없음")}
						{:else}
							{t("전역 역할 {n}개", { n: rolesActive })}
						{/if}
					</span>
					{#if invalidRoles}<Badge size="sm" tone="warn">{t("모델 사용 불가")} {invalidRoles}</Badge>{/if}
					{#if rolesDisabled}
						<Badge size="sm">{t("꺼짐 {n}개", { n: rolesDisabled })}</Badge>
					{/if}
				</div>
				<span class="hint mono">{rolesHint}</span>
			</div>
			<Button size="sm" onclick={() => (rolesOpen = true)}><Icon name="widgets" /> {t("역할 관리")}</Button>
		</div>
	</section>
{/if}

{#if rolesOpen}
	<Modal
		onclose={() => (rolesOpen = false)}
		title={t("서브에이전트 역할")}
		sub={modalCount ? `${t("{total}개 중 {on}개 사용", modalCount)} · ~/.agents/subagents` : "~/.agents/subagents"}
		width="xl"
		maxHeight="760px"
		layer={2}
		portal
		safeArea
	>
		{#snippet headerActions()}
			<IconButton icon="retry" label={t("새로고침")} tip onclick={() => rolesRefresh++} />
		{/snippet}
		<DialogBody gap>
			<SubagentsPanel {serverId} models={modelList} {modelsReady} {modelsStale} providers={providerList} globalOnly refresh={rolesRefresh} bind:count={modalCount} bare />
		</DialogBody>
	</Modal>
{/if}

<style>
	section {
		display: flex;
		flex-direction: column;
		gap: 8px;
	}
	.tool-group {
		border-top: 1px solid var(--border);
		padding-top: 8px;
		min-width: 0;
	}
	.locked-tools {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 16px;
		padding-block: 4px;
	}
	.locked-tools :global(.badge) {
		flex: none;
	}
	.locked-names {
		min-width: 0;
		line-height: 16px;
		overflow-wrap: anywhere;
	}
	.tool-group-title {
		color: var(--text-dim);
		font-size: var(--fs-sm);
		font-weight: 600;
		line-height: 20px;
	}
	.tool-row {
		display: grid;
		align-items: center;
		min-height: 36px;
		padding-block: 4px;
		overflow-wrap: anywhere;
	}
	.tool-note {
		margin: 0;
		line-height: 16px;
	}
	@media (pointer: coarse) {
		.tool-row {
			min-height: 44px; /* match Switch's 44px touch target without overlapping its neighbours */
		}
		.tool-row :global(.sw.tap::after) {
			/* Grow to the left, not past the shared right edge. */
			inset-inline-start: auto;
			inset-inline-end: 0;
			transform: translateY(-50%);
		}
	}
	.roles-card {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
	}
	.roles-card > :global(.btn) {
		flex: none;
	}
	.roles-info {
		display: flex;
		flex-direction: column;
		gap: 4px;
		min-width: 0;
	}
	.roles-head {
		display: flex;
		align-items: center;
		gap: 8px;
		flex-wrap: wrap;
	}
	.roles-count {
		font-size: var(--fs-md);
		font-weight: 500;
		line-height: 20px;
	}
	.roles-info .hint {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
</style>
