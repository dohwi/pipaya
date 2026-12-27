<script lang="ts">
	import { worktreeOpener } from "../../lib/workdir-picker";
	import { findChat, showWorkStatus } from "../../lib/commands";
	import { tick } from "svelte";
	import { t } from "../../lib/i18n";
	import { liveNext } from "../../lib/minute-clock.svelte";
	import { schedule, unschedule } from "../../lib/frame";
	import { slidingIndicator } from "../../lib/sliding-indicator";
	import { rovingKeys } from "../../lib/roving";
	import { formatCombo, shortcutTitle } from "../../lib/keys";
	import IconButton from "../ui/IconButton.svelte";
	import PipayaMark from "../ui/PipayaMark.svelte";
	import Pin from "../ui/Pin.svelte";
	import { updater } from "../../lib/updater.svelte";
	import { serverUpdater } from "../../lib/server-update.svelte";
	import { extensionUpdates } from "../../lib/extension-updates.svelte";
	import { app } from "../../lib/store.svelte";
	import { tilde } from "../../lib/format";
	import type { DirBlock } from "../../lib/nav";
	import { copyText } from "../../lib/clipboard";
	import { dissolveProject, isManualRoot, manualRoot, projectKey, type RepoMap, type SidebarBlock } from "../../lib/projects";
	import { leaveToStandalone } from "../../lib/dir-drop";
	import { pickProjectWorkdir, setManualProjectWorkdir } from "../../lib/project-workdir-picker";
	import { dirActive, dirLabel, dirsCount, dirsState, dirsTotal, gitDisplayRoot, memberActive, memberLabel, projectCur, projectExpandedInRail, projectHomeDir, projectLabel, projectShown, railServerVisible, type RailView } from "../../lib/rail-model";
	import type { Server } from "../../lib/store.svelte";
	import { ACTIVITY_LABEL, activityOf, type Activity } from "../../lib/activity";
	import { asWorkdir, connectionState, dirKey, newMenuEntries, orderServers, projectMenuEntries, type MenuEntry } from "../../lib/sidebar-model";
	import { platformName } from "../../lib/terminal";
	import { openContextMenu, closeContextMenu } from "../../lib/context-menu";
	import { pressMenu, type Point } from "../../lib/press-menu";
	import Icon from "../ui/Icon.svelte";
	import ProjectMark from "./sidebar/ProjectMark.svelte";
	import { folderIcon } from "@shared/sidebar-icons";
	import { markOf } from "../../lib/project-icons.svelte";
	const hint = $derived(app.prefs.bindings.toggleSidebar ? ` (${formatCombo(app.prefs.bindings.toggleSidebar)})` : "");
	/** Desktop expand button: hand keyboard focus to the expanded sidebar's fold button so it doesn't fall to body. */
	function expandSidebar(e: MouseEvent) {
		app.sidebar.toggleCollapsed();
		if (e.detail === 0) void tick().then(() => document.querySelector<HTMLElement>("[data-part=sidebar] .foldbtn")?.focus({ preventScroll: true }));
	}
	// the bottom of the rail: the same places as the sidebar's bottom (graph view, scheduled tasks, settings), as icons
	const workTip = $derived([app.prefs.bindings.workStatus ? `${t("작업 현황")} (${formatCombo(app.prefs.bindings.workStatus)})` : t("작업 현황"), app.workSummary.label].filter(Boolean).join(" · "));
	const graphTip = $derived(app.prefs.bindings.openGraph ? `${t("그래프 뷰")} (${formatCombo(app.prefs.bindings.openGraph)})` : t("그래프 뷰"));
	const scheduled = $derived(app.schedules.all(app.serverId));
	const schedulesShown = $derived(!!app.serverId && app.schedules.supported(app.serverId));
	const schedulesLabel = $derived([t("예약 작업"), scheduled.count || ""].filter(Boolean).join(" "));
	const schedulesTip = $derived(scheduled.next === null ? schedulesLabel : `${schedulesLabel} · ${t("다음 실행: {when}", { when: liveNext(scheduled.next) })}`);
	const problems = $derived(app.problemCount);
	const alertTone = $derived(problems ? "danger" : app.compat === "ok" ? "ok" : "warn");
	const settingsAlert = $derived(problems ? t("설정 문제 {n}", { n: problems }) : app.compat !== "ok" ? t("업데이트 필요") : updater.visible ? t("업데이트 있음") : serverUpdater.available ? t("서버 업데이트 있음") : extensionUpdates.any ? t("업데이트 있음") : "");
	const settingsTip = $derived(settingsAlert ? `${t("설정")} · ${settingsAlert}` : t("설정"));

	type Block = SidebarBlock;
	interface Section {
		server: Server;
		current: boolean;
		blocks: Block[];
		scheduled: DirBlock | null;
		/** activity of this server's sessions, by id */
		state: Record<string, Activity>;
	}
	/**
	 * Every server's blocks (standalone folders and projects), each read live from its own server, in the sidebar's server
	 * order. Servers with none are left out (pinned folders without tabs are blocks too), and so are the unreachable ones:
	 * their list is only the copy last seen, and the sidebar folds and locks them, so the rail does not offer their folders either.
	 */
	const sections = $derived.by<Section[]>(() =>
		orderServers(
			app.servers.map((server) => {
				const link = app.links[server.id];
				return { server, local: server.local, state: link ? connectionState(link.net) : ("checking" as const) };
			}),
		).flatMap(({ server, state: conn }) => {
			const blocks = app.blocksByServer[server.id] ?? [];
			const scheduled = app.scheduledDirByServer[server.id] ?? null;
			if (!railServerVisible(conn, blocks.length + (scheduled ? 1 : 0))) return [];
			const ov = app.links[server.id]?.data;
			const state: Record<string, Activity> = {};
			if (ov) for (const x of ov.sessions ?? []) state[x.id] = activityOf(ov, x.id, server.id);
			return [{ server, current: server.id === app.serverId, blocks, scheduled, state }];
		}),
	);
	const multi = $derived(sections.length > 1);
	const home = (sec: Section) => app.links[sec.server.id]?.workspace?.home;
	const repos = (sec: Section): RepoMap => app.links[sec.server.id]?.repos ?? {};
	const view = $derived<RailView>({
		graphOpen: app.graphOpen,
		current: true,
		activeDirPath: app.activeTab?.dir.path ?? app.workdirAbs,
		stripCount: app.stripDirs.length,
		tabProject: app.tabProject,
	});
	let agentsEl = $state<HTMLUListElement | undefined>(undefined);
	$effect(() => {
		// Track active selection so keyboard stepping keeps the focused tile (and its expanded project) visible in the rail.
		void view.activeDirPath;
		void view.tabProject;
		void view.graphOpen;
		void app.serverId;
		if (!app.sidebar.collapsed || !agentsEl) return;
		const host = agentsEl;
		schedule(host, () => {
			const row = host.querySelector<HTMLElement>(".agent.active");
			return row ? () => row.scrollIntoView({ block: "nearest" }) : undefined;
		});
		return () => unschedule(host);
	});
	/** Open a dir tile: pointer clicks blur the tile so the opened pane takes focus; keyboard activation keeps focus in the rail. */
	function activateDir(e: MouseEvent, serverId: string, path: string, hasTabs: boolean) {
		if (!hasTabs) return;
		if (e.detail > 0 && e.currentTarget instanceof HTMLElement) e.currentTarget.blur();
		app.openDir(serverId, path);
	}
	/** Opening a folded project replaces its tile with an expanded group: blur on pointer click, keep keyboard focus on the active tile when walking the rail. */
	function activateProject(e: MouseEvent, serverId: string, root: string, total: number) {
		if (!total) return;
		const keyboard = e.detail === 0;
		if (!keyboard && e.currentTarget instanceof HTMLElement) e.currentTarget.blur();
		app.openProject(serverId, root);
		if (keyboard) {
			void tick().then(() => {
				if (agentsEl && !agentsEl.contains(document.activeElement)) {
					agentsEl.querySelector<HTMLElement>(".agent.active")?.focus({ preventScroll: true });
				}
			});
		}
	}
	const viewOf = (sec: Section): RailView => ({ ...view, current: sec.current });
	const tone = (st: Activity) => (st === "working" ? "info" : st === "asking" ? "warn" : st === "done" ? "ok" : "danger");
	const copy = (text: string) => void copyText(text).then((ok) => app.toast(ok ? t("경로를 복사했습니다") : t("복사하지 못했습니다"), ok ? "ok" : "error"));
	const os = (sec: Section) => platformName(app.links[sec.server.id]?.terminalSupport?.platform);
	const manualEntry = (sec: Section, root: string) => app.sidebar.overrides(sec.server.id).projects?.find((p) => manualRoot(p.id) === root);
	const faceOf = (sec: Section, path: string, root?: string) => markOf(path, root, home(sec),
		(p) => app.sidebar.projectName(sec.server.id, p) ?? app.sidebar.dirName(sec.server.id, p));
	const projectOf = (sec: Section, path: string) => {
		const b = sec.blocks.find((x) => x.kind === "project" && x.dirs.some((d) => d.path === path));
		return b?.kind === "project" ? b : null;
	};
	function dirTitle(sec: Section, path: string, name: string, st: Activity) {
		return `${name} · ${tilde(path, home(sec))}${multi ? ` · ${app.serverLabel(sec.server)}` : ""}${st !== "idle" ? ` · ${ACTIVITY_LABEL[st]}` : ""}`;
	}
	/** Right click / long press on a folder tile: start a conversation or a terminal there (the tile has no "+"), pin it, take it out of its project, copy its path. */
	function dirMenu(pt: Point, sec: Section, d: DirBlock) {
		const root = app.links[sec.server.id]?.workspace?.root;
		const workdir = asWorkdir(d.path, root);
		const sid = sec.server.id;
		const pinned = app.sidebar.isPinned(sid, d.path);
		const proj = projectOf(sec, d.path);
		const manualProj = proj && isManualRoot(proj.root) ? proj : null;
		const manualId = manualProj ? manualProj.root.slice("manual:".length) : null;
		const entry = manualProj ? manualEntry(sec, manualProj.root) : undefined;
		const manualHome =
			manualProj && entry
				? projectHomeDir({
						root: manualProj.root,
						dirs: manualProj.dirs,
						repos: repos(sec),
						manualDirs: entry.dirs,
						manualWorkdir: entry.workdir,
						serverRoot: root,
					})
				: null;
		const openWorktree = worktreeOpener(sid, [d]);
		const items: MenuEntry[] = [
			...newMenuEntries(os(sec), {
				prepareChat: () => app.prepareChat(sid, workdir),
				chat: () => app.openIn(sid, { workdir }),
				terminal: () => app.openIn(sid, { workdir, terminal: true }),
			}),
			{ icon: "pin", label: pinned ? t("고정 해제") : t("폴더 고정"), title: t("고정하면 안에 대화가 없어도 사이드바에 남습니다"), tilt: pinned ? 0 : 35, run: () => app.sidebar.togglePinned(sid, d.path) },
			...(manualId && manualHome !== d.path
				? [
						{
							icon: "folder",
							label: t("기본 작업 폴더로 지정"),
							extra: true,
							title: t("이 프로젝트에서 새 대화 또는 터미널을 열 때 이 폴더를 씁니다"),
							run: () => setManualProjectWorkdir(sid, manualId, d.path),
						} satisfies MenuEntry,
					]
				: []),
			...(proj
				? [
						{
							icon: "unlink",
							label: t("프로젝트에서 빼기"),
							extra: true,
							title: t("이 폴더를 프로젝트 밖에 따로 둡니다"),
							run: () => {
								const live = app.blocksByServer[sid] ?? [];
								const liveProj = live.find((b): b is Extract<SidebarBlock, { kind: "project" }> => b.kind === "project" && b.dirs.some((x) => x.path === d.path));
								if (liveProj) app.sidebar.setOverrides(sid, leaveToStandalone(app.sidebar.overrides(sid), d.path, liveProj, live, app.links[sid]?.repos ?? {}));
							},
						} satisfies MenuEntry,
					]
				: []),
			...(openWorktree ? [{ icon: "fork", label: t("워크트리 열기"), title: "", extra: true, run: openWorktree } satisfies MenuEntry] : []),
			{ icon: "copy", label: t("경로 복사"), title: "", run: () => copy(d.path) },
		];
		openContextMenu(pt, `rail:${dirKey(sid, d.path)}`, items);
		return closeContextMenu;
	}
	/** Right click / long press on a project tile: new chat / terminal in its home folder first (the tile has no "+"), then copy path, undo (the rail auto-expands only the focused project, so no fold toggle). */
	function projectMenu(pt: Point, sec: Section, b: Extract<Block, { kind: "project" }>) {
		const sid = sec.server.id;
		const manual = isManualRoot(b.root);
		const key = projectKey(sid, b.root);
		const entry = manual ? manualEntry(sec, b.root) : undefined;
		const dir = projectHomeDir({
			root: b.root,
			parent: b.parent,
			dirs: b.dirs,
			repos: repos(sec),
			manualDirs: entry?.dirs ?? [],
			manualWorkdir: entry?.workdir,
			serverRoot: app.links[sid]?.workspace?.root,
		});
		const workdir = asWorkdir(dir, app.links[sid]?.workspace?.root);
		const copyTarget = manual ? (dir && dir !== "." ? dir : null) : b.root;
		const items = projectMenuEntries({
			// the tile has no "+" of its own, so the menu carries the new chat and terminal itself
			create: {
				prepareChat: () => app.prepareChat(sid, workdir),
				chat: () => app.openIn(sid, { workdir }),
				terminal: () => app.openIn(sid, { workdir, terminal: true }),
			},
			openWorktree: manual ? undefined : worktreeOpener(sid, b.dirs),
			setWorkdir: manual ? () => pickProjectWorkdir(sid, b.root.slice("manual:".length), b.dirs) : undefined,
			workdirHint: manual && dir && dir !== "." ? tilde(dir, home(sec)) : undefined,
			dissolve: manual ? () => app.sidebar.setOverrides(sid, dissolveProject(app.sidebar.overrides(sid), b.root.slice("manual:".length))) : undefined,
			copyPath: copyTarget ? () => copy(copyTarget) : undefined,
		}, os(sec));
		openContextMenu(pt, `rail:${key}`, items);
		return closeContextMenu;
	}
</script>

{#snippet pinned(sec: Section, d: DirBlock)}
	{#if app.sidebar.isPinned(sec.server.id, d.path)}<span class="pin-mark" aria-hidden="true"><Icon name="pin" /></span>{/if}
{/snippet}

{#snippet dirBtn(sec: Section, d: DirBlock, member: boolean, m: { git: boolean; shown: boolean })}
	{@const lbl = member ? memberLabel(d.path, home(sec), { git: m.git, repos: repos(sec), customName: app.sidebar.dirName(sec.server.id, d.path) }) : dirLabel(d.path, home(sec), app.sidebar.dirName(sec.server.id, d.path))}
	{@const st = dirsState([d], sec.state)}
	{@const n = dirsCount([d], sec.state, st)}
	{@const repo = repos(sec)[d.path]}
	{@const custom = folderIcon(app.links[sec.server.id]?.sidebarIcons ?? {}, d.path, repo)}
	{@const empty = !d.tabs.length}
	{@const cur = member ? memberActive(viewOf(sec), d.path, m.shown) : dirActive(viewOf(sec), d.path)}
	<button
		class="agent dir"
		class:member
		class:active={cur}
		onclick={(e) => activateDir(e, sec.server.id, d.path, d.tabs.length > 0)}
		use:pressMenu={(pt) => dirMenu(pt, sec, d)}
		data-tip={dirTitle(sec, d.path, lbl.name, st)}
		aria-label="{lbl.name}{st !== 'idle' ? `, ${ACTIVITY_LABEL[st]}` : ''}"
		aria-current={cur ? "true" : undefined}
		aria-disabled={empty ? "true" : undefined}
	>
		{#if member && (m.git || !custom)}
			<span class="ini" class:pair={[...lbl.initial].length > 1}>{lbl.initial}</span>
		{:else}
			{@const face = faceOf(sec, d.path, repo?.root)}
			<ProjectMark {...face} {custom} server={sec.server.id} dirs={[d]} fallback="folder" size={member ? 20 : 24} />
		{/if}
		{@render pinned(sec, d)}
		{#if n > 0}<Pin count={n} tone={tone(st)} pulse={st === "working"} />{/if}
	</button>
{/snippet}

{#snippet projectTiles(sec: Section, b: Extract<Block, { kind: "project" }>)}
	{@const sv = viewOf(sec)}
	{@const cur = projectCur(sv, b.dirs)}
	{@const folded = !projectExpandedInRail(sv, b.dirs)}
	{@const manual = isManualRoot(b.root) || !!b.manual}
	{@const lbl = projectLabel({ root: b.root, parent: b.parent, dirs: b.dirs, repos: repos(sec), home: home(sec), customName: app.sidebar.projectName(sec.server.id, b.root), manualName: manualEntry(sec, b.root)?.name })}
	{@const face = manual ? { id: b.root, name: lbl.name, seed: lbl.name } : faceOf(sec, b.root, b.root)}
	{#snippet projectIcon(size: number)}
		<ProjectMark {...face} custom={app.links[sec.server.id]?.sidebarIcons?.[b.root]} server={sec.server.id} dirs={manual || b.parent ? [] : b.dirs} fallback="repo" {size} />
	{/snippet}
	{@const total = dirsTotal(b.dirs)}
	{@const st = dirsState(b.dirs, sec.state)}
	{@const pcount = dirsCount(b.dirs, sec.state, st)}
	{@const shown = projectShown(sv, sec.server.id, b.root, b.dirs)}
	{@const shownPath = manual ? "" : tilde(gitDisplayRoot(b.root, b.dirs, repos(sec)), home(sec))}
	{@const ptitle = `${lbl.name}${shownPath && shownPath !== lbl.name ? ` · ${shownPath}` : ""}${total ? ` · ${t("탭 모두 보기")}` : ""}${multi ? ` · ${app.serverLabel(sec.server)}` : ""}${st !== "idle" ? ` · ${ACTIVITY_LABEL[st]}` : ""}`}
	{#if folded}
		<button
			class="agent proj folded"
			class:active={cur}
			onclick={(e) => activateProject(e, sec.server.id, b.root, total)}
			use:pressMenu={(pt) => projectMenu(pt, sec, b)}
			data-tip={ptitle}
			aria-label="{lbl.name}, {t('프로젝트 · 폴더 {n}개', { n: b.dirs.length })}{st !== 'idle' ? `, ${ACTIVITY_LABEL[st]}` : ''}"
			aria-current={cur ? "true" : undefined}
			aria-disabled={total ? undefined : "true"}
		>
			{@render projectIcon(24)}
			{#if pcount > 0}<Pin count={pcount} tone={tone(st)} pulse={st === "working"} />{/if}
		</button>
	{:else}
		<div class="proj-group" class:shown role="group" aria-label={lbl.name}>
			<button
				class="agent proj-head"
				class:active={shown}
				onclick={(e) => activateProject(e, sec.server.id, b.root, total)}
				use:pressMenu={(pt) => projectMenu(pt, sec, b)}
				data-tip={ptitle}
				aria-label="{lbl.name}, {t('프로젝트 · 폴더 {n}개', { n: b.dirs.length })}{st !== 'idle' ? `, ${ACTIVITY_LABEL[st]}` : ''}"
				aria-current={shown ? "true" : undefined}
				aria-disabled={total ? undefined : "true"}
			>
				{@render projectIcon(20)}
			</button>
			{#each b.dirs as d (d.path)}
				{@render dirBtn(sec, d, true, { git: !manual && !b.parent, shown })}
			{/each}
		</div>
	{/if}
{/snippet}

<!-- The folded sidebar: a narrow rail with one button per working folder; its tabs are in the tab bar. -->
<aside class="rail" data-part="rail" aria-label={t("작업 폴더")}>
	<div class="top" data-logo-frame><PipayaMark tone="color" size={26} /></div>
	<div class="tools">
		<IconButton icon="sidebar" size="sm" label={t("사이드바 펼치기")} title={t("사이드바 펼치기") + hint} onclick={expandSidebar} />
	</div>

	<ul
		class="agents"
		bind:this={agentsEl}
		use:rovingKeys={{ item: 'button.agent:not([aria-disabled="true"])', axis: "y" }}
		use:slidingIndicator={{ selector: ".agent.active", radius: "var(--radius-sm)", variant: "ring" }}
	>
		{#each sections as sec, si (sec.server.id)}
			{#if si > 0}<li class="sep srv" role="separator" aria-label={app.serverLabel(sec.server)} data-tip={app.serverLabel(sec.server)}></li>{/if}
			{#each sec.blocks as b (b.kind === "dir" ? `d${b.dir.path}` : `p${b.root}`)}
				<li>
					{#if b.kind === "dir"}
						{@render dirBtn(sec, b.dir, false, { git: false, shown: false })}
					{:else}
						{@render projectTiles(sec, b)}
					{/if}
				</li>
			{/each}
			{#if sec.scheduled}
				{@const d = sec.scheduled}
				{@const st = dirsState([d], sec.state)}
				{@const cnt = dirsCount([d], sec.state, st)}
				{@const cur = dirActive(viewOf(sec), d.path)}
				<li>
					<button
						class="agent dir sched"
						class:active={cur}
						onclick={(e) => activateDir(e, sec.server.id, d.path, d.tabs.length > 0)}
						data-tip={`${t("예약 전용 대화")} (${d.tabs.length})${multi ? ` · ${app.serverLabel(sec.server)}` : ""}${st !== "idle" ? ` · ${ACTIVITY_LABEL[st]}` : ""}`}
						aria-label="{t('예약 전용 대화')}{st !== 'idle' ? `, ${ACTIVITY_LABEL[st]}` : ''}"
						aria-current={cur ? "true" : undefined}
					>
						<span class="sico"><Icon name="clock" /></span>
						{#if cnt > 0}<Pin count={cnt} tone={tone(st)} pulse={st === "working"} />{/if}
					</button>
				</li>
			{/if}
		{/each}
	</ul>

	<div class="bottom">
		<button class="nav tap counted" onclick={showWorkStatus} aria-label={[t("작업 현황"), app.workSummary.label].filter(Boolean).join(" · ")} data-tip={workTip}>
			<Icon name="inbox" />
			{#if app.workSummary.active}<Pin count={app.workSummary.count} tone={tone(app.workSummary.state)} />{/if}
		</button>
		<button class="nav tap" onclick={findChat} aria-label={t("대화 찾기")} data-tip={shortcutTitle(t("대화 찾기"), app.prefs.bindings.findChat)}><Icon name="search" /></button>
		<!-- the graph view is a place of its own: while it is open, its button is the selected one (no folder is) -->
		<button class="nav tap" class:on={app.graphOpen} onclick={() => app.toggleGraph()} aria-label={t("그래프 뷰")} aria-pressed={app.graphOpen} aria-current={app.graphOpen ? "page" : undefined} data-tip={graphTip}><Icon name="fork" /></button>
		{#if schedulesShown}
			<button class="nav tap counted" onclick={() => (app.schedulesDialog = true)} aria-label={schedulesLabel} data-tip={schedulesTip}>
				<Icon name="clock" />
				{#if scheduled.count}<Pin count={scheduled.count} />{/if}
			</button>
		{/if}
		<button class="nav tap" onclick={() => app.openSettings()} aria-label={settingsTip} data-tip={settingsTip}>
			<span class="gear"><Icon name="settings" />{#if settingsAlert}<Pin tone={alertTone} size="sm" />{/if}</span>
		</button>
	</div>
</aside>

<style>
	.rail {
		display: flex;
		flex-direction: column;
		align-items: center;
		width: 100%;
		height: 100%;
		background: var(--bg-side);
		border-right: 1px solid var(--border);
		padding-top: var(--sat);
		padding-left: var(--sal);
	}
	.top {
		display: grid;
		place-items: center;
		flex: none;
		width: 100%;
		/* same box as the header (44px + hairline) so the two lines meet */
		box-sizing: content-box;
		height: 44px;
		border-bottom: 1px solid var(--border);
		color: var(--text);
	}
	/* the same band as the tab strip beside it (38px with its hairline), so the two lines meet; a 32px button fits it */
	.tools {
		display: grid;
		place-items: center;
		flex: none;
		width: 100%;
		box-sizing: content-box;
		height: 37px; /* + the 1px hairline = the strip's 38px */
		border-bottom: 1px solid var(--border);
	}
	.tools :global(.iconbtn:focus-visible) {
		outline-offset: -2px;
	}
	@media (min-width: 601px) {
		:global(.app.has-tabbar) .top,
		:global(.app.has-tabbar) .tools {
			border-bottom-color: var(--tabbar-line); /* the strip's own hairline colour, so the line runs on unbroken */
		}
	}
	.agents {
		position: relative;
		margin: 0;
		list-style: none;
		flex: 1;
		min-height: 0;
		width: 100%;
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 4px;
		padding: 8px 0;
		overflow-y: auto;
		overflow-x: hidden;
		scrollbar-width: none;
	}
	.agents::-webkit-scrollbar {
		display: none;
	}
	/* between two servers: a long, strong line */
	.sep {
		flex: none;
		width: 36px;
		height: 2px;
		margin: 8px 0;
		border-radius: 1px;
		background: var(--text-faint);
	}
	.agent {
		position: relative;
		display: grid;
		place-items: center;
		flex: none;
		width: 44px;
		height: 44px;
		border-radius: var(--radius-sm);
		/* the list scrolls and clips, but the rail leaves 6px beside a tile, enough for the pin (default -3px + 2px ring) to overhang the corner */
		transition:
			background-color var(--motion-feedback) var(--ease-std),
			color var(--motion-feedback) var(--ease-std);
	}
	/* a folder: its mark on a faint tile, so the count pinned to the corner sits on something; hover and selected are stronger */
	.agent.dir {
		color: var(--text-faint);
		background: color-mix(in srgb, var(--bg-hover) 55%, transparent);
	}
	.sico {
		display: inline-flex;
		align-items: center;
		justify-content: center;
	}
	.sico :global(svg) {
		width: 18px;
		height: 18px;
		stroke-width: 1.9;
	}
	.agent.dir.active {
		color: var(--text);
	}
	@media (hover: hover) {
		.agent.dir:not([aria-disabled="true"]):hover,
		.agent.proj.folded:not([aria-disabled="true"]):hover,
		.agent.proj-head:hover {
			color: var(--text);
		}
	}
	/* the open folder: a filled tile and an edge bar, so it reads as selected at a glance */
	.agent.dir.active {
		background: var(--accent-soft);
	}
	.agent.dir.active::before,
	.agent.proj.active::before,
	.agent.proj-head.active::before {
		content: "";
		position: absolute;
		left: -6px; /* standalone tile: the rail's edge, 6px outside the 44px tile */
		top: 9px;
		bottom: 9px;
		width: 3px;
		border-radius: 0 2px 2px 0;
		background: var(--text);
	}
	/* a folded project: one tile with a stacked-card bar under it */
	.agent.proj.folded {
		color: var(--text-faint);
		background: color-mix(in srgb, var(--bg-hover) 55%, transparent);
		border: 1px solid var(--border);
		margin-bottom: 4px; /* clears the 3px stacked-card bar below the tile */
	}
	.agent.proj.folded::after {
		content: "";
		position: absolute;
		left: 6px;
		right: 6px;
		bottom: -4px;
		height: 3px;
		border-radius: 0 0 var(--radius-sm) var(--radius-sm);
		border: 1px solid var(--border);
		border-top: 0;
		background: color-mix(in srgb, var(--bg-hover) 55%, transparent);
	}
	.agent.proj.folded.active,
	.agent.proj-head.active,
	.agent.dir.member.active {
		color: var(--text);
		background: var(--accent-soft);
	}
	/* the hairline puts the bar 1px further out: 44px tile + 1px border, so the bar stays on the rail's edge */
	.agent.proj.folded.active::before {
		left: -7px;
	}
	/* an open project: a hairline tray holding a header tile and one tile per folder (4px padding + 4px gap, 8px tiles inside the 12px tray) */
	.proj-group {
		display: flex;
		flex-direction: column;
		box-sizing: border-box;
		width: 48px;
		padding: 4px;
		gap: 4px;
		border: 1px solid var(--border);
		border-radius: var(--radius);
		background: color-mix(in srgb, var(--bg-hover) 28%, transparent);
	}
	.proj-group.shown {
		border-color: var(--text-faint);
	}
	.agent.proj-head,
	.agent.dir.member {
		width: 100%;
	}
	.agent.proj-head {
		height: 28px;
	}
	.agent.dir.member {
		height: 38px;
	}
	.agent.dir.member .ini {
		font-weight: 700;
		line-height: 1;
		font-size: var(--fs-lg);
	}
	.agent.dir.member .ini.pair {
		font-size: var(--fs-sm);
		line-height: 20px;
	}
	.agent.dir[aria-disabled="true"],
	.agent.proj.folded[aria-disabled="true"] {
		cursor: default;
	}
	.agent.dir[aria-disabled="true"]:not(.active),
	.agent.proj.folded[aria-disabled="true"]:not(.active) {
		color: var(--disabled-fg);
		background: color-mix(in srgb, var(--bg-hover) 28%, transparent);
	}
	/* A picture or coloured tile does not inherit disabled-fg. Keep the corner pin at full contrast. */
	.agent[aria-disabled="true"]:not(.active) > :global(:is(.tile, .pmark)) {
		opacity: 0.45;
	}
	/* the left bar stays on the rail's edge: the tray's 4px padding + 1px border + its own offset from the 48px column */
	.agent.proj-head.active::before,
	.agent.dir.member.active::before {
		left: -9px;
	}
	.agent.proj-head.active::before {
		top: 5px;
		bottom: 5px;
	}
	/* a pinned folder: the pin glyph in the corner, a sibling of the tile's content (a PinMark inside .agent would mask it) */
	.pin-mark {
		position: absolute;
		/* The 9px pin fits the 9px gutter around a member mark; the glyph itself is inset. */
		bottom: 0;
		right: 0;
		display: grid;
		pointer-events: none;
	}
	.pin-mark > :global(svg) {
		width: 9px;
		height: 9px;
		color: var(--pinned);
		transform: rotate(35deg);
	}
	.agent:focus-visible {
		outline-offset: -2px;
	}
	.agent {
		-webkit-tap-highlight-color: transparent;
	}
	@media (hover: hover) {
		.agent:not([aria-disabled="true"]):hover {
			background: var(--bg-hover);
		}
	}
	.agent:not(.active):not([aria-disabled="true"]):active {
		background: var(--bg-active);
	}
	.agent.active {
		background: var(--bg-active);
		box-shadow: inset 0 0 0 1px var(--text-faint);
	}
	.agents:global([data-indicator-ready]) .agent.active {
		background: var(--accent-soft);
		box-shadow: none;
	}
	/* the bottom's own buttons: the settings IconButton's small 32px circle and 16px glyph (like the fold button on top), so the three line up; the graph
	   view's, while it is the place shown, takes the selected folder tile's fill and edge bar */
	.nav {
		position: relative;
		display: inline-grid;
		place-items: center;
		flex: none;
		width: 32px;
		height: 32px;
		border-radius: 50%;
		color: var(--text-dim);
		transition:
			background-color var(--motion-feedback) var(--ease-std),
			color var(--motion-feedback) var(--ease-std);
		-webkit-tap-highlight-color: transparent;
	}
	.nav :global(.ic) {
		width: 16px;
		height: 16px;
	}
	@media (hover: hover) {
		.nav:hover {
			background: var(--bg-hover);
			color: var(--text);
		}
	}
	.nav:active {
		background: var(--bg-active);
		color: var(--text);
	}
	.nav.on {
		border-radius: var(--radius-sm);
		background: var(--accent-soft);
		color: var(--text);
	}
	.nav.on::before {
		content: "";
		position: absolute;
		left: -11.5px; /* on the rail's edge, where a folder tile's bar is: the 32px button sits (55 - 32) / 2 in from it */
		top: 6px; /* a 20px bar on the 32px button */
		bottom: 6px;
		width: 3px;
		border-radius: 0 2px 2px 0;
		background: var(--text);
	}
	.counted {
		--pin-right: -4px;
		--pin-top: -4px; /* the count occupies the gap above, not the centre of the glyph */
	}
	.gear {
		position: relative;
		display: inline-flex;
	}
	.bottom {
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 4px;
		width: 100%;
		padding: 8px 0 calc(8px + var(--sab));
		border-top: 1px solid var(--border);
	}
	/* touch: the 44px hit box fills the 4px gap edge to edge (width stays 44px) without covering a neighbour */
	@media (pointer: coarse) {
		.nav.tap::after {
			height: calc(100% + 4px);
		}
	}
</style>
