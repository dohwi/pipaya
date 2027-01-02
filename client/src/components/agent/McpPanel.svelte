<script lang="ts">
	import { localizeError } from "../../lib/ko-error";
	import { untrack } from "svelte";
	import Accordion from "../ui/Accordion.svelte";
	import Badge from "../ui/Badge.svelte";
	import InlineFacts from "../ui/InlineFacts.svelte";
	import Button from "../ui/Button.svelte";
	import Icon from "../ui/Icon.svelte";
	import ConfirmButton from "../ui/ConfirmButton.svelte";
	import EmptyState from "../ui/EmptyState.svelte";
	import IconButton from "../ui/IconButton.svelte";
	import FormField from "../ui/FormField.svelte";
	import ExtrasIntro from "../ui/ExtrasIntro.svelte";
	import ListBack from "../ui/ListBack.svelte";
	import ListGroup from "../ui/ListGroup.svelte";
	import ItemIcon from "../ui/ItemIcon.svelte";
	import ItemIconButton from "../ui/ItemIconButton.svelte";
	import ListItem from "../ui/ListItem.svelte";
	import Notice from "../ui/Notice.svelte";
	import Segmented from "../ui/Segmented.svelte";
	import Select from "../ui/Select.svelte";
	import Switch from "../ui/Switch.svelte";
	import SkillEditor from "./SkillEditor.svelte";
	import SkillViewer from "./SkillViewer.svelte";
	import { abortable } from "../../lib/abortable";
	import { listDetail } from "../../lib/dialog";
	import { backSteps } from "../../lib/back-steps.svelte";
	import { errorText, type Api } from "../../lib/api";
	import { settingsDrafts } from "../../lib/settings-drafts.svelte";
	import { sortActiveFirst } from "../../lib/list-order";
	import { t } from "../../lib/i18n";
	import { reflow, rowIn, rowOut } from "../../lib/motion";
	import { app } from "../../lib/store.svelte";
	import { serverConfig, serverLabel } from "../../lib/mcp-server";
	import type { McpInfo, McpServer, McpServerInfo, SkillList, SkillSource } from "../../lib/types";

	/** The MCP server list and its add/edit form for one server (`api`): the dialog and the settings page both show it. */
	let {
		api,
		serverId = app.serverId,
		data = $bindable(null),
		loading = $bindable(true),
		refresh = 0,
		only = null,
		onselect,
	}: {
		api: Api;
		serverId?: string | null;
		data?: McpInfo | null;
		loading?: boolean;
		refresh?: number;
		only?: string | null;
		/** Syncs the settings sidebar MCP subtree selection when opening/closing an edit form. */
		onselect?: (name: string | null) => void;
	} = $props();

	let retry = $state(0);
	let error = $state("");
	let busy = $state(false);
	let skillList = $state<SkillList | null>(null);
	let skillBusy = $state(false);
	let viewingSkill = $state<string | null>(null);
	let editingSkill = $state<SkillSource | null>(null);

	const MAX_ATTACHED_SKILLS = 8;

	// Re-read on manual refresh and whenever a server connects, fails or is edited (mcp_updated).
	$effect(() => {
		refresh;
		retry;
		app.mcpTick;
		untrack(() => { if (!data) loading = true; });
		return abortable((signal) => api.mcp(signal), {
			ok: (r) => { data = r; error = ""; },
			fail: (e) => (error = errorText(e)),
			done: () => (loading = false),
		});
	});

	// Keep the available skills list fresh for attaching/inspecting MCP usage guides.
	$effect(() => {
		refresh;
		app.skillsTick;
		return abortable((signal) => api.skills(undefined, signal), {
			ok: (r) => { skillList = r; },
			fail: () => {},
		});
	});

	const skillMap = $derived(new Map((skillList?.skills ?? []).map((s) => [s.name, s])));

	/** Saving sends the whole list; the server answers with the new state and starts connecting. */
	async function save(servers: McpServer[]): Promise<boolean> {
		if (busy) return false;
		busy = true;
		error = "";
		try {
			data = await api.setMcp(servers);
			app.mcpTick++;
			return true;
		} catch (e) {
			error = errorText(e);
			return false;
		} finally {
			busy = false;
		}
	}
	const all = () => (data?.servers ?? []).map(serverConfig);
	const toggle = (s: McpServerInfo, enabled: boolean) => save(all().map(x => (x.name === s.name ? { ...x, enabled } : x)));
	async function removeAndClose(s: McpServerInfo) {
		const f = form;
		if (f) await saveForm(f, all().filter(x => x.name !== s.name));
	}
	async function reconnect(s: McpServerInfo) {
		if (busy) return;
		busy = true;
		error = "";
		try {
			await api.reloadMcp(s.name);
			app.mcpTick++;
		} catch (e) {
			error = errorText(e);
		} finally {
			busy = false;
		}
	}

	/* ---------- form ---------- */
	type Form = { original: string | null; name: string; transport: "stdio" | "http"; command: string; args: string; env: string; allowSkillsEdited?: boolean; allowSkills: boolean; inheritEnv: boolean; url: string; headers: string; denyTools: string; skills: string[] };
	// Drafts are memory-only, one per connection. A sidebar jump must neither discard the old
	// draft nor show it under a different name. Only resume a form with actual unsaved changes.
	const draftRoot = untrack(() => `mcp:${JSON.stringify([serverId, api.baseUrl])}`);
	const draftKey = (name: string | null) => `${draftRoot}:${name === null ? "add" : `edit:${name}`}`;
	type Draft = { value: Form; initial: string };
	const fingerprint = ({ allowSkillsEdited: _edited, ...fields }: Form) => JSON.stringify(fields);
	let form = $state<Form | null>(null);
	let initial = "";
	function openForm(name: string | null, fresh?: Form) {
		const kept = settingsDrafts.get<Draft>(draftKey(name));
		initial = kept?.initial ?? (fresh ? fingerprint(fresh) : "");
		form = kept?.value ?? fresh ?? null;
	}
	function discard(f: Form) {
		settingsDrafts.clear(draftKey(f.original));
		if (settingsDrafts.get(draftRoot) === f.original) settingsDrafts.clear(draftRoot);
	}
	$effect(() => {
		if (!form) return;
		if (fingerprint(form) === initial) return discard(form);
		settingsDrafts.set<Draft>(draftKey(form.original), { value: form, initial });
		settingsDrafts.set(draftRoot, form.original);
	});

	const lines = (s: string) => s.split("\n").map(l => l.trim()).filter(Boolean);
	const pairs = (s: string, sep: string): Record<string, string> => {
		const out: Record<string, string> = {};
		for (const l of lines(s)) {
			const i = l.indexOf(sep);
			if (i > 0) out[l.slice(0, i).trim()] = l.slice(i + 1).trim();
		}
		return out;
	};
	const show = (r: Record<string, string> | undefined, sep: string) => Object.entries(r ?? {}).map(([k, v]) => `${k}${sep}${v}`).join("\n");

	function add() {
		openForm(null, { original: null, name: "", transport: "stdio", command: "", args: "", env: "", allowSkills: false, inheritEnv: false, url: "", headers: "", denyTools: "", skills: [] });
	}
	function edit(s: McpServerInfo) {
		openForm(s.name, {
			original: s.name,
			name: s.name,
			transport: s.transport,
			command: s.command ?? "",
			args: (s.args ?? []).join("\n"),
			env: show(s.env, "="),
			allowSkills: s.allowSkills === true,
			inheritEnv: !!s.inheritEnv,
			url: s.url ?? "",
			headers: show(s.headers, ": "),
			denyTools: (s.denyTools ?? []).join("\n"),
			skills: [...(s.skills ?? [])],
		});
		onselect?.(s.name);
	}
	// Back just returns to the list. Only Cancel, Save and Delete discard an unsaved edit.
	function backToList() {
		const wasEdit = form?.original != null;
		settingsDrafts.clear(draftRoot);
		form = null;
		if (wasEdit) onselect?.(null);
	}
	// In Settings an open server is the window's own page (`onselect`), which has its step there.
	backSteps(() => (form && (form.original === null || !onselect) ? 1 : 0), backToList, () => !busy);
	function cancelForm() {
		if (form) discard(form);
		backToList();
	}
	/** The icon file is named after the server: a renamed one takes its picture along. Read before the rename, saved after. */
	async function iconMove(from: string | null, to: string, servers: McpServer[]): Promise<(() => Promise<unknown>) | undefined> {
		if (!from || from === to || !servers.some((s) => s.name === to)) return;
		const { images, keys } = await api.toolIcons(null).catch(() => ({ images: [], keys: {} as Record<string, number> }));
		const data = images[keys[`mcp:${from}`] ?? -1];
		return data ? () => api.setItemIcon({ kind: "mcp", id: to, data }) : undefined;
	}
	async function saveForm(f: Form, servers: McpServer[]) {
		const submitted = fingerprint(f);
		const moveIcon = await iconMove(f.original, f.name.trim(), servers);
		if (!(await save(servers))) return;
		await moveIcon?.().catch(() => {}); // the rename itself is saved; only the picture stayed behind
		// The user may have opened a different row, or even re-opened this one and typed again.
		const kept = settingsDrafts.get<Draft>(draftKey(f.original));
		if (kept && fingerprint(kept.value) !== submitted) return;
		if (form === f && fingerprint(f) === submitted) cancelForm();
		else if (form?.original !== f.original) discard(f);
	}
	function attachSkill(name: string) {
		if (!form || !name) return;
		const cur = form.skills ?? [];
		if (cur.includes(name) || cur.length >= MAX_ATTACHED_SKILLS) return;
		form.skills = [...cur, name];
	}
	function detachSkill(name: string) {
		if (!form) return;
		form.skills = (form.skills ?? []).filter((x) => x !== name);
	}
	const slugifyServerName = (raw: string): string =>
		raw.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
	function nextGuideSkillName(serverName: string): string {
		const slug = slugifyServerName(serverName) || "server";
		const base = `mcp-${slug}-guide`.slice(0, 58).replace(/-+$/, "");
		if (!skillMap.has(base)) return base;
		for (let i = 2; i < 100; i++) {
			const candidate = `${base}-${i}`;
			if (!skillMap.has(candidate)) return candidate;
		}
		return `${base}-${Date.now() % 10000}`;
	}
	async function createGuideSkill() {
		if (!form || skillBusy) return;
		const serverName = form.name.trim();
		if (!serverName) {
			error = t("서버 이름을 먼저 입력해 주세요.");
			return;
		}
		if ((form.skills ?? []).length >= MAX_ATTACHED_SKILLS) return;
		const targetOriginal = form.original;
		const targetName = form.name;
		skillBusy = true;
		error = "";
		try {
			const name = nextGuideSkillName(serverName);
			const description = t("{name} MCP 서버 사용 가이드 (호출 순서, 자주 겪는 문제와 해결 방법)", { name: serverName });
			const body = [
				`# ${serverName} MCP usage guide`,
				"",
				"## Call order & workflow",
				"- Describe the required order of tool calls or setup steps here.",
				"",
				"## Known pitfalls & fixes",
				"- Record recurring errors, parameter quirks, and how to avoid them.",
				"",
				"## Safety & conventions",
				"- Note any destructive actions, rate limits, or formatting rules.",
			].join("\n");
			const res = await api.createSkill({ name, description, manualOnly: true, body, cwd: skillList?.cwd });
			skillList = res.list;
			app.skillsTick++;
			if (form && form.original === targetOriginal && form.name === targetName) {
				attachSkill(res.source.name);
				editingSkill = res.source;
			}
		} catch (e) {
			error = errorText(e);
		} finally {
			skillBusy = false;
		}
	}
	const availableSkillOptions = $derived.by(() => {
		const attached = new Set(form?.skills ?? []);
		return (skillList?.skills ?? [])
			.filter((s) => s.scope !== "project" && !attached.has(s.name))
			.map((s) => ({
				value: s.name,
				label: s.name,
				hint: s.description,
			}));
	});
	// A null selection on mount is not a Back action. The footer dialog never has a sidebar.
	let mounted = false;
	$effect(() => {
		const target = only;
		untrack(() => {
			if (!mounted) {
				mounted = true;
				const last = target ?? settingsDrafts.get<string | null>(draftRoot);
				if (last !== undefined) openForm(last);
				if (!target && form?.original) onselect?.(form.original);
			} else if (target !== form?.original) {
				settingsDrafts.clear(draftRoot);
				if (target) openForm(target);
				else form = null;
			}
		});
	});
	async function submit(e: Event) {
		e.preventDefault();
		const f = form;
		if (!f || !data) return;
		const old = all().find(x => x.name === f.original);
		if (f.original && !old) return;
		const denyTools = lines(f.denyTools ?? "");
		const skills = (f.skills ?? []).map((x) => x.trim()).filter(Boolean);
		const next: McpServer = {
			name: f.name.trim(),
			...(old?.displayName ? { displayName: old.displayName } : {}),
			enabled: old?.enabled ?? true,
			transport: f.transport,
			...(f.transport === "stdio"
				? { command: f.command.trim(), args: lines(f.args), env: pairs(f.env, "="), ...(f.inheritEnv ? { inheritEnv: true } : {}) }
				: { url: f.url.trim(), headers: pairs(f.headers, ":") }),
			...(old?.allowTools !== undefined ? { allowTools: old.allowTools } : {}),
			...((f.allowSkillsEdited ? f.allowSkills : old?.allowSkills) === true ? { allowSkills: true } : {}),
			...(denyTools.length ? { denyTools } : {}),
			...(skills.length ? { skills } : {}),
		};
		const rest = all().filter(x => x.name !== f.original);
		const list = f.original ? all().map(x => (x.name === f.original ? next : x)) : [...rest, next];
		await saveForm(f, list);
	}

	/** One server's card only (picked in the settings sidebar); the whole list when it is gone or not asked for, switched-off last. */
	const shown = $derived(
		only && data?.servers.some((x) => x.name === only)
			? data.servers.filter((x) => x.name === only)
			: sortActiveFirst(data?.servers ?? [], (s) => s.enabled),
	);
	const editingServer = $derived(form?.original ? (data?.servers.find((x) => x.name === form?.original) ?? null) : null);
	const statusText = (s: McpServerInfo["status"]) =>
		s === "ready" ? t("연결됨") : s === "error" ? t("오류") : s === "connecting" ? t("연결하는 중…") : t("꺼짐");
	const target = (s: McpServerInfo) => (s.transport === "stdio" ? [s.command, ...(s.args ?? [])].join(" ") : s.url);
</script>

{#snippet serverTitle(server: McpServerInfo)}
	<bdi class="name detail-name mono">{serverLabel(server)}</bdi>
	{#if server.status === "error"}
		<Badge size="sm" tone="danger">{statusText(server.status)}</Badge>
	{:else}
		<span class="connection-state">{statusText(server.status)}</span>
	{/if}
	<InlineFacts items={[
		server.status === "ready" && t("도구 {n}개", { n: server.tools.length }),
		!!server.skills?.length && t("가이드 {n}개", { n: server.skills.length }),
	]} />
{/snippet}

{#snippet serverAddress(server: McpServerInfo)}
	<span class="address" data-tip={target(server)}><span>{server.transport === "stdio" ? "stdio" : "HTTP"} ·</span> <span class="mono">{#each (target(server) ?? "").split(/(?<=\/)/) as part, i}{#if i}<wbr />{/if}{part}{/each}</span></span>
{/snippet}

<div class="body" aria-busy={loading} use:listDetail={form ? (form.original ? `edit:${form.original}` : "add") : only ? { preview: `edit:${only}` } : null}>
	{#if error}
		<Notice tone="warn" onretry={!data && !loading ? () => retry++ : undefined}>{error}</Notice>
	{/if}
	{#if !form && only && onselect}
		<ListBack title={t("MCP 서버")} onclick={() => onselect(null)} />
	{:else if !form}
		<ExtrasIntro
			what={t("외부 도구 서버를 에이전트에 연결합니다. 연결된 서버의 도구를 에이전트가 직접 호출합니다.")}
			how={t("도구 이름은 mcp_서버이름_도구이름 이고 이 서버의 모든 대화에서 쓸 수 있습니다. stdio 서버는 이 서버 컴퓨터에서 명령을 실행하니 믿을 수 있는 것만 추가하세요.")}
		/>
	{/if}

	{#if form}
		<form class="form" onsubmit={submit}>
			<ListBack title={form.original ? t("MCP 서버 수정") : t("MCP 서버 추가")} onclick={backToList} disabled={busy} />
			{#if form.original && data && !editingServer}
				<Notice tone="warn">{t("목록에 ‘{name}’ 서버가 없어 변경 사항을 저장할 수 없습니다.", { name: form.original })}</Notice>
			{:else if editingServer}
				<div class="detail-card">
					<div class="detail-head">
						<ItemIconButton {serverId} kind="mcp" id={editingServer.name} {refresh} off={!editingServer.enabled} />
						<div class="detail-ident">
							<div class="detail-title">{@render serverTitle(editingServer)}</div>
							<span class="detail-sub">{@render serverAddress(editingServer)}</span>
						</div>
						<div class="fctrl">
							{#if editingServer.enabled}<IconButton icon="retry" size="sm" label={t("다시 연결")} tip onclick={() => reconnect(editingServer)} disabled={busy} />{/if}
							<Switch checked={editingServer.enabled} disabled={busy} onchange={(on) => toggle(editingServer, on)} label={editingServer.name} />
						</div>
					</div>
					{#if editingServer.error}
						<Notice tone="danger" size="sm">{localizeError(editingServer.error)}</Notice>
					{/if}
					{#if editingServer.tools.length}
						<Accordion variant="text">
							{#snippet head()}{t("도구 목록")}{/snippet}
							<p class="detail-tools mono">{editingServer.tools.map((x) => x.tool).join(", ")}</p>
						</Accordion>
					{/if}
				</div>
			{/if}
			<FormField label={t("이름")}>
				<input class="field mono" bind:value={form.name} placeholder="github" maxlength="32" autocomplete="off" required />
			</FormField>
			<FormField label={t("연결 방식")} group>
				<Segmented
					label={t("연결 방식")}
					value={form.transport}
					options={[{ id: "stdio", label: t("로컬 명령 (stdio)") }, { id: "http", label: "HTTP" }]}
					onchange={(id) => { if (form) form.transport = id; }}
				/>
			</FormField>
			{#if form.transport === "stdio"}
				<FormField label={t("실행할 명령")} hint={t("이 서버 컴퓨터에서 실행되니 믿을 수 있는 명령만 입력하세요.")}>
					<input class="field mono" bind:value={form.command} placeholder="npx" autocomplete="off" autocapitalize="off" spellcheck="false" required />
				</FormField>
				<FormField label={t("인자 (한 줄에 하나)")}>
					<textarea class="field mono area" onfocus={(e) => e.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest" })} bind:value={form.args} rows="3" placeholder={"-y\n@modelcontextprotocol/server-filesystem\n/home"} spellcheck="false"></textarea>
				</FormField>
				<FormField label={t("환경 변수 (KEY=값, 한 줄에 하나)")}>
					<textarea class="field mono area" onfocus={(e) => e.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest" })} bind:value={form.env} rows="2" placeholder="API_TOKEN=..." spellcheck="false"></textarea>
				</FormField>
				<FormField label={t("서버 환경 변수 물려받기")} group hint={t("끄면 안전한 기본 값과 위에서 적은 값만 넘깁니다. 켜도 PIPAYA_*는 넘기지 않습니다.")}>
					<Switch checked={!!form.inheritEnv} disabled={busy} onchange={(on) => { if (form) form.inheritEnv = on; }} label={t("서버 환경 변수 물려받기")} />
				</FormField>
			{:else}
				<FormField label="URL">
					<input class="field mono" bind:value={form.url} placeholder="https://example.com/mcp" autocomplete="off" autocapitalize="off" spellcheck="false" required />
				</FormField>
				<FormField label={t("헤더 (이름: 값, 한 줄에 하나)")}>
					<textarea class="field mono area" onfocus={(e) => e.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest" })} bind:value={form.headers} rows="2" placeholder="Authorization: Bearer ..." spellcheck="false"></textarea>
				</FormField>
			{/if}
			{#if form.original}<p class="hint">{t("저장된 비밀 값은 ••••••••로 가려 보입니다. 그대로 두면 기존 값이 유지됩니다.")}</p>{/if}
			<FormField label={t("제외할 도구 (한 줄에 하나)")} hint={t("비워 두면 이 서버의 모든 도구를 에이전트에 보여 줍니다.")}>
				<textarea class="field mono area" onfocus={(e) => e.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest" })} bind:value={form.denyTools} rows="2" placeholder="delete_file" spellcheck="false"></textarea>
			</FormField>
			<FormField label={t("서버 제공 스킬 허용")} group hint={t("켜면 서버가 제공하는 스킬 설명을 에이전트에 보여 주고, 필요할 때 스킬 파일을 읽도록 허용합니다. 서버 안내문이 가리키는 스킬은 에이전트가 이 서버의 도구를 처음 사용하기 전에 읽도록 합니다.")}>
				<Switch checked={!!form.allowSkills} disabled={busy} onchange={(on) => { if (form) { form.allowSkills = on; form.allowSkillsEdited = true; } }} label={t("서버 제공 스킬 허용")} />
			</FormField>
			<FormField label={t("첨부된 가이드 스킬")} group hint={t("이 MCP 서버의 도구를 불러오거나 사용할 때 에이전트에 자동으로 전달됩니다. 수동 전용 스킬도 첨부할 수 있습니다.")}>
				<div class="skills-box">
					{#if form.skills.length}
						<ul class="attached-skills">
							{#each form.skills as skillName (skillName)}
								{@const info = skillMap.get(skillName)}
								<li class="skill-row">
									<div class="skill-id">
										<span class="skill-name mono">{skillName}</span>
										{#if (!info || info.scope === "project") && skillList}
											<Badge size="sm" tone="warn">{t("스킬 없음")}</Badge>
										{:else if info && !info.enabled}
											<Badge size="sm" tone="neutral">{t("비활성")}</Badge>
										{:else if info && !info.modelInvocable}
											<InlineFacts items={[t("수동 전용")]} />
										{/if}
									</div>
									<div class="skill-actions">
										{#if info && info.scope !== "project"}
											<Button size="sm" onclick={() => (viewingSkill = skillName)} disabled={busy}>{t("내용 보기")}</Button>
										{/if}
										<IconButton icon="x" size="sm" label={t("가이드 첨부 해제")} tip onclick={() => detachSkill(skillName)} disabled={busy} />
									</div>
								</li>
							{/each}
						</ul>
					{/if}
					<div class="skill-picker-row">
						<div class="skill-select">
							<Select
								label={t("기존 스킬 첨부…")}
								placeholder={t("기존 스킬 첨부…")}
								value=""
								options={availableSkillOptions}
								disabled={busy || form.skills.length >= MAX_ATTACHED_SKILLS || availableSkillOptions.length === 0}
								onchange={(val) => attachSkill(String(val))}
							/>
						</div>
						<Button onclick={createGuideSkill} disabled={busy || skillBusy || form.skills.length >= MAX_ATTACHED_SKILLS}>
							<Icon name="plus" />
							<span>{t("새 가이드 만들기")}</span>
						</Button>
					</div>
				</div>
			</FormField>
			<div class="actions form-actions">
				{#if editingServer}
					<ConfirmButton danger confirmLabel={t("정말 삭제")} onconfirm={() => removeAndClose(editingServer)} disabled={busy}>{t("삭제")}</ConfirmButton>
				{/if}
				<div class="actions-end">
					<Button onclick={cancelForm} disabled={busy}>{t("취소")}</Button>
					<Button variant="primary" type="submit" disabled={busy || !data || (!!form.original && !editingServer)}>{t("저장")}</Button>
				</div>
			</div>
		</form>
	{:else if !data && loading}
		<EmptyState loading />
	{:else if data}
		{#if data.truncatedTools}
			<Notice tone="warn">{t("도구 상한(128개)을 넘어 {n}개 도구가 빠졌습니다. 서버에서 제외할 도구를 지정하거나 안 쓰는 서버를 끄세요.", { n: data.truncatedTools })}</Notice>
		{/if}
		{#snippet cards()}
			<ul class="list">
				{#each shown as s (s.name)}
					<li animate:reflow in:rowIn out:rowOut>
						<ListItem off={!s.enabled} listKey="edit:{s.name}" onopen={() => edit(s)}>
							{#snippet lead()}<ItemIcon {serverId} kind="mcp" id={s.name} {refresh} off={!s.enabled} large />{/snippet}
							{#snippet title()}
								{@render serverTitle(s)}
								{#if settingsDrafts.has(draftKey(s.name))}<Badge size="sm">{t("작성 중")}</Badge>{/if}
							{/snippet}
							{#snippet sub()}{@render serverAddress(s)}{/snippet}
							{#snippet trail()}<Switch checked={s.enabled} disabled={busy} onchange={on => toggle(s, on)} label={s.name} />{/snippet}
							{#if s.error}<p class="meta err">{localizeError(s.error)}</p>{/if}
						</ListItem>
					</li>
				{:else}
					<EmptyState as="li">{t("등록된 MCP 서버가 없습니다.")}</EmptyState>
				{/each}
			</ul>
		{/snippet}
		{#if only}
			{@render cards()}
		{:else}
			<ListGroup title={t("{on}/{total}개 연결", { on: data.ready, total: data.servers.length })} count={t("도구 {n}개", { n: data.tools })}>
				{@render cards()}
			</ListGroup>
			<Button variant="dashed" data-list-key="add" onclick={add}><Icon name="plus" /> {t("MCP 서버 추가")}{#if settingsDrafts.has(draftKey(null))} · {t("작성 중")}{/if}</Button>
		{/if}
	{/if}
</div>

{#if viewingSkill && !editingSkill}
	<SkillViewer
		{serverId}
		name={viewingSkill}
		cwd={skillList?.cwd ?? ""}
		{api}
		layer={2}
		onedit={(src) => (editingSkill = src)}
		onclose={() => (viewingSkill = null)}
	/>
{/if}

{#if editingSkill}
	<SkillEditor
		source={editingSkill}
		cwd={skillList?.cwd ?? ""}
		{api}
		onsaved={(list) => { skillList = list; app.skillsTick++; }}
		onclose={() => (editingSkill = null)}
	/>
{/if}

<style>
	.body { display: flex; flex-direction: column; gap: var(--dlg-gap); }
	.hint { margin: 0; font-size: var(--fs-xs); line-height: 1.5; color: var(--text-dim); }
	.list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
	.meta.err { color: var(--danger); }
	.form { display: flex; flex-direction: column; gap: var(--dlg-gap); }
	.fctrl { display: flex; align-items: center; gap: 8px; flex: none; }
	.connection-state { color: var(--text-faint); font-size: var(--fs-2xs); line-height: 16px; }
	.detail-card { display: flex; flex-direction: column; gap: 8px; padding: 12px; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--bg-side); }
	.detail-head { display: flex; align-items: center; gap: 12px; min-width: 0; }
	.detail-ident { display: flex; flex-direction: column; gap: 4px; min-width: 0; flex: 1; }
	.detail-title { min-width: 0; display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; }
	.detail-name { min-width: 0; font-size: var(--fs-sm); line-height: 20px; font-weight: 600; overflow-wrap: anywhere; }
	.address { display: flex; align-items: baseline; gap: 4px; }
	.address > :first-child { flex: none; white-space: nowrap; }
	.address .mono { min-width: 0; word-break: normal; overflow-wrap: anywhere; }
	@media (pointer: coarse) {
		.form :global(.seg > button) { height: auto; min-height: 42px; white-space: normal; overflow-wrap: anywhere; }
		.form .actions-end :global(.btn), .form > :global(.form-actions .btn) { min-height: 44px; }
	}
	.detail-sub { font-size: var(--fs-2xs); line-height: 16px; color: var(--text-faint); }
	.detail-card { container: server-detail / inline-size; }
	@container server-detail (max-width: 560px) {
		.detail-head { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; row-gap: 8px; }
		.detail-ident { display: contents; }
		.detail-sub { grid-area: 2 / 1 / 3 / -1; }
		.detail-head .fctrl { grid-area: 1 / 3; }
	}
	@media (pointer: coarse) {
		.detail-head .fctrl :global(.iconbtn) { height: 44px; width: 40px; }
	}
	.detail-card :global(.acc.text .head) { line-height: 20px; }
	.detail-tools { margin: 0; padding-top: 8px; border-top: 1px solid var(--border); font-size: var(--fs-2xs); line-height: 16px; color: var(--text-faint); overflow-wrap: anywhere; }
	.area { font-size: var(--fs-sm); line-height: 20px; }
	/* Keep iOS from zooming the sheet on focus. */
	@media (pointer: coarse) { .area { font-size: var(--fs-lg); line-height: 24px; } }
	.skills-box { display: flex; flex-direction: column; gap: 8px; }
	.attached-skills { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
	.skill-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 12px; border-radius: var(--radius-control); background: var(--bg-side); border: 1px solid var(--border); }
	.skill-id { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; min-width: 0; }
	.skill-name { font-size: var(--fs-sm); line-height: 20px; color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.skill-actions { display: flex; align-items: center; gap: 4px; flex: none; }
	.skill-picker-row { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
	.skill-select { flex: 1 1 200px; min-width: 0; }
	.actions { display: flex; align-items: center; gap: 8px; }
	.actions-end { display: flex; align-items: center; gap: 8px; margin-left: auto; }
</style>
