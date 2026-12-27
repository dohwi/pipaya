<script lang="ts">
	import EmptyState from "../ui/EmptyState.svelte";
	import IconButton from "../ui/IconButton.svelte";
	import { abortable } from "../../lib/abortable";
	import Notice from "../ui/Notice.svelte";
	import { msg, t } from "../../lib/i18n";
	import { compact, formatBytes, formatCost } from "../../lib/format";
	import { computeContextBreakdown } from "../../lib/context-breakdown";
	import { collapseIn, collapseOut } from "../../lib/motion";
	import { untrack } from "svelte";
	import { errorText, type Api, type ApiError } from "../../lib/api";
	import { app } from "../../lib/store.svelte";
	import type { Level } from "../../lib/status-level";
	import type { SessionContext } from "../../lib/types";
	import DialogBody from "../ui/DialogBody.svelte";
	import Icon from "../ui/Icon.svelte";
	import Modal from "../ui/Modal.svelte";
	import Segmented from "../ui/Segmented.svelte";
	
	/** One headline figure; `value` null: not measured yet. */
	type Statistic = { label: string; value: string | null; unit: string; level: Level; note: string };
	/** sessionId null: preview of a new conversation in `cwd`. */
	let { sessionId, cwd = "", api, onclose, statistics = [], statisticsNote = "" }: { statistics?: Statistic[]; statisticsNote?: string; sessionId: string | null; cwd?: string; api: Api; onclose: () => void } = $props();
	let data = $state<SessionContext | null>(null);
	let loading = $state(true);
	let error = $state("");
	let refresh = $state(0);
	/** Which sources are unfolded, by key. A plain <details> snaps open, so the fold is drawn by hand to animate. */
	let opened = $state<Record<string, boolean>>({});
	const scope = { global: msg("전역"), ancestor: msg("상위 폴더"), cwd: msg("프로젝트") };
	/** AGENTS.md filter: all, the global file, or the project's (its folder and the ones above it). Numbers keep the apply order. */
	type Part = "all" | "global" | "project";
	let part = $state<Part>("all");
	const inPart = (x: { scope: string }) => part === "all" || (part === "global" ? x.scope === "global" : x.scope !== "global");
	const partCount = (k: Part) => (data?.instructions ?? []).filter((x) => k === "all" || (k === "global" ? x.scope === "global" : x.scope !== "global")).length;
	const source = { session: msg("이 대화의 도구 목록"), always: msg("항상 포함"), image: msg("이미지 모델") };
	const kindName = { sdk: msg("출처 SDK"), runtime: msg("출처 서버"), extension: msg("출처 확장"), helper: msg("출처 보조 모델") };
	const promptGroups = [
		{ delivery: "request" as const, name: msg("요청마다 함께 가는 문구"), hint: msg("pi SDK가 제공자별로 요청에 직접 넣는 문구입니다. 이 대화의 모델과 로그인에 해당할 때만 \"적용 중\"입니다.") },
		{ delivery: "event" as const, name: msg("상황이 생길 때만 가는 문구"), hint: msg("피어 메시지, @멘션, 압축 직후처럼 해당 상황에서만 대화에 들어갑니다. 매 요청에 따라가지 않습니다.") },
		{ delivery: "separate" as const, name: msg("별도 모델 호출의 프롬프트"), hint: msg("대화와 별개로 서버가 직접 모델을 부르는 프롬프트입니다(요약, 제목, 그룹 이름). 이 대화의 요청 크기에 들어가지 않습니다.") },
	];
	const encoder = new TextEncoder();
	/** Entries that do not apply to this session are left out; the rest is read-only background. */
	const shownPrompts = $derived((data?.systemPrompts ?? []).filter((x) => x.active));
	/** Only tools actually handed to the model; ones switched off in the settings are withheld and not listed. */
	const activeTools = $derived((data?.toolSpecs ?? []).filter((x) => x.enabled));
	const baseBytes = $derived(data ? encoder.encode(data.systemPrompt).length + encoder.encode(data.skillsPrompt ?? "").length : 0);
	const toolTotal = $derived((data?.toolSpecs ?? []).filter((x) => x.enabled).reduce((n, x) => n + x.bytes, 0));
	const toolText = (x: { name: string; description: string; parameters: unknown }) => `${x.description}\n\n${JSON.stringify(x.parameters, null, 2)}`;
	const bytes = formatBytes;
	const chat = $derived(sessionId ? app.chatOf(sessionId) : null);
	const usage = $derived(chat?.usage ?? null);
	const costLabel = $derived(formatCost(usage?.cost));
	const breakdown = $derived(data ? computeContextBreakdown(data) : null);
	const barItems = $derived((breakdown?.items ?? []).filter((x) => x.bytes > 0));
	const fmtPct = (n: number) => (n <= 0 ? "—" : n < 0.1 ? "<0.1%" : `${n >= 10 ? n.toFixed(0) : n.toFixed(1)}%`);

	// A run captures the instructions, so refresh when the conversation progresses (never on streaming deltas).
	// Cleanup aborts obsolete requests on refresh, server/session switch, or dialog close.
	$effect(() => {
		refresh;
		// AGENTS.md / skills edited on disk arrive as skills_updated (AgentsWatcher).
		app.skillsTick;
		chat?.historyTail;
		chat?.historyEdits;
		chat?.compacting;
		const running = chat?.running;
		const id = sessionId;
		const dir = id ? "" : cwd;
		const source = api;
		const model = app.effectiveModelOf(id);
		const target = model ? { provider: model.provider, model: model.id } : undefined;
		untrack(() => { loading = true; error = ""; });
		return abortable((signal) => (id ? source.sessionContext(id, signal) : source.previewContext(dir, signal, target)), {
			delay: running && untrack(() => data !== null) ? 200 : 0,
			ok: (result) => (data = result),
			// Duck-typed: don't depend on class identity (HMR/duplicated module instances break instanceof).
			fail: (e) => (error = (e as ApiError)?.status === 404 && /route/i.test((e as Error).message)
				? t("서버가 이 기능을 지원하지 않습니다. 서버를 최신 버전으로 재시작한 뒤 다시 시도하세요.")
				: errorText(e)),
			done: () => (loading = false),
		});
	});


	const subText = $derived(
		data
			? (data.state === "applied" ? t("이 대화에 적용 중") : sessionId ? t("아직 적용 전 · 다음 메시지부터 적용됩니다") : t("새 대화에 적용될 내용"))
			: null,
	);
</script>

<!-- one row header for every foldable source (AGENTS.md files, the base prompt, tools, system texts) -->
{#snippet foldHead(key: string, name: string, meta: string, mono: boolean, when?: string)}
	<button class="fold" onclick={() => (opened[key] = !opened[key])} aria-expanded={!!opened[key]}>
		<span class="label"><span class="source-name" class:mono>{name}</span><span class="meta">{meta}</span>{#if when}<span class="when-line">{when}</span>{/if}</span>
		<span class="chev" class:open={opened[key]}><Icon name="chevron-right" /></span>
	</button>
{/snippet}

<Modal {onclose} title={t("적용된 컨텍스트")} sub={subText} width="xl" maxHeight="720px" safeArea portal>
	{#snippet headerActions()}
		<IconButton icon="retry" label={t("새로고침")} tip onclick={() => refresh++} disabled={loading} />
	{/snippet}
	<DialogBody busy={loading}>
			{#if error}
				<div class="gap"><Notice tone="warn" onretry={() => refresh++}>{error}</Notice></div>
			{/if}
			{#if statistics.length}
				<section class="metrics" aria-label={t("대화 통계")}>
					<dl class="stats">
						{#each statistics as s (s.label)}
							<div class="stat">
								<dt>{s.label}</dt>
								<dd class="stat-value {s.level}" class:none={s.value === null}>{s.value ?? "—"}{#if s.value !== null}<span class="stat-unit">{s.unit}</span>{/if}</dd>
								{#if s.note}<dd class="stat-note">{s.note}</dd>{/if}
							</div>
						{/each}
					</dl>
					{#if statisticsNote}<p>{statisticsNote}</p>{/if}
				</section>
			{/if}
			{#if !data && loading}
				<EmptyState loading />
			{:else if data}
				{#each data.warnings as warning}
					<div class="gap"><Notice tone="warn"><span class="mono">{warning.path}</span><br />{warning.message}</Notice></div>
				{/each}
				{#if breakdown && (breakdown.totalBytes > 0 || costLabel)}
					<section class="summary-card" aria-label={t("컨텍스트 구성 및 비용")}>
						<div class="summary-head">
							<span class="summary-title">{t("컨텍스트 구성")}</span>
							<span class="summary-totals mono">
								{#if breakdown.totalBytes > 0}
									<span>{t("약 {n} 토큰", { n: compact(breakdown.totalEstTokens) })}</span>
									<span class="dot-sep" aria-hidden="true">·</span>
									<span>{bytes(breakdown.totalBytes)}</span>
								{:else if costLabel}
									<span class="summary-cost">{costLabel}</span>
								{/if}
							</span>
						</div>
						{#if barItems.length > 0}
							<div class="bar" role="img" aria-label={t("항목별 컨텍스트 비중")}>
								{#each barItems as seg (seg.id)}
									<div
										class="bar-seg tone-{seg.tone}"
										style:flex="{seg.bytes} 0 0"
										data-tip={`${t(seg.labelKey)}: ${bytes(seg.bytes)} (${t("약 {n} 토큰", { n: compact(seg.estTokens) })}, ${fmtPct(seg.pct)})`}
									></div>
								{/each}
							</div>
						{/if}
						<div class="bd-list">
							{#each breakdown.items as row (row.id)}
								<div class="bd-row" class:empty={row.bytes === 0}>
									<span class="bd-name">
										<span class="bd-dot tone-{row.tone}" aria-hidden="true"></span>
										<span>{t(row.labelKey)}</span>
									</span>
									<span class="bd-vals mono">
										<span class="bd-tok">{row.bytes > 0 ? t("~{n} 토큰", { n: compact(row.estTokens) }) : "—"}</span>
										<span class="bd-bytes">{bytes(row.bytes)}</span>
										<span class="bd-pct">{fmtPct(row.pct)}</span>
									</span>
								</div>
							{/each}
						</div>
						{#if usage && costLabel}
							<div class="usage-foot mono">
								<span>{t("세션 누적 비용")} <strong>{costLabel}</strong></span>
								<span class="usage-toks">
									{t("입력 {input} · 출력 {output} · 캐시 {cache}", {
										input: compact(usage.input),
										output: compact(usage.output),
										cache: compact(usage.cacheRead),
									})}
								</span>
							</div>
						{/if}
					</section>
				{/if}
				<h2 class="part">{t("사용자 정의")}</h2>
				<section class="group">
					<h3>{t("지침 (적용 순서)")}</h3>
					{#if data.instructionTarget}
						<p class="note mono">{data.instructionTarget.provider} / {data.instructionTarget.id} · {bytes(data.instructions.reduce((n, i) => n + i.bytes, 0))}</p>
					{/if}
					{#if data.instructions.length}
						<div class="tabs"><Segmented tabs label={t("적용 범위")} value={part} onchange={(id) => (part = id)} options={[
							{ id: "all", label: `${t("전체")} ${partCount("all")}` },
							{ id: "global", label: `${t("전역")} ${partCount("global")}` },
							{ id: "project", label: `${t("프로젝트")} ${partCount("project")}` },
						]} /></div>
					{/if}
					{#each data.instructions as instruction, i (instruction.path)}
						{#if inPart(instruction)}
						<div class="source">
							{@render foldHead(instruction.path, `${i + 1}.\u00a0${instruction.path}`, `${t(scope[instruction.scope])} · ${instruction.modelSpecific ? t("모델별 지침") + " · " : ""}${bytes(instruction.bytes)}`, true)}
							{#if opened[instruction.path]}<pre in:collapseIn out:collapseOut>{instruction.content}</pre>{/if}
						</div>
						{/if}
					{:else}
						<EmptyState tone="dashed" compact>{t("적용된 지침 파일이 없습니다.")}</EmptyState>
					{/each}
					{#if data.instructions.length && !partCount(part)}<EmptyState tone="dashed" compact>{t("이 범위에 적용된 지침 파일이 없습니다.")}</EmptyState>{/if}
				</section>
				<div class="rest">
					<h2 class="part">{t("시스템 정의")}</h2>
				<section class="group">
					<div class="source">
						{@render foldHead("base", t("기본 프롬프트"), `${t("{n}개", { n: 1 + (data.skillsPrompt ? 1 : 0) })} · ${t("읽기 전용")} · ${bytes(baseBytes)}`, false)}
						{#if opened.base}
							<div class="inner" in:collapseIn out:collapseOut>
								{#each [
									{ key: "system", name: t("시스템"), text: data.systemPrompt, meta: sessionId ? t("이 대화 기본") : t("새 대화 기본") },
									{ key: "skills", name: t("스킬"), text: data.skillsPrompt, meta: t("{n}개 주입 중", { n: data.skills.length }) },
								] as block (block.key)}
									{#if block.text}
										<div class="source">
											{@render foldHead(block.key, block.name, `${block.meta} · ${bytes(encoder.encode(block.text).length)}`, false)}
											{#if opened[block.key]}<pre in:collapseIn out:collapseOut>{block.text}</pre>{/if}
										</div>
									{/if}
								{/each}
							</div>
						{/if}
					</div>
				</section>
				<section class="group">
					<div class="source">
						{@render foldHead("tools", t("도구"), `${t("{n}개", { n: activeTools.length })} · ${bytes(toolTotal)}`, false)}
						{#if opened.tools}
							<div class="inner" in:collapseIn out:collapseOut>
								<p class="note">{t("모델이 매 요청마다 받는 도구 정의입니다. 이 대화에 적용된 도구만 보입니다.")}</p>
								{#each activeTools as tool (tool.name)}
									<div class="source">
										{@render foldHead(`tool:${tool.name}`, tool.name, `${t(source[tool.source])} · ${bytes(tool.bytes)}`, true)}
										{#if opened[`tool:${tool.name}`]}<pre in:collapseIn out:collapseOut>{toolText(tool)}</pre>{/if}
									</div>
								{:else}
									<EmptyState>{t("이 대화에 주어지는 도구가 없습니다.")}</EmptyState>
								{/each}
							</div>
						{/if}
					</div>
				</section>
				<section class="group">
					<div class="source">
						{@render foldHead("prompts", t("시스템이 추가하는 문구"), `${t("{n}개", { n: shownPrompts.length })} · ${t("읽기 전용")}`, false)}
						{#if opened.prompts}
							<div class="inner" in:collapseIn out:collapseOut>
								{#each promptGroups as g (g.delivery)}
									{@const list = shownPrompts.filter((x) => x.delivery === g.delivery)}
									{#if list.length}
										<p class="note">{t(g.name)} — {t(g.hint)}</p>
										{#each list as p (p.id)}
											<div class="source">
												{@render foldHead(`prompt:${p.id}`, p.title, `${t(kindName[p.kind])} · ${bytes(p.bytes)}`, false, p.when)}
												{#if opened[`prompt:${p.id}`]}<pre in:collapseIn out:collapseOut>{p.text}</pre>{/if}
											</div>
										{/each}
									{/if}
								{/each}
							</div>
						{/if}
					</div>
				</section>
				</div>
			{/if}
	</DialogBody>
</Modal>

<style>
	.metrics { display: grid; gap: 8px; padding-bottom: 16px; }
	.metrics p { color: var(--text-dim); line-height: 16px; font-size: var(--fs-xs); white-space: pre-line; margin: 0; }
	/* one card, equal cells split by hairlines: the figures read first, their names and notes stay quiet */
	.stats { display: grid; grid-auto-flow: column; grid-auto-columns: minmax(0, 1fr); margin: 0; padding: 12px 0; border: 1px solid var(--border); border-radius: var(--radius); background: var(--bg-side); }
	.stat { min-width: 0; padding: 0 12px; }
	.stat + .stat { border-left: 1px solid var(--border); }
	.stat dt, .stat-note { font-size: var(--fs-xs); line-height: 16px; color: var(--text-dim); }
	.stat dd { margin: 0; }
	.stat .stat-value { margin: 4px 0; font-size: var(--fs-2xl); font-weight: 600; line-height: 24px; color: var(--text); font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
	.stat .stat-value.warn { color: var(--warn); }
	.stat .stat-value.danger { color: var(--danger); }
	.stat .stat-value.none { color: var(--text-faint); }
	.stat-unit { margin-left: 4px; font-size: var(--fs-xs); font-weight: 400; color: var(--text-dim); }

	.source { border: 1px solid var(--border); border-radius: var(--radius); overflow: hidden; }
	.source + .source { margin-top: 8px; }
	.group + .group { margin-top: 8px; }
	/* a paragraph of its own: what the system adds, apart from the AGENTS.md the user writes */
	.part { margin: 0 0 8px 0; font-size: var(--fs-sm); line-height: 20px; font-weight: 600; color: var(--text); } /* whole pixels: 1.55 made it 20.14 and every card below sat on a fraction */
	.rest { margin-top: 24px; padding-top: 24px; border-top: 1px solid var(--border); }
	h3 { margin: 0 0 8px 0; font-size: var(--fs-xs); line-height: 16px; font-weight: 600; color: var(--text-faint); }
	.fold:focus-visible { outline-offset: -2px; border-radius: inherit; } /* the fold fills its rounded, clipped source card */
	.fold { display: flex; align-items: center; justify-content: space-between; gap: 12px; width: 100%; padding: 12px; text-align: left; overflow-wrap: anywhere; }
	/* hover only where a pointer hovers: on touch it stuck on the last tapped row and read as selected */
	@media (hover: hover) { .fold:hover { background: var(--bg-hover); } }
	/* a full-width row must not shrink when pressed (the global 0.97 press scale is meant for small buttons): feedback is a tint */
	.fold:active { scale: none; background: var(--bg-active); }
	/* name and its facts share one line; a long path pushes the facts under it */
	.label { min-width: 0; display: flex; flex-wrap: wrap; align-items: baseline; column-gap: 8px; }
	.label > .when-line { flex-basis: 100%; }
	/* the arrow turns in step with the body: same duration and curve as collapseIn (open) / collapseOut (close) */
	.chev { flex: none; display: grid; color: var(--text-faint); transition: transform var(--motion-fast) var(--ease-exit); }
	.chev.open { transition: transform var(--motion-normal) var(--ease); }
	.chev.open { transform: rotate(90deg); }
	.chev :global(svg) { width: 16px; height: 16px; stroke-width: 2; }
	.source-name { display: block; font-size: var(--fs-xs); line-height: 20px; }
	.meta { display: block; color: var(--text-faint); font-size: var(--fs-2xs); line-height: 16px; }
	pre { border-top: 1px solid var(--border); margin: 0; padding: 12px; max-height: 360px; overflow-x: hidden; overflow-y: auto; white-space: pre-wrap; overflow-wrap: anywhere; font: 12px/1.7 var(--mono); background: var(--bg); user-select: text; }

	.gap { margin-bottom: 8px; }
	.tabs { margin-bottom: 8px; }
	/* the same 12px on all four sides of an opened card, and the same 8px between rows as outside it */
	.inner { display: flex; flex-direction: column; gap: 8px; padding: 12px; border-top: 1px solid var(--border); }
	.inner > .source, .inner > .note { margin: 0; }
	/* a group caption after a row starts a new block: 16px above it, 8px to its own rows */
	.inner > .source + .note { margin-top: 8px; }
	.note { overflow-wrap: anywhere; margin: 0 0 8px; font-size: var(--fs-2xs); line-height: 16px; color: var(--text-faint); }
	.when-line { display: block; margin-top: 4px; font-size: var(--fs-2xs); line-height: 16px; color: var(--text-faint); overflow-wrap: anywhere; }

	.summary-card { border: 1px solid var(--border); border-radius: var(--radius); padding: 12px; margin-bottom: 16px; background: var(--bg-side); }
	.summary-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-bottom: 12px; }
	.summary-title { font-size: var(--fs-sm); font-weight: 600; line-height: 20px; color: var(--text); }
	.summary-totals { display: inline-flex; align-items: center; gap: 4px; font-size: var(--fs-xs); line-height: 16px; color: var(--text-dim); font-variant-numeric: tabular-nums; }
	.summary-cost { color: var(--text); font-weight: 600; }
	.dot-sep { color: var(--text-faint); }
	.bar { display: flex; height: 8px; border-radius: var(--radius-xs); overflow: hidden; background: var(--bg-active); margin-bottom: 12px; }
	.bar-seg { height: 100%; min-width: 4px; }
	.bar-seg + .bar-seg { border-left: 1px solid var(--bg-side); }
	.tone-info { background: var(--text); }
	.tone-ok { background: var(--text-dim); }
	.tone-warn { background: var(--text-faint); }
	.tone-accent { background: var(--border-strong); }
	.tone-muted { background: var(--border); }
	.bd-list { display: flex; flex-direction: column; gap: 4px; }
	.bd-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; font-size: var(--fs-xs); line-height: 20px; color: var(--text); }
	.bd-row.empty { color: var(--text-faint); }
	.bd-name { display: inline-flex; align-items: center; gap: 8px; min-width: 0; }
	.bd-dot { width: 8px; height: 8px; border-radius: 50%; flex: none; }
	.bd-vals { display: inline-flex; align-items: center; gap: 12px; flex: none; font-variant-numeric: tabular-nums; color: var(--text-dim); }
	.bd-row.empty .bd-vals { color: var(--text-faint); }
	.bd-tok { min-width: 72px; text-align: right; }
	.bd-bytes { min-width: 60px; text-align: right; color: var(--text-faint); }
	.bd-pct { min-width: 40px; text-align: right; }
	.usage-foot { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-top: 12px; padding-top: 12px; border-top: 1px solid var(--border); font-size: var(--fs-xs); line-height: 20px; color: var(--text-dim); font-variant-numeric: tabular-nums; }
	.usage-foot strong { color: var(--text); font-weight: 600; }
	.usage-toks { color: var(--text-faint); }
	@media (max-width: 480px) {
		.bd-bytes { display: none; }
	}
</style>
