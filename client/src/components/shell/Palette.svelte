<script lang="ts">
	import Button from "../ui/Button.svelte";
	import type { Continuation } from "../../lib/api";
	import type { ServerLink } from "../../lib/server-link.svelte";
	import EmptyState from "../ui/EmptyState.svelte";
	import { modalLayer } from "../../lib/dialog";
	import { backTrail } from "../../lib/back-steps.svelte";
	import Select from "../ui/Select.svelte";
	import { tick, untrack } from "svelte";
	import { ACTIVITY_ICON, ACTIVITY_LABEL, ACTIVITY_TONE, activitySummary, URGENCY, type Activity } from "../../lib/activity";
	import type { PaletteAction, PaletteChatStatus, PaletteItem } from "../../lib/store-model";
	import { findChat, showWorkStatus, showRecentChats } from "../../lib/commands";
	import { chatSearchMatches } from "../../lib/chat-search";
	import Badge from "../ui/Badge.svelte";
	import Handle from "../ui/Handle.svelte";
	import AgentBadge from "./AgentBadge.svelte";
	import { t } from "../../lib/i18n";
	import { fadeIn, fadeOut, isPhone, modalIn, modalOut, surfaceIn, surfaceOut } from "../../lib/motion";
	import { sheetPull } from "../../lib/sheet";
	import Icon from "../ui/Icon.svelte";
	import IconButton from "../ui/IconButton.svelte";
	import { app } from "../../lib/store.svelte";
	import { uniqueBy } from "../../lib/unique";
	import { verticalFade } from "../../lib/edge-fade";
	import { fullTime } from "../../lib/format";
	import { livePast } from "../../lib/minute-clock.svelte";

	/** Ties the search field to the list for assistive tech: focus stays in the field while the arrows move the selection. */
	const uid = $props.id();
	const optionId = (i: number) => `${uid}-opt-${i}`;

	const spec = $derived(app.palette);
	const onpick = $derived(spec?.onpick);
	let query = $state("");
	type Filter = "all" | "open" | "active" | PaletteChatStatus;
	let filter = $state<Filter>("all");
	const filters = $derived<{ value: Filter; label: string }[]>([
		{ value: "all", label: t("모든 상태") },
		{ value: "open", label: t("열린 대화") },
		{ value: "closed", label: t("닫은 대화") },
		...(["working", "asking", "failed", "done", "idle"] as const).map((value) => ({ value, label: ACTIVITY_LABEL[value] })),
	]);
	let selected = $state<string | null>(null);
	let input: HTMLInputElement | undefined = $state();
	let listEl: HTMLDivElement | undefined = $state();

	const chatPalette = $derived(spec?.closeShortcut === "findChat" || spec?.closeShortcut === "workStatus" || spec?.closeShortcut === "recentChats");
	const workStatus = $derived(spec?.closeShortcut === "workStatus");
	type Target = Continuation & { link: ServerLink };
	let targets = $state.raw(new Map<string, Target>());
	let busy = $state(false);
	let refresh = $state(0);
	// Fetch only while this list is open. Older servers keep their usual work list.
	$effect(() => {
		if (!workStatus) { targets = new Map(); return; }
		void refresh;
		const links = Object.values(app.links).filter(l => l.online && !l.cached);
		for (const link of links) void link.continuationRevision;
		let current = true;
		const load = () => {
			const found = new Map<string, Target>();
			void Promise.all(links.map(async link => {
				const rows = await link.api.continuations().catch(() => []);
				for (const row of rows) found.set(`${link.id}:${row.id}`, { ...row, link });
			})).then(() => { if (current) targets = found; });
		};
		const timer = setTimeout(load, 100);
		// A known reset can expire without a session event. Never start work on a clock tick.
		const clock = setTimeout(() => refresh++, 60_000);
		return () => { current = false; clearTimeout(timer); clearTimeout(clock); };
	});
	function target(item: PaletteItem) {
		if (!workStatus) return;
		const row = targets.get(item.id);
		if (!row || !row.link.online || row.link.cached || row.link !== app.links[row.link.id]) return;
		const d = row.link.data;
		if (!d.running[row.id] && !d.awaiting[row.id] && !d.compacting[row.id] && !d.queued[row.id]?.length) return row;
	}
	// Reading a failure clears its inbox badge, not the interruption itself.
	const workItems = $derived((workStatus ? spec?.items ?? [] : []).map(item =>
		target(item) ? { ...item, status: "failed" as const } : item));
	const summary = $derived(activitySummary(workItems.map(activity)));
	async function resume(rows: Target[]) {
		if (busy) return;
		busy = true;
		let started = 0;
		try {
			for (const { link, id, revision } of rows) {
				if (!link.online || link.cached || app.links[link.id] !== link) continue;
				try {
					await link.api.continueWork(id, revision);
					started++;
				} catch { /* A newer turn or another device may have claimed this one. */ }
			}
			app.toast(t("재개 요청 {count}건 · 건너뜀 {skipped}건", { count: started, skipped: rows.length - started }), started === rows.length ? "ok" : "warn");
		} finally {
			busy = false;
			refresh++;
		}
	}
	const workFilters = $derived<{ value: Filter; label: string }[]>([
		{ value: "active", label: `${t("작업이 있는 대화")} · ${summary.active}` },
		...URGENCY.map(value => ({ value, label: `${ACTIVITY_LABEL[value]} · ${summary.counts[value]}` })),
		{ value: "all", label: `${t("모든 상태")} · ${app.workChats.length}` },
	]);
	const matches = $derived.by(() => {
		const all = uniqueBy(workStatus ? workItems : spec?.items ?? [], (i) => i.id);
		if (spec?.onquery) return all;
		if (chatPalette) {
			return all.filter((i) => (!workStatus || i.status !== "closed") &&
				(filter === "all" || (filter === "open" ? i.status !== "closed" : filter === "active" ? i.status !== "idle" : i.status === filter)) &&
				chatSearchMatches(query, i.title, i.sub, i.keywords));
		}
		const q = query.trim().toLowerCase();
		return q ? all.filter((i) => `${i.title} ${i.sub ?? ""} ${i.keywords ?? ""} ${i.tag ?? ""}`.toLowerCase().includes(q)) : all;
	});
	const groups = $derived.by(() => {
		if (!workStatus) return [];
		const buckets = new Map<PaletteChatStatus, PaletteItem[]>();
		for (const item of matches) {
			const status = item.status ?? "idle";
			const rows = buckets.get(status) ?? [];
			rows.push(item);
			buckets.set(status, rows);
		}
		let offset = 0;
		return URGENCY.map((value) => {
			const rows = buckets.get(value) ?? [];
			// Preserve newest-first within each set, and keep all actionable failures together.
			if (value === "failed") rows.sort((a, b) => Number(!!target(b)) - Number(!!target(a)));
			const start = offset;
			offset += rows.length;
			return { value, rows, start };
		});
	});
	const items = $derived(workStatus ? groups.flatMap((x) => x.rows) : matches);
	const resumable = $derived(workStatus ? items.flatMap(it => target(it) ?? []) : []);
	const index = $derived(Math.max(0, items.findIndex((i) => i.id === selected)));
	function activity(it: PaletteItem): Activity { return !it.status || it.status === "closed" ? "idle" : it.status; }
	const select = (i: number) => (selected = items[i]?.id ?? null);

	/** The header buttons swap one chat list for another: Back returns to the list before, as it was left. */
	const openers = { findChat, workStatus: showWorkStatus, recentChats: showRecentChats };
	type ListPlace = { list: keyof typeof openers; query: string; filter: Filter; selected: string | null };
	let returning: ListPlace | null = null;
	backTrail<ListPlace>({
		place: () => {
			const list = spec?.closeShortcut;
			return list === "findChat" || list === "workStatus" || list === "recentChats" ? { list, query, filter, selected } : null;
		},
		key: (p) => p.list,
		restore: (p) => {
			returning = p;
			openers[p.list]();
		},
	});

	// The callback identifies an opening: background pages change its rows, not its query or focus.
	$effect(() => {
		if (!onpick) return;
		const left = returning;
		returning = null;
		query = left?.query ?? "";
		filter = left?.filter ?? untrack(() => workStatus ? "active" : "all");
		selected = left ? left.selected : untrack(() => workStatus ? null : spec?.items.find((i) => i.current)?.id ?? null);
		queueMicrotask(() => {
			if (!isPhone()) input?.focus();
			scrollToIndex();
		});
	});

	function scrollToIndex() {
		listEl?.querySelector<HTMLElement>(`[data-i="${index}"]`)?.scrollIntoView({ block: "nearest" });
	}
	const cancel = $derived(spec?.cancel);
	$effect(() => cancel);
	function close() {
		app.palette = null;
	}
	async function runAction(action: PaletteAction) {
		if ("revealCurrent" in action) {
			const current = spec?.items.find(i => i.current);
			if (!current) return;
			query = "";
			selected = current.id;
			await tick();
			if (!isPhone()) input?.focus();
			scrollToIndex();
			return;
		}
		close();
		action.run();
	}
	function choose(i: number) {
		const it = items[i];
		const s = spec;
		if (!it || !s) return;
		close();
		void s.onpick(it);
	}
	let scrimPressed = false;
	const pressScrim = (e: PointerEvent) => (scrimPressed = e.button === 0);
	const dismissScrim = () => {
		const own = scrimPressed;
		scrimPressed = false;
		if (own) close();
	};
	function onKey(e: KeyboardEvent) {
		if (e.isComposing || e.keyCode === 229) return;
		if (e.key === "ArrowDown") {
			e.preventDefault();
			select(Math.min(items.length - 1, index + 1));
			queueMicrotask(scrollToIndex);
		} else if (e.key === "ArrowUp") {
			e.preventDefault();
			select(Math.max(0, index - 1));
			queueMicrotask(scrollToIndex);
		} else if (e.key === "Enter") {
			e.preventDefault();
			if (spec?.onquery && !items.length && query.trim()) spec.onquery(query.trim(), true);
			else choose(index);
		}
	}
	const paletteIn = (node: Element) => (isPhone() ? modalIn(node) : surfaceIn(node, { y: -12 }));
	const paletteOut = (node: Element) => (isPhone() ? modalOut(node) : surfaceOut(node, { y: -12 }));
</script>

{#if spec}
	<!-- The backdrop is a pointer shortcut for closing; the keyboard closes the palette with Esc (modalLayer). -->
	<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
	<div class="scrim modal-scrim" style:z-index="var(--z-scrim-1)" onpointerdown={pressScrim} onclick={dismissScrim} in:fadeIn out:fadeOut></div>
	<!-- Esc, Tab kept inside, focus back to the opener, app shortcuts muted: the same layer every modal uses -->
	<div class="pal sheet" class:work-status={workStatus} data-part="palette" role="dialog" aria-modal="true" aria-label={spec.title} use:modalLayer={{ onclose: close, closeBinding: spec.closeShortcut && app.prefs.bindings[spec.closeShortcut] }} in:paletteIn out:paletteOut>
		<div class="head" use:sheetPull={{ onclose: close }}>
			<span class="ttl">{spec.title}</span>
			{#if chatPalette}
				{#if spec.closeShortcut !== "findChat"}<IconButton icon="search" size="sm" label={t("대화 찾기")} tip onclick={findChat} />{/if}
				{#if !workStatus}<IconButton icon="list" size="sm" label={t("작업 현황")} tip onclick={showWorkStatus} />{/if}
				{#if spec.closeShortcut !== "recentChats"}<IconButton icon="clock" size="sm" label={t("최근 사용 대화")} tip onclick={showRecentChats} />{/if}
			{/if}
			<IconButton icon="x" size="sm" label={t("닫기")} onclick={close} />
		</div>
		<div class="controls" class:work={workStatus} class:has-action={!!spec.actions?.length}>
			<div class="sw">
				<Icon name="search" />
				<!-- A combobox (WAI-ARIA): the field keeps focus and names the highlighted option, so a screen reader reads each one as the arrows move. -->
				<input
					bind:this={input}
					bind:value={query}
					maxlength={spec.onquery ? 512 : undefined}
					oninput={() => { selected = null; spec?.onquery?.("", false); }}
					onkeydown={onKey}
					placeholder={workStatus ? t("제목, @이름, 폴더 검색") : chatPalette ? t("제목, @이름, 역할, 프로젝트, 폴더, 서버, 모델 검색") : t("검색…")}
					spellcheck="false"
					autocomplete="off"
					role="combobox"
					aria-label={spec.title}
					aria-expanded="true"
					aria-autocomplete="list"
					aria-controls="{uid}-list"
					aria-activedescendant={items.length ? optionId(index) : undefined}
				/>
			</div>
			{#if spec.actions?.length}
				<div class="actions" class:multiple={spec.actions.length > 1}>
					{#each spec.actions as action, i}
						{#if action.hint}<span class="sr-only" id="{uid}-hint-{i}">{action.hint}</span>{/if}
						<Button size="sm" class="palette-action" title={action.hint} aria-describedby={action.hint ? `${uid}-hint-${i}` : undefined} onclick={() => runAction(action)}>
							<Icon name={action.icon} />{action.label}
						</Button>
					{/each}
				</div>
			{/if}
			{#if spec.closeShortcut === "findChat" || workStatus}
				<div class="filter">
					<Select centered options={workStatus ? workFilters : filters} value={filter} label={t("상태")} size="sm" onchange={(value) => { filter = value; selected = null; if (listEl) listEl.scrollTop = 0; }} />
				</div>
			{/if}
			{#if resumable.length}
				<Button size="sm" variant="primary" {busy} onclick={() => resume(resumable)}>
					{#if !busy}<Icon name="play" />{/if}
					{resumable.length === 1 ? t("이어서 진행하기") : t("모두 이어하기 · {count}", { count: resumable.length })}
				</Button>
			{/if}
		</div>
		<div class="listwrap vfade" class:work={workStatus}>
		<div class="list" id="{uid}-list" bind:this={listEl} use:verticalFade role="listbox" aria-label={spec.title}>
			{#if workStatus}
				{#each groups as group (group.value)}
					{#if group.rows.length}
						<div class="bucket" role="group" aria-labelledby="{uid}-{group.value}">
							<div class="group-title" id="{uid}-{group.value}">
								<span class="gico {ACTIVITY_TONE[group.value as Activity]}"><Icon name={ACTIVITY_ICON[group.value]} /></span>{ACTIVITY_LABEL[group.value]} <span class="cbadge tint {group.value === "idle" ? "neutral" : ACTIVITY_TONE[group.value as Activity]}">{group.rows.length}</span>
							</div>
							{#each group.rows as it, i (it.id)}{@render row(it, group.start + i)}{/each}
						</div>
					{/if}
				{/each}
			{:else}
				{#each items as it, i (it.id)}{@render row(it, i)}{/each}
			{/if}
			{#if !items.length}
				{#if spec.loading}<EmptyState loading tone="plain" />
				{:else if !query && filter === "active"}<EmptyState tone="plain">{t("진행 중인 작업이 없습니다")}</EmptyState>
				{:else}<EmptyState tone="plain">{!spec.onquery && (query || filter !== "all") ? t("일치하는 항목이 없습니다") : t(spec.empty)}</EmptyState>{/if}
			{/if}
		</div>
		</div>
		{#if spec.loading && items.length || spec.incomplete}
			<div class="feedback" role="status">
				{spec.loading ? t("목록을 불러오는 중…") : spec.onquery ? t("검색 결과가 일부만 표시됩니다") : t("일부 서버의 대화 목록을 불러오지 못했습니다")}
				{#if spec.more}<Button size="sm" variant="ghost" onclick={spec.more}>{t("계속 검색")}</Button>{/if}
			</div>
		{/if}
		<div class="foot mono"><span>↑↓ {t("이동")}</span><span>Enter {t("선택")}</span><span>Esc {t("닫기")}</span></div>
	</div>
{/if}

{#snippet row(it: PaletteItem, i: number)}
	<div
		class="it"
		class:on={i === index}
		class:choice-inset={it.current}
		aria-current={it.current || undefined}
		class:dim={it.dim}
		class:talk={!!it.chat}
		class:task={workStatus}
		id={optionId(i)}
		role="option"
		tabindex={i === index ? 0 : -1}
		aria-selected={i === index}
		data-i={i}
		style="padding-left:{8 + (it.depth ?? 0) * 16}px"
		onmousemove={() => select(i)}
	>
		<!-- Rows are chosen with the arrow keys and Enter on the list itself; the click is for the pointer. -->
		<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
		<div class="hit" onclick={() => choose(i)}>
			{#if it.depth}<span class="branch" aria-hidden="true"></span>{/if}
			{#if it.preview?.length}
				<svg class="lprev" viewBox="0 0 28 20" aria-hidden="true">
					{#each it.preview as b, bi (bi)}
						<rect
							x={1.5 + b.x * 25 + 0.75}
							y={1.5 + b.y * 17 + 0.75}
							width={Math.max(1.2, b.w * 25 - 1.5)}
							height={Math.max(1.2, b.h * 17 - 1.5)}
							rx="1.2"
						/>
					{/each}
				</svg>
			{/if}
			{#if it.chat}<AgentBadge id={it.chat.id} server={it.chat.server} state={activity(it)} size={16} />{/if}
			<span class="main">
				{#if workStatus || it.chat?.handle}
					<span class="name">
						{#if it.chat?.handle}<Handle text={it.chat.handle} state={activity(it)} />{/if}
						<span class="t">{it.title}</span>
						{#if it.chat?.modelName}<span class="model-name" data-tip={it.chat.modelName}>{it.chat.modelName}</span>{/if}
					</span>
				{:else}<span class="t">{it.title}</span>{/if}
				{#if it.sub || it.when}<span class="s" data-tip={it.sub}>{#if it.sub}<span class="mono">{it.sub}</span>{/if}{#if it.when}<time datetime={new Date(it.when).toISOString()} data-tip={fullTime(it.when)}>{livePast(it.when, { time: false })}</time>{/if}</span>{/if}
			</span>
			<!-- under a status heading the state is said already; a tag there is only for what the heading leaves out -->
			{#if target(it)}<Badge tone="warn" size="sm">{target(it)?.reason === "limit" ? t("사용 한도") : t("일시적 오류")}</Badge>
			{:else if it.tag && !(workStatus && it.status !== "idle")}<Badge tone={it.chat ? ACTIVITY_TONE[activity(it)] : "neutral"} variant="outline" size="sm">{it.tag}</Badge>{/if}
		</div>

	</div>
{/snippet}

<style>
	.pal {
		position: fixed;
		z-index: var(--z-modal-1);
		/* Centre every palette on whole pixels, including odd-sized windows and results. */
		top: 50%;
		left: 50%;
		translate: -50% -50%;
		left: round(down, 50%, 1px);
		top: round(down, 50%, 1px);
		translate: round(-50%, 1px) round(-50%, 1px);
		width: min(var(--modal-w-l), calc(var(--vw) - var(--modal-gutter)));
		max-height: min(560px, calc(var(--dvh) * 0.76));
		max-height: round(down, min(560px, calc(var(--dvh) * 0.76)), 1px); /* whole pixels: 76% of 900 is 684 but of 844 641.44, and the list took the fraction */
		display: flex;
		flex-direction: column;
		background: var(--bg-elev);
		border: 1px solid var(--border-strong);
		border-radius: var(--radius-panel);
		overflow: hidden;
	}
	@media (min-width: 641px) {
		.pal.work-status { max-width: 600px; }
	}
	.head {
		flex: none;
		display: flex;
		align-items: center;
		padding: 12px 8px 4px 16px; /* the 32px close button's 16px glyph is 8px from its edge: 8 + 8 = 16, the search box's right edge */
	}
	.ttl {
		flex: 1; /* the icon buttons stay together at the right, beside the close button */
		min-width: 0;
		font-size: var(--fs-sm);
		line-height: 20px; /* whole pixels: 1.55 made the head 20.14 and the list under it sat on a fraction */
		font-weight: 600;
	}
	.sw :global(svg) {
		width: 16px;
		height: 16px;
		stroke-width: 2;
	}
	.controls {
		display: flex;
		flex: none;
		align-items: center;
		gap: 8px;
		margin: 8px 16px;
	}
	.controls.has-action { flex-wrap: wrap; }
	.has-action .sw { flex-basis: 144px; }
	.actions { display: flex; flex-wrap: wrap; gap: 8px; max-width: 100%; }
	@media (max-width: 640px) {
		.actions.multiple { width: 100%; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
	}
	.controls :global(.palette-action) {
		max-width: 100%;
		min-height: var(--control-h-sm);
		height: auto;
		white-space: normal;
		overflow-wrap: anywhere;
		flex: none;
		background: var(--accent-soft);
		border-color: var(--border);
		color: var(--text);
	}
	@media (hover: hover) {
		.controls :global(.palette-action:hover) {
			background: var(--accent-soft);
			border-color: var(--border-strong);
		}
	}
	.filter { flex: 0 0 180px; }
	@media (max-width: 560px) {
		.controls:not(.has-action) { flex-direction: column; align-items: stretch; }
		.filter { flex: none; }
	}
	.sw {
		display: flex;
		align-items: center;
		gap: 8px;
		min-width: 0;
		padding: 0 12px;
		height: var(--control-h-sm);
		flex: 1 1 auto;
		min-height: var(--control-h-sm);
		border: 1px solid var(--border);
		border-radius: var(--radius-control);
		color: var(--text-faint);
	}
	/* the field fills its 34px row: at its natural 24px a tap on the row's edge missed it */
	.sw input {
		flex: 1;
		align-self: stretch;
		min-width: 0;
		border: 0;
		outline: 0;
		background: transparent;
		font-size: var(--fs-md);
		line-height: 20px; /* whole pixels: 1.55 grew the 34px box to a fractional 25.69 + border */
		color: var(--text);
	}
	@media (max-width: 640px) {
		.pal.sheet .listwrap { flex-grow: 1; }
		.pal.sheet {
			top: auto;
			left: 50%;
			translate: -50% 0;
			bottom: 0;
			width: var(--vw);
			min-height: var(--sheet-min);
			max-height: var(--sheet-max);
			border-bottom: 0;
			border-radius: var(--radius-panel) var(--radius-panel) 0 0;
			padding-bottom: var(--sab);
		}
		.head {
			padding: 16px 8px 4px 16px; /* room above the title for the 4px grabber bar (.sheet-handle::before) */
		}
		/* prevent iOS Safari auto-zoom on focus (design-system.md); the box keeps its height (16px text grew it to 28.8 and put the list on a fraction) */
		.sw input {
			font-size: var(--fs-lg);
			line-height: 20px;
		}
	}
	.work :global(.btn) { flex: none; }
	.work :global(.btn svg) { width: 14px; height: 14px; }
	.work .sw:focus-within { border-color: var(--text-dim); }
	@media (max-width: 640px) {
		.controls.work { display: grid; grid-template-columns: minmax(0, 1fr) auto; }
		.work .sw, .work .filter:last-child { grid-column: 1 / -1; }
		.work .filter { min-width: 0; }
	}
	.bucket + .bucket {
		margin-top: 8px;
		padding-top: 8px;
		border-top: 1px solid var(--border);
	}
	/* the glyph and name stand on the rows' logo and title columns */
	.group-title {
		display: flex;
		align-items: center;
		gap: 8px;
		min-height: 36px;
		line-height: 20px;
		padding: 4px 8px;
		font-size: var(--fs-sm);
		font-weight: 600;
		color: var(--text);
	}
	.gico {
		display: flex;
		flex: none;
		color: var(--text-faint);
	}
	.gico :global(svg) {
		width: 16px;
		height: 16px;
	}
	.gico.working { color: var(--working); }
	.gico.ok { color: var(--ok); }
	.gico.warn { color: var(--warn); }
	.gico.danger { color: var(--danger); }
	.feedback {
		flex: none;
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 8px;
		margin: 0 16px 8px;
		font-size: var(--fs-xs);
		line-height: 16px;
		color: var(--text-faint);
	}
	.listwrap.work + .feedback { margin-top: 8px; }
	/* Give the ghost button its own gutter, so the label aligns with the field. */
	.feedback:has(:global(button)) {
		margin-inline-end: 4px;
	}
	@media (pointer: coarse) {
		.feedback :global(.btn.sm) {
			min-height: 44px;
		}
	}
	.listwrap {
		flex: 0 1 auto;
		--fade-bg: var(--bg-elev);
	}
	.list {
		flex: 1 1 auto;
		overflow-x: hidden;
		overflow-y: auto;
		padding: 8px; /* the same 8px above the first row as below the last: the highlighted first row no longer touches the rule */
		scroll-padding-block: 8px;
		border-top: 1px solid var(--border);
		min-height: 60px;
	}
	.it {
		display: flex;
		align-items: center;
		width: 100%;
		min-height: 44px;
		padding: 4px 8px 4px 8px; /* list 8 + row 8 = 16: row text starts on the title / search edge */
		text-align: left;
		color: var(--text);
		border-radius: var(--radius-sm);
	}
	.listwrap.work { container-type: inline-size; }
	/* Keep the scrollbar in the outer 8px, leaving the row's own 8px for the timestamp. */
	.work .list:has(> .bucket) { padding-inline-end: 0; }
	.work .bucket { width: min(100%, 100cqi - 16px); }
	@supports selector(::-webkit-scrollbar) {
		.work .list { scrollbar-width: auto; scrollbar-color: auto; }
		.work .list::-webkit-scrollbar { width: 8px; }
		.work .list::-webkit-scrollbar-thumb {
			background: var(--border-strong) padding-box;
			border: 1px solid transparent;
			border-radius: var(--radius-sm);
		}
	}
	.it:focus-visible {
		outline-offset: -2px;
	}
	.it.on {
		background: var(--bg-press);
	}
	.it.dim .t {
		color: var(--text-dim);
	}
	.hit {
		display: flex;
		align-items: center;
		gap: 8px;
		flex: 1;
		min-width: 0;
		cursor: pointer;
		padding: 4px 0;
	}
	.branch {
		flex: none;
		width: 9px;
		height: 9px;
		margin: -4px 4px 0 0; /* the tree elbow reaches up into the row above, so the branch lines join */
		border-left: 1px solid var(--text-faint);
		border-bottom: 1px solid var(--text-faint);
	}
	.main {
		flex: 1;
		min-width: 0;
		/* folder and time sit beside the title; a long title pushes them under it */
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		column-gap: 8px;
	}
	/* the handle and the title are one line: the title gives way first */
	.name {
		display: flex;
		align-items: center;
		gap: 6px; /* the sidebar row's gap between the handle and the title */
		min-width: 0;
		--handle-max: 40%;
	}
	.name > .t {
		min-width: 0;
	}
	.main > .name,
	.main > .t,
	.main > .s {
		max-width: 100%;
	}
	/* Work rows: 20px title + 16px metadata + 16px padding. */
	.t {
		font-size: var(--fs-md);
		line-height: 20px;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.s {
		display: flex;
		align-items: baseline;
		min-width: 0;
		font-size: var(--fs-2xs);
		line-height: 16px;
		color: var(--text-faint);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.s .mono { overflow: hidden; text-overflow: ellipsis; }
	.s time { flex: none; }
	.s .mono + time::before { content: " · "; white-space: pre; }
	/* phone: a chat's place, model and time wrap under its title instead of being cut; the marks stay on the title's line */
	@media (max-width: 640px) {
		.talk .hit { align-items: flex-start; }
		.talk .hit > :global(.agent) { margin-top: 2px; /* off-scale: 16px logo centred on the 20px title line */ }
		.talk .hit > :global(.badge) { margin-top: 1px; /* off-scale: 18px badge centred on the 20px title line */ }
		.talk .s {
			display: block;
			width: 100%;
			white-space: normal;
			text-wrap: balance;
			overflow-wrap: anywhere;
		}
		.talk .s time { white-space: nowrap; }
	}
	/* A shared second line spans under the badge so it never steals space from the path. */
	.task .hit {
		display: grid;
		grid-template-columns: 16px minmax(0, 1fr) auto;
		row-gap: 0;
		align-items: center;
	}
	.task .main { display: contents; }
	.task .name { grid-area: 1 / 2 / 2 / -1; --handle-max: 32%; }
	.task .hit:has(> :global(.badge)) .name { grid-column-end: 3; }
	.model-name {
		flex: none;
		max-width: 36%;
		margin-inline-start: auto;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		color: var(--text-dim);
		font-size: var(--fs-xs);
		line-height: 16px;
	}
	.task .hit > :global(.agent), .task .hit > :global(.badge) { margin-top: 0; }
	.task .hit > :global(.agent) { grid-area: 1 / 1 / 3 / 2; }
	.task .hit > :global(.badge) { grid-area: 1 / 3; justify-self: end; }
	.task .s {
		grid-area: 2 / 2 / 3 / -1;
		display: flex;
		justify-content: space-between;
		gap: 8px;
		white-space: nowrap;
		text-wrap: nowrap;
	}
	.task .s .mono + time::before { content: none; }
	.lprev {
		display: block;
		flex: none;
		width: 28px;
		height: 20px;
	}
	.lprev rect {
		fill: var(--bg-hover);
		stroke: var(--text-faint);
		stroke-width: 1.1;
	}
	.it.on .lprev rect {
		stroke: var(--text-dim);
	}
	.foot {
		flex: none;
		display: flex;
		gap: 12px;
		padding: 8px 16px;
		border-top: 1px solid var(--border);
		font-size: var(--fs-2xs);
		line-height: 16px;
		color: var(--text-faint);
	}
	@media (pointer: coarse) {
		.foot {
			display: none;
		}
	}
</style>
