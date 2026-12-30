<script lang="ts">
	import { thinkingLabel } from "../../lib/thinking";
	import { CATALOG_ID_MAX } from "@shared/catalog-id";
	import { catalogIdError, catalogIdHint } from "../../lib/catalog-id";
	import { untrack } from "svelte";
	import { keepDraft, ParkedForms } from "../../lib/settings-drafts.svelte";
	import Badge from "../ui/Badge.svelte";
	import InlineFacts from "../ui/InlineFacts.svelte";
	import Button from "../ui/Button.svelte";
	import Icon from "../ui/Icon.svelte";
	import ConfirmButton from "../ui/ConfirmButton.svelte";
	import EmptyState from "../ui/EmptyState.svelte";
	import FilterChip from "../ui/FilterChip.svelte";
	import FormField from "../ui/FormField.svelte";
	import ExtrasIntro from "../ui/ExtrasIntro.svelte";
	import ListBack from "../ui/ListBack.svelte";
	import ListGroup from "../ui/ListGroup.svelte";
	import RoleModelLogo from "./RoleModelLogo.svelte";
	import { brandOf } from "../../lib/brand";
	import ItemIcon from "../ui/ItemIcon.svelte";
	import ItemIconButton from "../ui/ItemIconButton.svelte";
	import ListItem from "../ui/ListItem.svelte";
	import ServerModelField from "../models/ServerModelField.svelte";
	import Notice from "../ui/Notice.svelte";
	import Segmented from "../ui/Segmented.svelte";
	import Select from "../ui/Select.svelte";
	import Switch from "../ui/Switch.svelte";
	import { abortable } from "../../lib/abortable";
	import { Api, errorText } from "../../lib/api";
	import { listDetail } from "../../lib/dialog";
	import { backSteps, backTrail } from "../../lib/back-steps.svelte";
	import { t } from "../../lib/i18n";
	import { initialListScope, sortActiveFirst } from "../../lib/list-order";
	import { reflow, rowIn, rowOut } from "../../lib/motion";
	import { app } from "../../lib/store.svelte";
	import { splitModelRef } from "../../lib/model-name";
	import { roleModelPreview } from "../../lib/tool-settings";
	import type { ModelInfo, ProviderInfo, SubagentInfo, SubagentList, ThinkingLevel } from "../../lib/types";

	/**
	 * The subagent roles `delegate` can start: the files in `~/.agents/subagents` (global) and the default working folder's
	 * `.agents/subagents` (project), listed, added, edited and removed here. The server writes the role files; a role changed
	 * by hand on disk shows up here by itself. Shown in the settings (project scope = the default working folder) and in the
	 * footer's dialog (`cwd` = that conversation's folder). `bare` drops the settings-card chrome for use inside a dialog. `globalOnly` (the settings) shows and saves only global roles.
	 */
	let { serverId, models, modelsReady, modelsStale, providers = [], cwd, bare = false, globalOnly = false, refresh = 0, count = $bindable(null) }: { serverId: string; models: ModelInfo[]; modelsReady: boolean; modelsStale: boolean; providers?: ProviderInfo[]; cwd?: string; bare?: boolean; globalOnly?: boolean; refresh?: number; count?: { on: number; total: number } | null } = $props();

	const server = $derived(app.servers.find((s) => s.id === serverId));
	const preview = (ref?: string) => roleModelPreview(ref, models, providers, modelsReady && !modelsStale);
	const api = $derived(server ? new Api({ baseUrl: server.baseUrl, token: server.token }) : null);

	let data = $state<{ id: string; list: SubagentList } | null>(null);
	let loadError = $state("");
	let error = $state("");
	let busy = $state(false);
	const list = $derived(data && data.id === serverId ? data.list : null);
	const listedRoles = $derived(list?.subagents.filter(r => !globalOnly || r.scope === "global") ?? []);
	// the dialog's header says how many are on
	$effect(() => { count = list ? { on: listedRoles.filter(r => r.enabled).length, total: listedRoles.length } : null; });

	// Re-read when the server changes, and when role files change on disk (the same `skills_updated` event the file watcher sends).
	$effect(() => {
		void app.skillsTick;
		void refresh; // the dialog's refresh button
		const id = serverId;
		const a = api;
		const dir = cwd;
		if (!a) return;
		return abortable((signal) => a.scoped(signal).subagents(dir), {
			ok: (list) => {
				tab ??= initialListScope(list.subagents);
				data = { id, list };
				loadError = "";
			},
			fail: (e) => (loadError = errorText(e)),
		});
	});

	/* ---------- form ---------- */
	type Form = {
		/** null = a new role */
		original: string | null;
		name: string;
		scope: "global" | "project";
		description: string;
		model: string;
		thinking: ThinkingLevel | null;
		tools: string[];
		maxTurns: number;
		prompt: string;
	};
	let form = $state<Form | null>(null);
	const formModel = $derived(preview(form?.model));
	// A restored draft picks its own tab; otherwise wait for the first successful load.
	const draftKey = () => `subagent:${JSON.stringify([serverId, cwd, globalOnly])}`;
	keepDraft(draftKey, () => form, (f) => (form = f));
	const parked = new ParkedForms<Form>(draftKey);
	const formId = (f: Form) => (f.original ? `edit:${f.scope}:${f.original}` : "add");
	const openForm = (fresh: Form) => (form = parked.open(formId(fresh), fresh));
	function backToList() {
		if (form) parked.park(formId(form), form);
		form = null;
	}

	let tab = $state<Form["scope"] | null>(untrack(() => globalOnly ? "global" : form?.scope ?? null));
	backTrail({ place: () => tab, key: (p) => p, restore: (p) => (tab = p), ready: () => !busy });
	backSteps(() => (form ? 1 : 0), backToList, () => !busy);

	const DEFAULT_TOOLS = ["read", "grep", "glob", "ls"];
	function add() {
		error = "";
		openForm({ original: null, name: "", scope: current.scope, description: "", model: "", thinking: null, tools: DEFAULT_TOOLS, maxTurns: list?.defaultTurns ?? 30, prompt: "" });
	}
	function edit(r: SubagentInfo) {
		error = "";
		openForm({ original: r.name, name: r.name, scope: r.scope, description: r.description, model: r.model ?? "", thinking: (r.thinking as ThinkingLevel | undefined) ?? null, tools: r.tools, maxTurns: r.maxTurns, prompt: r.prompt });
	}

	const splitModel = (spec: string) => {
		const i = spec.indexOf("/");
		return i > 0 ? { provider: spec.slice(0, i), model: spec.slice(i + 1) } : null;
	};
	const toggleTool = (name: string) => {
		if (form) form.tools = form.tools.includes(name) ? form.tools.filter((x) => x !== name) : [...form.tools, name];
	};
	const turnOptions = (n: number) => [...new Set([...(list?.defaultTurns === 0 ? [0] : []), 5, 12, 20, 30, 50, 100, 200, n])].sort((a, b) => a - b).map((v) => ({ value: v, label: v ? String(v) : t("제한 없음") }));

	async function run(job: (a: Api) => Promise<SubagentList>): Promise<boolean> {
		const a = api;
		if (!a || busy) return false;
		busy = true;
		error = "";
		try {
			data = { id: serverId, list: await job(a) };
			return true;
		} catch (e) {
			error = errorText(e);
			return false;
		} finally {
			busy = false;
		}
	}
	async function submit(e: Event) {
		e.preventDefault();
		const f = form;
		if (!f) return;
		if (!f.original) {
			error = catalogIdError("subagent", f.name);
			if (error) return;
		}
		const body = { description: f.description, ...(f.model ? { model: f.model, ...(f.thinking ? { thinking: f.thinking } : {}) } : {}), tools: f.tools, maxTurns: f.maxTurns, prompt: f.prompt };
		const ok = await run((a) => (f.original ? a.saveSubagent(f.original, f.scope, body, cwd) : a.createSubagent(f.name, f.scope, body, cwd)));
		if (ok) form = null;
	}
	const toggle = (r: SubagentInfo, on: boolean) => run((a) => a.setSubagentEnabled(r.name, r.scope, on, cwd));
	async function removeAndClose(r: SubagentInfo) {
		if (await run((a) => a.deleteSubagent(r.name, r.scope, cwd))) form = null;
	}
	const editingRole = $derived(form?.original ? (list?.subagents.find((x) => x.name === form?.original && x.scope === form?.scope) ?? null) : null);

	const scopeText = (s: "global" | "project") => (s === "global" ? t("전역") : t("프로젝트"));
	/** Project roles first (they win), then global ones. Both tabs always exist so the counts stay visible. */
	const groups = $derived(
		(globalOnly ? (["global"] as const) : (["project", "global"] as const))
			.map((scope) => ({
				scope,
				items: sortActiveFirst(
					listedRoles.filter((r) => r.scope === scope),
					(r) => (!r.enabled ? 2 : r.overridden ? 1 : 0),
				),
				path: scope === "project" ? tilde(list?.projectDir ?? "") : "~/.agents/subagents",
			})),
	);
	const current = $derived(groups.find((g) => g.scope === tab) ?? groups[0]);
	/** `~` for the home folder, and a long path loses its front (the end is the part that tells folders apart). */
	const tilde = (p: string) => {
		const h = p.replace(/^\/home\/[^/]+/, "~");
		return h.length > 44 ? `…${h.slice(-43)}` : h;
	};
	const scopeHint = $derived(form?.scope === "project" ? (list?.projectDir ?? "") : "~/.agents/subagents");
</script>

<section class:set-group={!bare} class:bare use:listDetail={form ? (form.original ? `edit:${form.original}` : "add") : null} data-focus="roles">
	{#if !bare && !form}<div class="section-label">{t("서브에이전트 역할")}</div>{/if}
	{#if !form}
		<ExtrasIntro
			what={t("에이전트가 delegate 도구로 일을 맡길 수 있는 서브에이전트입니다. 각자 모델, 도구, 지침을 따로 가집니다.")}
			how={t("역할마다 폴더를 만들고 SUBAGENT.md에 지침을 적습니다. 같은 폴더에 icon.png를 넣으면 아이콘이 표시됩니다.")}
		/>
	{/if}
	{#if modelsStale}<Notice tone="warn">{t("모델 목록을 확인하지 못했습니다. 새로고침해 주세요.")}</Notice>{/if}
	{#if loadError}<Notice tone="warn">{loadError}</Notice>{/if}
	{#if error}<Notice tone="warn">{error}</Notice>{/if}

	{#if form}
		<form class="form" onsubmit={submit}>
			<ListBack title={form.original ? t("서브에이전트 역할 수정") : t("서브에이전트 역할 추가")} onclick={backToList} disabled={busy} />
			{#if form.original}
				<div class="ftitle">
					{#if editingRole}
						{@const ref = splitModelRef(editingRole.model ?? "")}
						{#snippet logo()}<RoleModelLogo model={editingRole.model ?? ""} size={28} />{/snippet}
						<ItemIconButton {serverId} kind="role" id={`${editingRole.scope}/${editingRole.name}`} {cwd} {refresh} off={!editingRole.enabled || editingRole.overridden} placeholder={brandOf(ref.provider, ref.id) ? logo : undefined} />
					{/if}
					<div class="identity">
						<span class="name mono">{form.original}</span>
						<InlineFacts items={[scopeText(form.scope)]} />
					</div>
					{#if editingRole}
						<Switch checked={editingRole.enabled} disabled={busy} onchange={(on) => toggle(editingRole, on)} label={editingRole.name} />
					{/if}
				</div>
			{:else}
				<FormField label={t("이름")} hint={catalogIdHint("subagent")}>
					<input class="field mono" bind:value={form.name} placeholder="reviewer" maxlength={CATALOG_ID_MAX.subagent} autocomplete="off" autocapitalize="off" spellcheck="false" required />
				</FormField>
				{#if !globalOnly}
					<FormField label={t("저장 위치")} group hint={scopeHint}>
						<Segmented
							label={t("저장 위치")}
							value={form.scope}
							options={[{ id: "global", label: t("전역") }, { id: "project", label: t("프로젝트") }]}
							onchange={(id) => { if (form) form.scope = id; }}
						/>
					</FormField>
				{/if}
			{/if}
			<FormField label={t("설명")} hint={t("에이전트가 이 역할을 언제 고를지 알려 주는 한두 문장")}>
				<input class="field" bind:value={form.description} maxlength="500" autocomplete="off" />
			</FormField>
			<FormField label={t("지침")}>
				<!-- Chromium reveals the caret, not the whole eight-line field, on Tab. Keep its lower edge and halo in view. -->
				<textarea class="field mono area" onfocus={(e) => e.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest" })} bind:value={form.prompt} rows="8" placeholder={t("이 서브에이전트가 할 일, 지킬 규칙, 답하는 형식")} spellcheck="false"></textarea>
			</FormField>
			<FormField label={t("모델")} group hint={formModel.invalid ? t("사용할 수 없는 모델입니다: {model}", { model: formModel.hint }) : form.model && !form.model.includes("/") ? formModel.hint : t("비워 두면 호출한 대화의 모델로 실행합니다")}>
				<ServerModelField
					{serverId}
					{models}
					{providers}
					value={splitModel(form.model)}
					invalid={formModel.invalid}
					shownName={form.model ? formModel.name : undefined}
					level={form.thinking}
					allowUnset
					unsetLabel={t("호출한 대화의 모델")}
					placeholder={t("호출한 대화의 모델")}
					disabled={busy || !modelsReady || modelsStale}
					label={t("서브에이전트 모델")}
					onpick={(c) => { if (form) { form.model = c ? `${c.provider}/${c.model}` : ""; form.thinking = c?.thinkingLevel ?? null; } }}
				/>
			</FormField>
			<FormField label={t("쓸 수 있는 도구")} group>
				<div class="chips" role="group" aria-label={t("쓸 수 있는 도구")}>
					{#each list?.tools ?? [] as name (name)}
						<FilterChip size="sm" mono on={form.tools.includes(name)} title={name} onclick={() => toggleTool(name)}><span class="flbl">{name}</span></FilterChip>
					{/each}
				</div>
			</FormField>
			<FormField label={t("최대 모델 호출")} group hint={t("한 번 일하는 동안 모델을 부를 수 있는 횟수 (위의 상한을 넘지 않습니다)")}>
				<Select width="120px" label={t("최대 모델 호출")} value={form.maxTurns} options={turnOptions(form.maxTurns)} onchange={(n) => { if (form) form.maxTurns = n; }} />
			</FormField>
			<div class="actions form-actions">
				{#if editingRole}
					<ConfirmButton danger confirmLabel={t("정말 삭제")} onconfirm={() => removeAndClose(editingRole)} disabled={busy}>{t("삭제")}</ConfirmButton>
				{/if}
				<div class="actions-end">
					<Button onclick={() => (form = null)} disabled={busy}>{t("취소")}</Button>
					<Button variant="primary" type="submit" disabled={busy}>{t("저장")}</Button>
				</div>
			</div>
		</form>
	{:else if list}
		<div class="groups">
		{#if !globalOnly}
		<Segmented
			tabs
			label={t("적용 범위")}
			value={tab}
			onchange={(id) => (tab = id)}
			options={groups.map((g) => ({ id: g.scope, label: `${scopeText(g.scope)} ${g.items.filter((r) => r.enabled).length}/${g.items.length}` }))}
		/>
		{/if}
		{#each [current] as g (g.scope)}
			<ListGroup title={scopeText(g.scope)} count={globalOnly ? t("{on}/{total}개 사용", { on: g.items.filter((r) => r.enabled).length, total: g.items.length }) : undefined} path={g.path}>
				<ul class="list">
					{#each g.items as r (`${r.scope}/${r.name}`)}
						{@const model = preview(r.model)}
						{@const ref = splitModelRef(r.model ?? "")}
						<li animate:reflow in:rowIn out:rowOut data-role={r.name}>
							{#snippet placeholder()}<RoleModelLogo model={r.model ?? ""} size={28} />{/snippet}
							<ListItem off={!r.enabled || r.overridden} listKey="edit:{r.name}" onopen={() => edit(r)}>
								{#snippet lead()}
									<ItemIcon {serverId} kind="role" id={`${r.scope}/${r.name}`} {cwd} {refresh} off={!r.enabled || r.overridden} large placeholder={brandOf(ref.provider, ref.id) ? placeholder : undefined} />
								{/snippet}
								{#snippet title()}
									<span class="role-heading">
										<span class="name mono">{r.name}</span>
										{#if model.invalid}<Badge size="sm" tone="warn" title={model.hint}>{t("모델 사용 불가")}</Badge>{/if}
										<span class="role-meta">
											<span class="role-model" class:invalid={model.invalid} data-tip={model.hint}>{model.name}</span>
											<span aria-hidden="true">·</span>
											<span>{t("도구 {n}개", { n: r.tools.length })}</span>
										</span>
									</span>
									{#if r.enabled && r.overridden}<Badge size="sm" tone="warn">{t("프로젝트 역할이 우선")}</Badge>{/if}
								{/snippet}
								{#snippet sub()}
									{@const summary = r.description || [thinkingLabel(r.thinking), r.maxTurns > 0 && t("최대 {n}회", { n: r.maxTurns })].filter(Boolean).join(" · ")}
									<span data-tip={summary}>{summary}</span>
								{/snippet}
								{#snippet trail()}<Switch checked={r.enabled} disabled={busy} onchange={(on) => toggle(r, on)} label={r.name} />{/snippet}
							</ListItem>
						</li>
					{:else}
						<EmptyState as="li">{t("등록된 서브에이전트 역할이 없습니다.")}</EmptyState>
					{/each}
				</ul>
			</ListGroup>
		{/each}
		</div>
		<Button variant="dashed" data-list-key="add" onclick={add}><Icon name="plus" /> {t("서브에이전트 역할 추가")}</Button>
	{:else if !loadError}
		<EmptyState loading />
	{/if}
</section>

<style>
	section { display: flex; flex-direction: column; gap: 8px; }
	.bare { gap: var(--dlg-gap); }
	/* in the settings the heading is 8px above the text, and the text is 16px above the groups (the dialog spacing) */
	section:not(.bare) > :global(.intro) { margin-bottom: 8px; }
	.groups { display: flex; flex-direction: column; gap: var(--dlg-gap); }
	.list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
	.list > li { border-radius: var(--radius); } /* the ListItem card's corner, so a jump's outline (.flash) follows it */
	.role-heading { display: flex; align-items: center; flex-wrap: wrap; gap: 0 12px; width: 100%; min-width: 0; }
	.role-meta {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		max-width: 100%;
		color: var(--text-faint);
		font-size: var(--fs-2xs);
		line-height: 16px;
		white-space: nowrap;
	}
	.role-model { overflow: hidden; text-overflow: ellipsis; }
	.role-model.invalid { white-space: normal; overflow-wrap: anywhere; }
	.form { display: flex; flex-direction: column; gap: var(--dlg-gap); }
	.ftitle { display: flex; align-items: center; gap: 12px; min-height: 40px; }
	.identity { flex: 1; min-width: 0; display: flex; align-items: center; flex-wrap: wrap; gap: 4px 8px; }
	.ftitle .name { font-size: var(--fs-sm); line-height: 20px; font-weight: 600; overflow-wrap: anywhere; }
	.chips { display: flex; flex-wrap: wrap; gap: 8px; }
	.flbl { line-height: 16px; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
	.area { font-size: var(--fs-sm); line-height: 20px; }
	/* Keep iOS from zooming the sheet on focus. */
	@media (pointer: coarse) { .area { font-size: var(--fs-lg); line-height: 24px; } }
	.actions { display: flex; align-items: center; gap: 8px; }
	.actions-end { display: flex; align-items: center; gap: 8px; margin-left: auto; }
</style>
