<script lang="ts">
	import { onSecond } from "../../lib/visible-clock";
	import { abortable } from "../../lib/abortable";
	import { localeTag, t } from "../../lib/i18n";
	import { app } from "../../lib/store.svelte";
	import { extensions } from "../../lib/extensions/host.svelte";
	import { clock, compact, formatContextPercent, formatCost } from "../../lib/format";
	import type { AssistantItem } from "../../lib/types";
	import RowMenu, { type RowMenuItem } from "../ui/RowMenu.svelte";
	import IconButton from "../ui/IconButton.svelte";
	import StatusItem from "./StatusItem.svelte";
	import SessionContext from "./SessionContext.svelte";
	import { getPane } from "../../lib/pane";
	import { visibleFooter, type FooterItemId } from "../../lib/footer-prefs";
	import { averageSpeed, measuredSpeed } from "../../lib/output-speed";
	import { cacheLevel, contextLevel, showCompactionHint, speedLevel, type Level } from "../../lib/status-level";

	const pane = getPane();
	const chat = $derived(app.chatOf(pane.id));
	const emptyChat = $derived(!pane.id || (chat && (chat.ready || chat.awaitingFirstPrompt) && !chat.items.length && !chat.hasEarlier && !chat.loadError));

	// Live call statistics come from the transcript; server context and billing totals also include compaction.
	const calls = $derived(
		(chat?.items ?? []).filter((i): i is AssistantItem => i.kind === "assistant" && !i.streaming && (i.usage?.totalTokens ?? 0) > 0),
	);
	const last = $derived(calls[calls.length - 1]);

	// Number of entries in the context panel: the system prompt plus every applied AGENTS.md.
	// Servers without the endpoint (or a failed lookup) simply hide the item.
	type Loaded = { key: string; files: string[] };
	let loaded = $state<Loaded | null>(null);
	let openKey = $state<string | null>(null);
	// A conversation reads its own context; a new chat previews what the chosen directory will get.
	const ctxKey = $derived(pane.id ? `${app.serverId}:${pane.id}` : `${app.serverId}:new:${app.workdirAbs}`);
	const here = $derived(loaded && loaded.key === ctxKey ? loaded : null);
	// Applied AGENTS.md files; the system prompt is always there and is shown inside the panel.
	const ctxFiles = $derived(here ? here.files.length : null);
	$effect(() => {
		const id = pane.id;
		const key = ctxKey;
		const api = app.api;
		// Run boundaries and file changes matter; streaming bubbles and loading older pages don't.
		chat?.running;
		app.skillsTick;
		const cwd = id ? "" : app.workdirAbs;
		if (!api) return;
		const model = app.effectiveModelOf(id);
		const target = model ? { provider: model.provider, model: model.id } : undefined;
		return abortable((signal) => api.instructionPaths(id, cwd, signal, target), {
			delay: 100, // coalesce workspace selection and startup events
			ok: (r) => (loaded = { key, files: r.instructions.map(i => i.path) }),
			fail: () => { if (loaded?.key === key) loaded = null; },
		});
	});
	$effect(() => { if (openKey !== ctxKey) openKey = null; });

	// Skills the model is offered in the project (the conversation's folder, else the chosen one): the project's settings, not a
	// conversation's frozen set, so the count matches the "this project" tab of the skills dialog.
	let fresh = $state<{ key: string; names: string[] } | null>(null);
	const skillsCwd = $derived((pane.id ? app.session(pane.id)?.cwd : null) || app.workdirAbs);
	const cwdKey = $derived(`${app.serverId}:${skillsCwd}`);
	$effect(() => {
		const key = cwdKey;
		const cwd = skillsCwd;
		const api = app.api;
		app.skillsTick;
		if (!api) return;
		return abortable((signal) => api.skills(cwd, signal), {
			ok: (r) => (fresh = { key, names: r.skills.filter(k => projectOn(k) && k.modelInvocable).map(k => k.name) }),
			fail: () => { if (fresh?.key === key) fresh = null; },
		});
	});
	const projectOn = (k: { override: boolean | null; globalEnabled: boolean }) => k.override ?? k.globalEnabled;
	// Commands server extensions offer as /prefix:name in the chosen directory (the open chat's, else the new-chat one).
	let tpl = $state<{ key: string; names: string[] } | null>(null);
	const tplCwd = $derived((pane.id ? app.memberDir(pane.id) : null) || app.workdirAbs);
	const tplKey = $derived(`${app.serverId}:${tplCwd}`);
	$effect(() => {
		const key = tplKey;
		const cwd = tplCwd;
		const api = app.api;
		app.skillsTick;
		app.serverExtensionsTick;
		chat?.running;
		if (!api) return;
		return abortable((signal) => api.commandFamilies(cwd, signal), {
			// Shown even when empty (dimmed), like the other items, so the line keeps its shape.
			ok: (r) => (tpl = { key, names: r.families.flatMap(f => f.entries.map(e => `/${f.prefix}:${e.name}`)) }),
			fail: () => { if (tpl?.key === key) tpl = null; },
		});
	});
	const tplNames = $derived(tpl && tpl.key === tplKey ? tpl.names : null);
	// Built-in `/prompt:<name>` templates for the active folder.
	let builtinTpl = $state<{ key: string; names: string[] } | null>(null);
	$effect(() => {
		const key = tplKey;
		const cwd = tplCwd;
		const api = app.api;
		app.skillsTick;
		if (!api) return;
		return abortable((signal) => api.templates(cwd, signal), {
			ok: (r) => (builtinTpl = { key, names: r.templates.filter((x) => !x.overridden).map((x) => `/prompt:${x.name}`) }),
			fail: () => { if (builtinTpl?.key === key) builtinTpl = null; },
		});
	});
	const builtinTplNames = $derived(builtinTpl && builtinTpl.key === tplKey ? builtinTpl.names : null);
	const list = (items: string[], max = 8) => items.slice(0, max).join(", ") + (items.length > max ? ` ${t("외 {n}개", { n: items.length - max })}` : "");
	const builtinTplTip = $derived(
		builtinTplNames
			? [
					t("사용할 수 있는 프롬프트 템플릿 {n}개", { n: builtinTplNames.length }),
					builtinTplNames.length ? list(builtinTplNames) : t("이 폴더에서 쓸 수 있는 프롬프트 템플릿이 없습니다."),
					t("눌러서 관리"),
				].join("\n")
			: "",
	);
	const tplTip = $derived(
		tplNames
			? [
					t("사용할 수 있는 확장 명령 {n}개", { n: tplNames.length }),
					tplNames.length ? list(tplNames) : t("이 폴더에서 쓸 수 있는 확장 명령이 없습니다."),
					t("눌러서 목록 보기"),
				].join("\n")
			: "",
	);
	// MCP servers connected to this server and the tools they add. Shown dimmed when none is connected, like the other items.
	let mcp = $state<{ key: string; ready: number; tools: number; failed: number; total: number } | null>(null);
	$effect(() => {
		const key = app.serverId ?? "";
		const api = app.api;
		app.mcpTick;
		if (!api) return;
		return abortable((signal) => api.mcp(signal), {
			ok: (r) => (mcp = { key, ready: r.ready, tools: r.tools, failed: r.servers.filter(s => s.status === "error").length, total: r.servers.length }),
			fail: () => { if (mcp?.key === key) mcp = null; },
		});
	});
	const mcpHere = $derived(mcp && mcp.key === (app.serverId ?? "") ? mcp : null);
	const mcpTip = $derived(
		mcpHere
			? [
					mcpHere.total ? t("연결된 MCP 서버 {n}개 · 도구 {tools}개", { n: mcpHere.ready, tools: mcpHere.tools }) : t("등록된 MCP 서버가 없습니다"),
					mcpHere.failed ? t("연결에 실패한 서버 {n}개", { n: mcpHere.failed }) : "",
					t("눌러서 관리"),
				].filter(Boolean).join("\n")
			: "",
	);
	// Subagent roles `delegate` can start here: the global ones plus the ones in this conversation's folder. Hidden while the
	// `delegate` tool is off (nothing could start them); dimmed when there are none, like the other items.
	let roles = $state<{ key: string; global: string[]; project: string[] } | null>(null);
	const rolesCwd = $derived((pane.id ? app.session(pane.id)?.cwd : null) || app.workdirAbs);
	const rolesKey = $derived(`${app.serverId}:${rolesCwd}`);
	$effect(() => {
		const key = rolesKey;
		const cwd = rolesCwd;
		const api = app.api;
		app.skillsTick; // role files are watched with the skills, so a change on disk (or from another client) bumps this
		if (!api) return;
		return abortable((signal) => api.subagents(cwd, signal), {
			ok: (r) => (roles = { key, global: r.subagents.filter(d => d.enabled && d.scope === "global" && !d.overridden).map(d => d.name), project: r.subagents.filter(d => d.enabled && d.scope === "project").map(d => d.name) }),
			fail: () => { if (roles?.key === key) roles = null; },
		});
	});
	const delegateOn = $derived(app.session(pane.id)?.toolOverrides?.delegate ?? !app.toolsInfo?.disabled.includes("delegate"));
	const rolesHere = $derived(roles && roles.key === rolesKey && delegateOn ? roles : null);
	const rolesCount = $derived(rolesHere ? rolesHere.global.length + rolesHere.project.length : 0);
	const rolesTip = $derived(
		rolesHere
			? [
					rolesCount ? t("서브에이전트 역할 {n}개 (전역 {g} · 프로젝트 {p})", { n: rolesCount, g: rolesHere.global.length, p: rolesHere.project.length }) : t("등록된 서브에이전트 역할이 없습니다."),
					rolesHere.project.length ? `${t("프로젝트")}: ${list(rolesHere.project)}` : "",
					rolesHere.global.length ? `${t("전역")}: ${list(rolesHere.global)}` : "",
					t("눌러서 관리"),
				].filter(Boolean).join("\n")
			: "",
	);
	const skillNames = $derived(fresh && fresh.key === cwdKey ? fresh.names : null);
	const skillCount = $derived(skillNames ? skillNames.length : null);
	const base = (p: string) => p.replace(/^\/home\/[^/]+/, "~");
	const filesTip = $derived(
		here
			? [
					here.files.length ? t("적용된 지침 파일 {n}개", { n: here.files.length }) : t("적용된 지침 파일이 없습니다."),
					...here.files.slice(0, 6).map(f => `· ${base(f)}`),
					here.files.length > 6 ? `· ${t("외 {n}개", { n: here.files.length - 6 })}` : "",
					t("눌러서 시스템 프롬프트와 함께 보기"),
				].filter(Boolean).join("\n")
			: "",
	);
	const skillsTip = $derived(
		skillNames
			? [
					t("이 프로젝트에서 쓰는 스킬 {n}개", { n: skillNames.length }),
					skillNames.length ? list(skillNames) : t("켜진 스킬이 없습니다"),
					t("눌러서 켜기/끄기"),
				].join("\n")
			: "",
	);

	const context = $derived(chat?.context);
	const acpContext = $derived(chat?.acp?.context);
	const win = $derived(acpContext?.size ?? context?.contextWindow ?? app.effectiveModelOf(pane.id)?.contextWindow ?? 0);
	// No server figure (the session's model is gone): fall back to the last call's usage. Explicit null must NOT resurrect pre-compaction usage.
	const estimated = $derived(!acpContext && !context);
	const ctx = $derived(acpContext?.used ?? (context ? context.tokens : (last?.usage?.totalTokens ?? null)));
	const ctxPct = $derived(win && ctx !== null ? (ctx / win) * 100 : 0);

	const sum = $derived.by(() => {
		const acc = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
		for (const c of calls) {
			const u = c.usage!;
			acc.input += u.input;
			acc.output += u.output;
			acc.cacheRead += u.cacheRead ?? 0;
			acc.cacheWrite += u.cacheWrite ?? 0;
			acc.cost += u.cost?.total ?? 0;
		}
		return acc;
	});
	// Share of prompt tokens served from the provider's cache.
	const totals = $derived(chat?.usage && chat.usage.turns >= calls.length ? chat.usage : sum);
	const prompt = $derived(totals.input + totals.cacheRead + totals.cacheWrite);
	const hit = $derived(prompt > 0 ? (totals.cacheRead / prompt) * 100 : null);
	const sessionCost = $derived(totals.cost ?? 0);
	const costLabel = $derived(formatCost(sessionCost));

	// While a reply is written: an estimate. Then the measured speed of the latest reply long enough to tell. Agent CLIs
	// report no token counts, so there is nothing to check an estimate against and none is shown.
	const live = $derived(chat?.running && !chat.acp ? chat.liveSpeed : null);
	const measured = $derived.by(() => {
		for (let i = calls.length - 1; i >= 0; i--) {
			const n = measuredSpeed(calls[i]!);
			if (n !== null) return n;
		}
		return null;
	});
	// Replies stored by an older server only have their total time, wait included.
	const overall = $derived(last?.durationMs && last.outputMs === undefined && last.usage?.output ? last.usage.output / (last.durationMs / 1000) : null);
	const tps = $derived(live ?? measured ?? overall);
	const average = $derived(averageSpeed(calls));
	const lastPrompt = $derived(last?.usage ? last.usage.input + (last.usage.cacheRead ?? 0) + (last.usage.cacheWrite ?? 0) : 0);
	const lastHit = $derived(lastPrompt > 0 ? ((last!.usage!.cacheRead ?? 0) / lastPrompt) * 100 : null);

	// Elapsed time of the current run, ticking once a second while the agent works.
	let now = $state(Date.now());
	const startedAt = $derived(chat?.running ? (chat.runStartedAt ?? null) : null);
	$effect(() => {
		if (startedAt === null) return;
		return onSecond(value => { now = value; });
	});
	const elapsed = $derived(startedAt === null ? "" : clock(Math.max(0, now - startedAt)));

	const footer = $derived(app.prefs.footer);
	const visible = $derived(visibleFooter(footer));
	/** What this chat was set up with (instructions, skills, servers, roles, templates, commands): bare counts said nothing, so one button lists them by name. */
	const setupOf = (id: FooterItemId): RowMenuItem | null => {
		if (id === "agents" && ctxFiles) return { icon: "file", label: t("지침 {n}개", { n: ctxFiles }), title: filesTip, run: () => (openKey = ctxKey) };
		if (id === "skills" && skillCount) return { icon: "skill", label: t("스킬 {n}개", { n: skillCount }), title: skillsTip, run: () => app.openSkills(pane.id) };
		if (id === "mcp" && mcpHere && mcpHere.ready > 0) return { icon: "plug", label: t("MCP 서버 {n}개", { n: mcpHere.ready }), title: mcpTip, run: () => app.openMcp() };
		if (id === "roles" && rolesCount) return { icon: "bot", label: t("서브에이전트 역할 {n}개", { n: rolesCount }), title: rolesTip, run: () => app.openSubagents(pane.id) };
		if (id === "templates" && builtinTplNames?.length) return { icon: "prompt", label: t("프롬프트 템플릿 {n}개", { n: builtinTplNames.length }), title: builtinTplTip, run: () => app.openTemplates(pane.id) };
		if (id === "commands" && tplNames?.length) return { icon: "list", label: t("확장 명령 {n}개", { n: tplNames.length }), title: tplTip, run: () => app.openCommands(pane.id) };
		return null;
	};
	const setup = $derived(visible.flatMap((id) => { const item = setupOf(id); return item ? [item] : []; }));
	const setupTip = $derived(setup.map((s) => s.label).join("\n"));
	let menu: ReturnType<typeof RowMenu> | undefined = $state();
	let menuId = $state<string | null>(null);

	const ring = 2 * Math.PI * 7;
	// A compaction hint can be useful early; only a nearly full window needs warning colours.
	const level = $derived(ctx === null || !win ? "" : contextLevel(ctxPct));
	// Only the context dialog distinguishes performance metrics by hue.
	function reading(hue: "ok" | "peer", level: Level) {
		return level ? `color-mix(in srgb, var(--${hue}) ${level === "warn" ? 75 : 50}%, var(--text-dim))` : `var(--${hue})`;
	}
	const hitInk = $derived(reading("ok", cacheLevel(hit, Math.max(calls.length, chat?.usage?.turns ?? 0))));
	const speedInk = (rate: number | null) => reading("peer", speedLevel(rate));
	const pct = (n: number) => (n >= 10 ? n.toFixed(0) : n.toFixed(1));

	const contextPercent = $derived(formatContextPercent(ctxPct));
	const ctxWindow = $derived(win ? ` / ${win.toLocaleString(localeTag())} ${t("토큰")} (${contextPercent})` : ` ${t("토큰")}`);
	const ctxDisplay = $derived(acpContext ? `${compact(acpContext.used)}/${compact(acpContext.size)}` : ctx === null ? "—" : win ? contextPercent : compact(ctx));
	const ctxTip = $derived(
		[
			ctx === null
				? t("현재 컨텍스트 사용량을 아직 측정하지 못했습니다")
				: (estimated ? t("컨텍스트 추정 {used}{window}", { used: ctx.toLocaleString(localeTag()), window: ctxWindow }) : t("컨텍스트 {used}{window}", { used: ctx.toLocaleString(localeTag()), window: ctxWindow })),
			estimated ? t("마지막 모델 호출 기준이며, 새 입력과 도구 결과는 포함되지 않습니다") : "",
			showCompactionHint(ctxPct) && chat?.compaction?.supported ? t("컨텍스트 압축으로 오래된 기록을 요약할 수 있습니다") : "",
			chat?.compaction?.autoEnabled ? t("서버의 pi 자동 압축이 켜져 있습니다") : "",
		]
			.filter(Boolean)
			.join("\n"),
	);
	const hitTip = $derived(
		hit === null
			? t("캐시 적중률 · 응답 후 표시됩니다")
			: [t("캐시 적중률 {n}%", { n: pct(hit) }), t("프롬프트 {prompt} 토큰 중 {read} 토큰을 캐시에서 읽었습니다", { prompt: prompt.toLocaleString(localeTag()), read: totals.cacheRead.toLocaleString(localeTag()) }), lastHit === null ? "" : t("마지막 호출 {n}%", { n: pct(lastHit) })].filter(Boolean).join("\n"),
	);
	const costTip = $derived(
		costLabel
			? [
					t("세션 누적 비용 {cost}", { cost: costLabel }),
					t("입력 {input} · 출력 {output} 토큰", {
						input: totals.input.toLocaleString(localeTag()),
						output: totals.output.toLocaleString(localeTag()),
					}),
					t("시스템 모델·/btw 등 백그라운드 호출은 제외됩니다"),
					t("눌러서 컨텍스트 구성 보기"),
				].join("\n")
			: "",
	);
	const latestTip = $derived(
		tps === null
			? t("출력 속도 · 응답 후 표시됩니다")
			: live !== null
				? t("출력 속도 약 {n} 토큰/초 (작성 중 추정, 생각 포함)", { n: tps.toFixed(1) })
				: measured !== null
					? t("출력 속도 {n} 토큰/초 (최근 응답, 첫 토큰 대기 제외)", { n: tps.toFixed(1) })
					: t("출력 속도 {n} 토큰/초 (마지막 응답, 대기 시간 포함)", { n: tps.toFixed(1) }),
	);
	const averageTip = $derived(average ? t("평균 {n} 토큰/초 (불러온 응답 {count}개)", { n: average.rate.toFixed(1), count: average.count }) : "");
	const tpsTip = $derived([latestTip, averageTip].filter(Boolean).join("\n"));
	const speed = (n: number) => (n >= 100 ? n.toFixed(0) : n.toFixed(1));
	const speedText = $derived.by(() => {
		const one = tps === null ? null : speed(tps);
		const avg = average && speed(average.rate);
		if (footer.speed === "average") return avg && t("평균 {n}", { n: avg });
		return footer.speed === "both" && one && avg ? t("{n} · 평균 {avg}", { n: one, avg }) : one;
	});
	/** The same figures for the context dialog, where both speeds always show. */
	const statistics = $derived([
		{ label: t("캐시 적중률"), value: hit === null ? null : pct(hit), unit: "%", ink: hitInk, note: lastHit === null ? "" : t("마지막 호출 {n}%", { n: pct(lastHit) }) },
		{ label: t("출력 속도"), value: tps === null ? null : speed(tps), unit: "tps", ink: speedInk(tps), note: tps === null ? "" : live !== null ? t("작성 중 추정") : measured !== null ? t("최근 응답") : t("대기 시간 포함") },
		{ label: t("평균 속도"), value: average && speed(average.rate), unit: "tps", ink: speedInk(average?.rate ?? null), note: average ? t("응답 {n}개", { n: average.count }) : "" },
	]);
	const statisticsNote = $derived([
		prompt > 0 ? t("프롬프트 {prompt} 토큰 중 {read} 토큰을 캐시에서 읽었습니다", { prompt: prompt.toLocaleString(localeTag()), read: totals.cacheRead.toLocaleString(localeTag()) }) : t("응답 후 표시됩니다"),
		average ? t("평균 속도는 불러온 응답 기준이며 첫 토큰 대기를 뺍니다") : "",
	].filter(Boolean).join("\n"));
</script>

<!-- Reserve room before the first reply; allow narrow screens to wrap without clipping. -->
<div class="statusline mono" data-part="statusline" data-pane-space data-layout={footer.layout} data-align={footer.align} role="group" aria-label={t("대화 통계")}>
	<div class="metrics" data-pane-space>
		{#each extensions.statuses as item (`${item.owner}:${item.id}`)}
			<StatusItem title={item.owner}>{item.text}</StatusItem>
		{/each}
		{#each visible as id (id)}
			{#if id === "elapsed"}
				{#if elapsed}
					<StatusItem icon="clock" label={t("이번 실행 경과 시간 {v}", { v: elapsed })} title={t("이번 실행 경과 시간")}>{elapsed}</StatusItem>
				{/if}
			{:else if id === "mcp" && mcpHere && mcpHere.failed > 0}
				<!-- a failed server needs a look, so it stands on its own in red -->
				<StatusItem icon="plug" level="danger" onclick={() => app.openMcp()} label={t("MCP 서버 {n}개", { n: mcpHere.ready })} title={mcpTip}>{t("{n}개 실패", { n: mcpHere.failed })}</StatusItem>
			{:else if id === "context" && (!emptyChat || (ctx ?? 0) > 0)}
				<StatusItem onclick={() => (openKey = ctxKey)} level={level} empty={ctx === null} label={t("컨텍스트 사용량 {v}", { v: ctx === null ? t("측정 전") : ctxDisplay })} title={ctxTip}>
					{#snippet mark()}
						<svg class="ring" viewBox="0 0 18 18" aria-hidden="true">
							<circle cx="9" cy="9" r="7" class="track" />
							<circle cx="9" cy="9" r="7" class="fill" stroke-dasharray={ring} stroke-dashoffset={ring * (1 - Math.min(100, ctxPct) / 100)} />
						</svg>
					{/snippet}
					{ctxDisplay}
				</StatusItem>
			{:else if id === "cost"}
				{#if costLabel}
					<StatusItem icon="dollar" onclick={() => (openKey = ctxKey)} label={t("세션 누적 비용 {cost}", { cost: costLabel })} title={costTip}>{costLabel.replace("$", "")}</StatusItem>
				{/if}
			{:else if id === "cache" && (!emptyChat || hit !== null)}
				<StatusItem onclick={() => (openKey = ctxKey)} icon="cache" empty={hit === null} label={t("캐시 적중률 {v}", { v: hit === null ? t("측정 전") : `${pct(hit)}%` })} title={hitTip}>{hit === null ? "—" : `${pct(hit)}%`}</StatusItem>
			{:else if id === "speed" && (!emptyChat || speedText)}
				<StatusItem onclick={() => (openKey = ctxKey)} icon="gauge" empty={!speedText} unit="tps" label={t("출력 속도 {v}", { v: speedText ? `${speedText} tps` : t("측정 전") })} title={tpsTip}>{speedText ?? "—"}</StatusItem>
			{/if}
		{/each}
	</div>
	{#if setup.length}
		<IconButton icon="sliders" size="sm" class="setup tap" aria-haspopup="menu" aria-expanded={menuId === "setup"} onclick={(e) => menu?.click(e, "setup", () => setup)} label={t("기타")} title={setupTip} />
	{/if}
</div>
<RowMenu bind:this={menu} bind:open={menuId} />

{#if openKey && openKey === ctxKey && app.api}
	{#key openKey}
		<SessionContext {statistics} {statisticsNote} sessionId={pane.id} cwd={app.workdirAbs} api={app.api} onclose={() => (openKey = null)} />
	{/key}
{/if}

<style>
	/* StatusItem groups each reading on a quieter surface than the round setup button. */
	.statusline {
		display: flex;
		align-items: center;
		justify-content: center; /* A lone setup button; populated start-aligned metrics fill the spare width. */
		column-gap: 8px;
		min-height: 32px; /* Reserve one 24px item plus the top gap before readings arrive. */
		padding-top: 8px; /* Composer already provides both horizontal gutters. */
		font-size: var(--fs-xs); /* 12px: 11px was unreadable on a phone */
		line-height: 16px;
		font-variant-numeric: tabular-nums;
		color: var(--text-dim); /* 4.5:1 or better on the page in both themes (the old faint grey was 2.3 to 2.7) */
		user-select: none;
	}
	.statusline :global(.ring) {
		width: 12px; /* the same even size as the other marks (StatusItem) */
		height: 12px;
		transform: translateY(-0.375px) rotate(-90deg); /* match the digit ink centre in StatusItem */
		flex: none;
	}
	.statusline :global(.ring circle) {
		fill: none;
		stroke-width: 2.2;
	}
	.statusline :global(.ring .track) {
		stroke: color-mix(in srgb, currentColor 25%, transparent);
	}
	.statusline :global(.ring .fill) {
		stroke: currentColor;
		stroke-linecap: round;
		transition: stroke-dashoffset var(--motion-slow) var(--ease);
	}
	.statusline :global(.setup) {
		margin-block: -4px; /* keep the 32px target on the 24px status row */
		overflow: visible; /* let .tap extend beyond the icon button on touch screens */
	}
	.statusline :global(.setup svg) {
		width: 14px;
		height: 14px;
		stroke-width: 1.5;
	}
	.statusline :global(.setup)::before {
		content: "";
		position: absolute;
		inset: 4px;
		border-radius: 50%;
		background: var(--bg-hover);
		z-index: -1;
	}
	.statusline[data-align="center"] { column-gap: 4px; }
	.statusline[data-align="center"] .metrics { column-gap: 8px; }
	.statusline :global(.setup .ripple) {
		display: none; /* the unclipped touch target would let the ripple widen the row */
	}
	.statusline :global(.setup[aria-expanded="true"]) {
		color: var(--text);
		background: var(--bg-active);
	}
	.statusline[data-align="center"] .metrics {
		flex: 0 1 auto;
		justify-content: safe center;
	}
	.statusline .metrics:not(:has(> *)) { display: none; }
	/* Only the metrics scroll, never the pane. */
	.metrics {
		display: flex;
		flex: 1;
		flex-wrap: wrap;
		row-gap: 4px;
		min-width: 0;
		align-items: center;
		column-gap: inherit;
		padding: 4px;
		margin: -4px; /* preserve focus rings at both edges of the scroller */
		overflow-x: auto;
		overflow-y: hidden;
		scrollbar-width: none;
	}
	.statusline[data-layout="scroll"] .metrics { flex-wrap: nowrap; }
	.metrics::-webkit-scrollbar { display: none; }
	.metrics > :global(*) { flex: none; }
	@container (max-width: 420px) {
		.statusline {
			min-height: 28px;
			padding-top: 4px;
		}
		.statusline[data-layout="auto"] .metrics { flex-wrap: nowrap; }
		.statusline :global(.ring) {
			width: 10px;
			height: 10px;
		}
	}
</style>
