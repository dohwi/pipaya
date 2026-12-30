<script lang="ts">
	import { cssZoom } from "../../lib/ui-scale";
	import { chatIntent } from "../../lib/chat-intent";
	import { sessionTitle } from "../../lib/session-title";
	import { parentLabel, peerLabel } from "../../lib/peers";
	import { extensions } from "../../lib/extensions/host.svelte";
	import { t } from "../../lib/i18n";
	import { schedule, unschedule } from "../../lib/frame";
	import DraftMark from "../ui/DraftMark.svelte";
	import Handle from "../ui/Handle.svelte";
	import Icon from "../ui/Icon.svelte";
	import FileIcon from "../workspace/FileIcon.svelte";
	import InlineRenameField from "../ui/InlineRenameField.svelte";
	import SessionStrip from "./SessionStrip.svelte";
	import AgentBadge from "./AgentBadge.svelte";
	import TabControls from "./TabControls.svelte";
	import Pin from "../ui/Pin.svelte";
	import PinMark from "../ui/PinMark.svelte";
	import { popOutTab, windowMenu } from "../../lib/session-window-menu";
	import RowMenu, { type RowMenuItem } from "../ui/RowMenu.svelte";
	import { rowMenuEntries, type RowTarget } from "../../lib/sidebar-model";
	import { InlineRename } from "../../lib/inline-rename.svelte";
	import { registerRenamePlace } from "../../lib/rename-places";
	import { chooseGroup } from "../../lib/group-picker";
	import { chooseGroupLayout } from "../../lib/layout-picker";
	import { chooseWorkdir } from "../../lib/workdir-picker";
	import { activityOf, ACTIVITY_LABEL, ACTIVITY_TONE, URGENCY, type Activity } from "../../lib/activity";
	import { drag, dragSource, dropTarget, type Point } from "../../lib/dnd.svelte";
	import { dragScroll } from "../../lib/drag-scroll";
	import { edgeFade } from "../../lib/edge-fade";
	import { TAB_OPEN_MIN, tabFit } from "../../lib/tab-sizing";
	import { rovingKeys } from "../../lib/roving";
	import { formatCombo } from "../../lib/keys";
	import { slidingIndicator } from "../../lib/sliding-indicator";
	import { isScheduledDir, tabPanes, underOf, type Tab } from "../../lib/nav";
	import { isManualRoot, tabLead, tabLeads } from "../../lib/projects";
	import { canScheduleSession } from "../../lib/agent-family";
	import { app } from "../../lib/store.svelte";
	import { viewport } from "../../lib/viewport.svelte";
	import { sendLocked } from "../../lib/composer/send-lock.svelte";
	import { hasDraft } from "../../lib/composer/draft-state.svelte";
	import { startWorkspaceDrag } from "../../lib/workspace-edits";
	import { workspaceViewer } from "../../lib/workspace-viewer.svelte";

	/**
	 * The tabs of the working directory in front of the user, like an editor's: a lone conversation, a lone terminal,
	 * or a group of panes. Click to switch, drag to reorder; drag a tab onto a pane to split it with that pane, or a
	 * pane's title bar onto the strip to take it out of its group as a tab of its own.
	 */
	/**
	 * The open folder's tabs, every folder's of the project picked in the sidebar, and on a phone always the whole project the
	 * open tab belongs to, whichever folders the sidebar has folded (each folder's run after an icon marker).
	 */
	const dirs = $derived(app.barDirs);
	const multi = $derived(dirs.length > 1);
	const tabs = $derived(dirs.flatMap((d) => d.tabs));
	const fileTabs = $derived(workspaceViewer.openFiles);
	const activeFile = $derived(workspaceViewer.activeFile);
	const activeTab = $derived(activeFile ? null : (app.activeTab?.tab.id ?? null));
	const ids = $derived(tabs.map((x) => x.id));
	/** The folder a tab (or a pane of one of its groups) is listed in */
	const dirOf = (id: string) => dirs.find((d) => d.tabs.some((x) => x.id === id || tabPanes(x).includes(id)))?.path ?? null;
	const manualProject = $derived(!!app.barProject && app.barProject.serverId === app.serverId && isManualRoot(app.barProject.root));
	/** Where a folder's run starts in a multi-folder project: an icon-only marker (tooltip names the folder), a hairline between runs */
	const leads = $derived.by(() => {
		const sid = app.serverId;
		if (!multi || !sid) return {};
		const repos = app.links[sid]?.repos ?? {};
		return tabLeads(dirs, (d) =>
			tabLead(d.path, {
				manual: manualProject,
				customName: app.sidebar.dirName(sid, d.path),
				repo: repos[d.path],
				home: app.workspace?.home,
			}),
		);
	});

	const titleOf = (x: Tab) => (x.kind === "group" ? x.group.name : x.kind === "session" ? sessionTitle(x.session.title) : x.terminal.title);
	/** The `@name` other sessions call this conversation by, as the sidebar row and the split tab's title bar show it. */
	/** the parent mark ("made by @parent") on a tab whose session another open session made: who started it, beside it */
	const parentOf = (x: Tab) => (x.kind === "session" ? parentLabel(x.session, (id) => app.session(id)) : undefined);
	const handleOf = (x: Tab) => (x.kind === "session" ? (peerLabel(x.session, extensions.labelOf(x.id))) : undefined);
	/** The most pressing state among a tab's conversations. */
	function stateOf(x: Tab): Activity {
		const states = tabPanes(x)
			.filter((id) => !!app.session(id))
			.map((id) => activityOf(app, id));
		return URGENCY.find((a) => states.includes(a)) ?? "idle";
	}

	/* ---- drop: before / after a tab ---- */
	let slot = $state<{ id: string; after: boolean } | null>(null);
	let end = $state(false);
	const sideOf = (pt: Point, el: Element | null) => {
		const r = el?.getBoundingClientRect();
		return !!r && pt.x > r.left + r.width / 2;
	};
	/** A tab of this strip, or a pane of one of its groups (which then steps out into a tab of its own). */
	const takes = (id: string) => ids.includes(id) || tabs.some((x) => x.kind === "group" && tabPanes(x).includes(id));
	/** Tabs stay in their own folder: across a project's folders only the end of the strip takes one (the end of its folder's run) */
	const sameDir = (id: string, target: string) => dirOf(id) === dirOf(target) && (!ids.includes(id) || underOf(tabs, id) === underOf(tabs, target));
	async function put(id: string, target: string | null, after: boolean) {
		const serverId = app.serverId;
		const path = dirOf(id);
		if (!serverId || id === target || !path) return;
		if (!ids.includes(id)) await app.leaveGroup(id);
		// as listed now (stepping out of a group may have changed the tabs)
		const now = app.allDirs.find((d) => d.path === path)?.tabs.map((x) => x.id) ?? [];
		const others = now.filter((x) => x !== id);
		const anchor = target && others.includes(target) ? target : others[others.length - 1];
		if (anchor) app.sidebar.moveTab(serverId, now, id, anchor, target ? after : true);
		app.openTab(id);
	}
	/** A pinned tab leads the strip, so a lone tab cannot be put across that border (the list would sort it straight back). */
	const acrossPins = (id: string | null, x: string) =>
		!!app.serverId && !!id && ids.includes(id) && app.sidebar.isTabPinned(app.serverId, id) !== app.sidebar.isTabPinned(app.serverId, x);
	const tabTarget = (x: Tab) => ({
		accepts: (id: string) => takes(id) && sameDir(id, x.id) && !acrossPins(id, x.id),
		hover: (pt: Point | null) => {
			if (pt && drag.id === x.id) slot = null;
			else if (pt) {
				const after = sideOf(pt, document.querySelector(`[data-tab="${CSS.escape(x.id)}"]`));
				// right beside the carried tab is where it already is: no gap
				const i = drag.id ? ids.indexOf(drag.id) : -1;
				const j = ids.indexOf(x.id);
				slot = i >= 0 && (after ? j === i - 1 : j === i + 1) ? null : { id: x.id, after };
			} else if (slot?.id === x.id) slot = null;
		},
		drop: (id: string, pt: Point) => {
			slot = null;
			void put(id, x.id, sideOf(pt, document.querySelector(`[data-tab="${CSS.escape(x.id)}"]`)));
		},
	});
	/** A group's box: a pane of that same group let go on it stays where it is; anything else lands before / after the box. */
	const groupTarget = (x: Tab) => {
		const base = tabTarget(x);
		const own = (id: string) => tabPanes(x).includes(id);
		return {
			...base,
			hover: (pt: Point | null) => base.hover(pt && drag.id && own(drag.id) ? null : pt),
			drop: (id: string, pt: Point) => (own(id) ? base.hover(null) : base.drop(id, pt)),
		};
	};
	const stripTarget = {
		// the end of the strip is behind every unpinned tab: a pinned one cannot go there
		accepts: (id: string) => {
			const own = dirs.find((d) => d.path === dirOf(id))?.tabs ?? [];
			return takes(id) && !(!!app.serverId && ids.includes(id) && app.sidebar.isTabPinned(app.serverId, id) && own.some((t) => !app.sidebar.isTabPinned(app.serverId!, t.id)));
		},
		hover: (pt: Point | null) => (end = !!pt),
		drop: (id: string) => {
			end = false;
			void put(id, null, true);
		},
	};

	/** A group's tab has no close button: dissolving a group is the sidebar's menu alone. */
	function close(x: Tab) {
		if (x.kind === "group") return;
		if (x.kind === "terminal") void app.closeTerminal(x.id);
		else void app.close(x.id);
	}
	const closeLabel = (x: Tab) => (x.kind === "terminal" ? t("터미널 닫기 (셸 종료)") : t("닫기 (/resume 으로 다시 열기)"));
	/** The front tab's × also names the key that closes it (the key closes the focused pane, so only there) */
	const closeTip = (x: Tab) => closeLabel(x) + (x.id === activeTab && app.prefs.bindings.closeSession ? ` · ${formatCombo(app.prefs.bindings.closeSession)}` : "");

	let menu: ReturnType<typeof RowMenu> | undefined = $state();
	let menuId = $state<string | null>(null);

	/* ---- context menu (right click / long press): the sidebar row's entries, renaming in place ---- */
	const rename = new InlineRename();
	/** A click on this strip makes F2 rename its tab here rather than in the sidebar (`rename-places`) */
	$effect(() =>
		registerRenamePlace({
			order: 1,
			zone: '[data-part="tabbar"]',
			open: () => {
				const x = tabs.find((x) => x.id === activeTab);
				// a split tab is a box of its sessions here: its own name is renamed on its sidebar row
				return x && x.kind !== "group" ? { id: x.id, title: titleOf(x) } : null;
			},
			start: (id, title) => rename.start(id, title),
		})
	);
	const targetOf = (x: Tab): RowTarget =>
		x.kind === "group"
			? { kind: "group", g: { id: x.id, name: x.group.name } }
			: x.kind === "session"
				? { kind: "session", x: { id: x.id, title: titleOf(x), scheduled: x.session.scheduled } }
				: { kind: "terminal", x: { id: x.id, title: titleOf(x) } };
	const tabItems = (x: Tab): RowMenuItem[] =>
		rowMenuEntries(targetOf(x), {
			renameTab: (id, title) => rename.start(id, title),
			sessionSettings: (id) => app.openSessionSettings(id),
			media: (id) => app.openChatMedia(id),
			copySettings: (id) => void app.startWithSettings(id),
			renameGroup: (g) => rename.start(g.id, g.name),
			groupWith: chooseGroup,
			arrangeGroup: (id) => chooseGroupLayout(id),
			arrangeShortcut: app.prefs.bindings.arrangePanes ? formatCombo(app.prefs.bindings.arrangePanes) : undefined,
			closeSession: (id) => void app.close(id),
			closeTerminal: (id) => void app.closeTerminal(id),
			togglePin: (id) => app.sidebar.toggleTabPinned(app.serverId!, id),
			isPinned: (id) => app.sidebar.isTabPinned(app.serverId!, id),
			schedule: x.kind === "session" && canScheduleSession(x.session) ? (id) => app.openScheduleFor(id) : undefined,
			toggleScheduled: x.kind === "session" && (x.session.scheduled || canScheduleSession(x.session)) && app.scheduledSupported(app.serverId) ? (id, scheduled) => void app.setSessionScheduled(id, scheduled) : undefined,
			listSeparately: x.kind === "session" && x.under ? (id) => void app.setListedUnder(id, null) : undefined,
			moveWorkdir: (x) => void chooseWorkdir(x),
		});
	function tabMenu(pt: Point, x: Tab) {
		menu?.openAt(pt, x.id, [...windowMenu(app.serverId, targetOf(x)), ...tabItems(x)]);
		return () => menuId === x.id && menu?.close();
	}
	function commitRename() {
		const done = rename.commit();
		if (!done) return;
		const x = tabs.find((y) => y.id === done.id);
		if (x?.kind === "group") void app.renameGroup(done.id, done.name);
		else if (x?.kind === "terminal") void app.renameTerminal(done.id, done.name);
		else void app.rename(done.id, done.name);
	}

	let strip: HTMLElement | undefined = $state();
	$effect(() => {
		void activeTab;
		void activeFile;
		void app.activeId;
		const host = strip;
		if (!host) return;
		const phone = viewport.phone;
		// a phone re-centres whenever the strip's tabs change (a new chat lands in the middle too); elsewhere nothing scrolls for that
		if (phone) void ids;
		const motion = app.prefs.isReducedMotion ? "auto" : "smooth";
		// Next frame, with the other layout reads: scrolling here forced the style pass of everything the send just changed
		// in the middle of the effect flush. Both reads go first, the writes after (no layout thrash between them).
		const centre = () => {
			const on = host.querySelector<HTMLElement>(".tab.on");
			const chip = host.querySelector<HTMLElement>('.gchip[aria-current="true"]');
			const grouped = !activeFile && app.activeTab?.tab.kind === "group";
			return () => {
				if (!phone) {
					on?.scrollIntoView({ inline: "nearest", block: "nearest", behavior: motion });
					chip?.scrollIntoView({ inline: "nearest", block: "nearest", behavior: motion });
					return;
				}
				// the middle of the strip: a split group's chip (its tray may overflow), not the tray and the chip both
				(grouped ? (chip ?? on) : on)?.scrollIntoView({ inline: "center", block: "nearest", behavior: motion });
			};
		};
		// tabFit narrows new tabs in the coming frame too: a centre worked out before that lands beside the middle, so a phone waits one more
		let late = 0;
		if (phone) late = requestAnimationFrame(() => schedule(host, centre));
		else schedule(host, centre);
		return () => {
			cancelAnimationFrame(late);
			unschedule(host);
		};
	});
	/**
	 * Keyboard focus on something the strip has scrolled out of view (a split tab's chip, a close button) brings it in.
	 * The browser does not: a chip sits in the group's own scroll box, which has nothing to scroll, and the strip around it
	 * stayed put, so the ring was drawn off screen (scripts/ui-focus.py).
	 */
	function reveal(e: FocusEvent) {
		if (!strip || !(e.target instanceof HTMLElement) || !e.target.matches(":focus-visible")) return;
		const r = e.target.getBoundingClientRect();
		const box = strip.getBoundingClientRect();
		if (r.left < box.left) strip.scrollLeft -= (box.left - r.left) / cssZoom() + 8;
		else if (r.right > box.right) strip.scrollLeft += (r.right - box.right) / cssZoom() + 8;
	}
	/** A double click on the strip's empty part (not a tab, chip, label or button): a new chat where "+" would start one */
	function blankDouble(e: MouseEvent) {
		const el = e.target as HTMLElement;
		if (!app.serverId || el.closest(".tab, .gbox, .lead, button, input")) return;
		const p = app.tabWorkdir;
		if (isScheduledDir(p)) return app.openScheduleNew();
		void app.openIn(app.serverId, { workdir: p === app.workspace?.root ? "." : p });
	}
	/** The wheel scrolls the strip sideways, as in an editor. */
	function wheel(e: WheelEvent) {
		if (!strip || e.ctrlKey || strip.scrollWidth <= strip.clientWidth || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
		strip.scrollLeft += e.deltaY;
		e.preventDefault();
	}
</script>

{#snippet tabItem(x: Tab, on: boolean, st: ReturnType<typeof stateOf>)}
	{@const pinned = !!app.serverId && app.sidebar.isTabPinned(app.serverId, x.id)}
	{@const who = handleOf(x)}
	{@const parent = parentOf(x)}
	{@const drafting = !on && (x.kind === "session" ? hasDraft(x.id, app.serverId) : x.kind === "group" && tabPanes(x).some((id) => !app.terminal(id) && hasDraft(id, app.serverId)))}
	{@const locked = x.kind === "session" && sendLocked(app.serverId, x.id)}
	{@const sched = x.kind === "session" && app.serverId ? app.schedules.of(app.serverId, x.id) : { count: 0, next: null }}
	<!-- svelte-ignore a11y_no_static_element_interactions -->
			<div
				class="tab"
				class:on
				class:before={slot?.id === x.id && !slot.after}
				class:after={slot?.id === x.id && slot.after}
				class:carried={drag.id === x.id}
				class:menuopen={menuId === x.id}
				data-tab={x.id}
				role="tab"
				tabindex={on ? 0 : -1}
				aria-selected={on}
				data-tip="{who ? `${who.title} · ` : ''}{titleOf(x)}{parent ? ` · ${parent.title}` : ''}{locked ? ` · ${t('입력창 잠김')}` : ''}{sched.count ? ` · ${t('예약 {n}개', { n: sched.count })}` : ''}{x.kind === 'session' ? ` · ${ACTIVITY_LABEL[st]}` : ''}{drafting ? ` · ${t('작성 중')}` : ''}"
				use:dragSource={{ id: x.id, outside: x.kind === "session" ? () => popOutTab(app.serverId, targetOf(x)) : undefined, disabled: rename.is(x.id), menu: (pt) => tabMenu(pt, x) }}
				use:dropTarget={tabTarget(x)}
				use:chatIntent={x.kind === "session" && !on && !rename.is(x.id) ? (phase) => {
					if (!drag.id && app.serverId && app.link?.online) app.prefetchChat(app.serverId, x.id, phase);
				} : undefined}
				onclick={() => {
					if (rename.is(x.id)) return;
					workspaceViewer.deactivateFile();
					app.openTab(x.id);
				}}
				onauxclick={(e) => e.button === 1 && close(x)}
				onkeydown={(e) => {
					// Enter / Space open the tab (arrows are handled by rovingKeys); a rename field or the close button keep their own keys.
					if ((e.key === "Enter" || e.key === " ") && e.target === e.currentTarget) {
						e.preventDefault();
						e.currentTarget.click();
					}
				}}
			>
				<!-- the hover pill: a box of its own, since ::before / ::after are the drop line -->
				<span class="fill" aria-hidden="true"></span>
				{#if x.kind === "group"}
					<span class="ico gico"><Icon name="columns" />{#if st !== "idle"}<Pin tone={st === "working" ? "info" : st === "asking" ? "warn" : st === "done" ? "ok" : "danger"} pulse={st === "working"} ping={st === "asking"} />{/if}{#if pinned}<PinMark />{/if}</span>
				{:else if x.kind === "terminal"}
					<span class="ico"><Icon name="terminal" />{#if pinned}<PinMark />{/if}</span>
				{:else if on || st !== "idle" || pinned || app.goals.of(app.serverId, x.id)}
					<span class="ico"><AgentBadge id={x.id} state={st} size={16} />{#if pinned && !app.goals.of(app.serverId, x.id)}<PinMark tone={ACTIVITY_TONE[st]} />{/if}</span>
				{/if}
				{#if rename.is(x.id)}
					<InlineRenameField
						variant="tab"
						value={rename.draft}
						maxlength={x.kind === "group" ? 100 : undefined}
						ariaLabel={t("이름 바꾸기")}
						oninput={(v) => (rename.draft = v)}
						oncommit={commitRename}
						oncancel={() => rename.cancel()}
						stopClick
					/>
				{:else}
					{#if who}<Handle text={who.text} state={st} />{/if}<span class="t">{titleOf(x)}</span>{#if on && parent}<span class="from mono"><Icon name="fork" /><span class="fn">{parent.text}</span></span>{/if}
					{#if locked}<span class="tlock" role="img" aria-label={t("입력창 잠김")}><Icon name="lock" /></span>{/if}
					{#if sched.count}<span class="tclock" aria-hidden="true"><Icon name="clock" /></span>{/if}{#if drafting}<span class="tdraft" aria-hidden="true"><DraftMark /></span>{/if}
				{/if}
				{#if x.kind === "group"}<span class="n mono">{x.members.length}</span>{/if}
				{#if x.kind !== "group"}<button class="x tap" onpointerdown={(e) => e.stopPropagation()} onclick={(e) => (e.stopPropagation(), close(x))} aria-label={closeLabel(x)} data-tip={closeTip(x)}><Icon name="x" /></button>{/if}
			</div>
{/snippet}

{#if app.serverId && app.net !== "idle"}
	<!-- a double click on the bar's empty part starts a new chat in this folder, as in a browser's tab strip -->
	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<div class="bar" data-part="tabbar" class:empty={tabs.length === 0 && fileTabs.length === 0} class:group={!activeFile && app.activeTab?.tab.kind === "group"} use:dropTarget={stripTarget} ondblclick={blankDouble}>
		<!-- svelte-ignore a11y_no_static_element_interactions -->
		<div class="tabs" role="tablist" aria-label={t("탭")} bind:this={strip} onwheel={wheel} onfocusin={reveal} use:rovingKeys={{ item: '[role="tab"], .gchip' }} use:dragScroll use:tabFit={{ paused: !!drag.id, openMin: viewport.phone ? 0 : TAB_OPEN_MIN }} use:slidingIndicator={{ selector: ".tab.on, .gchip.on" }} use:edgeFade>
			{#each tabs as x (x.id)}
				{@const on = x.id === activeTab}
				{@const st = stateOf(x)}
				{@const lead = leads[x.id]}
				{#if lead}<span class="lead" class:sep={lead.sep} data-tip={lead.title}><Icon name={lead.icon} /></span>{/if}
				<!-- a group is a tray of its sessions' chips, laid out inline with the other tabs (its name is in the page
				     header's "group › session" and the sidebar) -->
				{#if x.kind === "group"}
					<!-- svelte-ignore a11y_no_static_element_interactions -->
					<div
						class="gbox"
						class:on
						class:before={slot?.id === x.id && !slot.after}
						class:after={slot?.id === x.id && slot.after}
						class:carried={drag.id === x.id}
						class:menuopen={menuId === x.id}
						data-tab={x.id}
						data-tip={rename.is(x.id) ? undefined : x.group.name}
						use:dragSource={{ id: x.id, disabled: rename.is(x.id), menu: (pt) => tabMenu(pt, x) }}
						use:dropTarget={groupTarget(x)}
					>
						{#if rename.is(x.id)}
							<InlineRenameField
								variant="tab"
								value={rename.draft}
								maxlength={100}
								ariaLabel={t("이름 바꾸기")}
								oninput={(v) => (rename.draft = v)}
								oncommit={commitRename}
								oncancel={() => rename.cancel()}
								stopClick
								stopPointer
								stopKeys
							/>
						{:else}
							<SessionStrip tab={x} />
						{/if}
					</div>
				{:else}
					{@render tabItem(x, on, st)}
				{/if}
			{/each}
			{#if tabs.length > 0 && fileTabs.length > 0}
				<span class="fdiv" aria-hidden="true"></span>
			{/if}
			{#each fileTabs as fp (fp)}
				{@const on = fp === activeFile}
				{@const ch = workspaceViewer.changeFor(fp)}
				{@const base = fp.split("/").pop() ?? fp}
				{@const fCloseTip = t("닫기") + (on && app.prefs.bindings.closeSession ? ` · ${formatCombo(app.prefs.bindings.closeSession)}` : "")}
				<!-- svelte-ignore a11y_no_static_element_interactions -->
				<div
					class="tab filetab"
					class:on
					data-file-tab={fp}
					draggable="true"
					ondragstart={(e) => startWorkspaceDrag(e, fp)}
					role="tab"
					tabindex={on ? 0 : -1}
					aria-selected={on}
					data-tip={fp}
					onclick={() => void workspaceViewer.activateFile(fp)}
					onauxclick={(e) => e.button === 1 && workspaceViewer.closeFile(fp)}
					onkeydown={(e) => {
						if ((e.key === "Enter" || e.key === " ") && e.target === e.currentTarget) {
							e.preventDefault();
							void workspaceViewer.activateFile(fp);
						}
					}}
				>
					<span class="fill" aria-hidden="true"></span>
					<span class="ico"><FileIcon name={base} /></span>
					<span class="t mono">{base}</span>
					{#if ch}<span class="fdot" class:add={ch.status === "A" || ch.status === "?"} class:del={ch.status === "D"} aria-hidden="true"></span>{/if}
					<button
						class="x tap"
						onpointerdown={(e) => e.stopPropagation()}
						onclick={(e) => {
							e.stopPropagation();
							workspaceViewer.closeFile(fp);
						}}
						aria-label={t("닫기")}
						data-tip={fCloseTip}
					>
						<Icon name="x" />
					</button>
				</div>
			{/each}
			<div class="tail" class:over={end && !slot}></div>
		</div>
		<!-- "+" right after the last tab (a browser's new-tab button; it stays at the strip's edge once the tabs overflow), the
		     tab count pinned to the bar's right end (on a phone both sit in the header instead, see Header.svelte) -->
		<span class="ctlslot add"><TabControls part="add" /></span>
		<span class="ctlslot count"><TabControls part="count" /></span>
	</div>
	<RowMenu bind:this={menu} bind:open={menuId} />
{/if}

<style>
	/* A browser's tab strip (wider than a phone): the bar is a tone off the page (--bg-tabbar), the tab in front is a 28px grey pill
	   (--bg-tabbar-on, 8px corners all round, no ring or shadow) set into the middle of the bar, clear of its bottom hairline:
	   a step past a group's faint tray, so it reads as the one in front. The other tabs have no fill and no hairline: each is as wide as its content (up to --tab-max, which tab-sizing.ts narrows as the bar fills; the title
	   ellipsised past that), so they sit edge to edge, and the strip scrolls sideways when they do not fit. "+" follows the last tab
	   like a browser's new-tab button (at the strip's edge once the tabs overflow); the tab count is pinned to the bar's right end. */
	.bar {
		flex: none;
		display: flex;
		align-items: stretch;
		height: 38px;
		padding: 0 11px 0 max(0px, var(--sal)); /* right: the count's 18px square sits 5px inside its 28px button, so its edge lands on the 16px gutter (DESIGN rule 5); left: the strip pads itself */
		background: var(--bg-tabbar);
		box-shadow: inset 0 -1px var(--tabbar-line); /* the hairline under the strip, drawn below the tabs so the front one covers it */
	}
	/* in the header's own row (Header.svelte `merged`): it takes the width the header's other parts leave, and the header draws the hairline */
	:global(header.merged) .bar {
		flex: 1 1 0;
		min-width: 40%;
		height: 44px;
		padding: 0;
		background: transparent;
		box-shadow: none;
	}
	/* a phone with nothing to list: the strip would be a row of height for nothing ("+" and the count live in the header there) */
	@media (max-width: 600px) {
		.bar.empty {
			display: none;
		}
	}
	/* coming back out of a group: the group's strip folds into the tabs */
	.bar {
		animation: from-group var(--motion-fast) var(--ease-std);
	}
	@keyframes from-group {
		from {
			opacity: 0;
			transform: translateX(-12px);
		}
	}
	/* the tabs are as wide as they need, up to every pixel left of the controls, so "+" right after them follows the last tab */
	.tabs {
		--tab-max: 9999px; /* tab-sizing.ts narrows it (always a length: calc() on it must stay valid) */
		position: relative;
		flex: 0 1 auto;
		min-width: 0;
		display: flex;
		align-items: center;
		gap: 4px;
		padding-left: 8px; /* with the tab's own 8px, the first icon lands on 16, the header title's line */
		overflow-x: auto;
		overflow-y: hidden;
		overscroll-behavior-x: contain;
		scrollbar-width: none;
	}
	.tabs::-webkit-scrollbar {
		display: none;
	}
	/* the controls share the tabs' row and centre on it like the tabs. "+" comes after the strip's 4px tail (with the 4px gap, the last tab's
	   pill and the button's box stand 8px apart); the count takes the rest of the bar's width and sits at its right end. */
	.ctlslot {
		flex: none;
		display: flex;
		align-items: center;
	}
	.ctlslot.count {
		flex: 1 0 auto;
		justify-content: flex-end;
		padding-left: 8px;
	}
	@media (max-width: 600px) {
		.ctlslot {
			display: none;
		}
	}

	/* the front tab's fill is the sliding marker: a grey pill sunk into the bar, a step past hover. It is one marker for the
	   tabs and the group chips alike, so going from a tab into a group (or back) slides like going from tab to tab instead of
	   one pill vanishing and another appearing. It sits over a group's tray (which is why .gbox makes no stacking context)
	   and under the tabs' and chips' content, which come after it at the same z-index. */
	.tabs > :global(.slide-ind) {
		z-index: 1;
		background: var(--bg-tabbar-on);
		border-radius: var(--radius-sm);
	}

	/* a project's strip: each folder's run of tabs starts with an icon-only marker (fork: git folder, folder: hand-made), the name in its tooltip */
	.lead {
		position: relative;
		flex: none;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		height: 28px;
		padding: 0 4px 0 8px; /* the first marker's icon lands on 16 with the strip's 8px */
		color: var(--text-faint);
		user-select: none;
		-webkit-user-select: none;
	}
	/* a hairline between two folders' runs, never before the first (the sliding indicator is the strip's :first-child) */
	.lead.sep {
		margin-left: 4px; /* with the 4px gap, the hairline stands 8px after the previous pill */
	}
	.lead.sep::before {
		content: "";
		position: absolute;
		left: 0;
		top: calc(50% - 8px);
		width: 1px;
		height: 16px;
		background: var(--tabbar-line);
	}
	.lead > :global(svg) {
		flex: none;
		width: 14px;
		height: 14px;
		stroke-width: 1.9;
	}

	.tab {
		/* keeps realistic handles (~18 mono chars) whole while capping long @names inside the pill, down to the 128px floor
		   (16 pad + 16 ico + 48 handle + 24 marks + 16 gaps = 120px) */
		--handle-max: clamp(44px, calc(var(--tab-max, 9999px) - 80px), 128px);
		position: relative;
		z-index: 1; /* above the sliding fill */
		flex: none; /* as wide as its icon and title, up to --tab-max: a short title makes a short tab, and the strip scrolls when they do not fit */
		display: flex;
		align-items: center;
		gap: 4px;
		height: 28px;
		max-width: var(--tab-max, 9999px);
		padding: 0 8px; /* the icon and the close glyph both clear the pill's edges by 8px */
		border-radius: var(--radius-sm);
		color: var(--text-dim);
		font-size: var(--fs-sm);
		line-height: 20px; /* whole-pixel title beside the session logo (rule 3) */
		cursor: pointer;
		user-select: none;
		-webkit-user-select: none;
		transition:
			background-color var(--motion-feedback) var(--ease-std),
			color var(--motion-feedback) var(--ease-std),
			margin var(--motion-fast) var(--ease-std);
	}
	/* the active tab alone carries the parent mark (.from, up to 96px): the handle gives way to it as --tab-max shrinks,
	   leaving the title a sliver (full 128px handle from --tab-max 300px; 32px at the 128px floor) */
	.tab:has(.from) {
		--handle-max: clamp(32px, calc(var(--tab-max, 9999px) - 172px), 128px);
	}
	.tab:has(:global(.inline-rename)) {
		max-width: none;
	}
	/* the open tab is the only place in this row with the title: it stays up to 240px wide (TAB_OPEN_MIN) while the others shrink */
	:global(header.merged) .tab.on {
		--handle-max: 96px;
		max-width: max(var(--tab-max, 9999px), 240px);
	}
	.tab.on {
		background: var(--bg-tabbar-on); /* until the sliding marker is placed */
		color: var(--text);
	}
	.tabs:global([data-indicator-ready]) .tab.on,
	.tabs:global([data-indicator-ready]) :global(.gchip.on) {
		background: transparent;
	}
	/* hover: the same pill as the front tab, filled a step darker than the bar */
	.fill {
		position: absolute;
		inset: 0;
		z-index: -1;
		border-radius: var(--radius-sm);
		background: var(--bg-tabbar-hover);
		opacity: 0;
		pointer-events: none;
		transition: opacity var(--motion-feedback) var(--ease-std);
	}
	@media (hover: hover) {
		.tab:not(.on):hover {
			color: var(--text);
		}
		.tab:not(.on):hover .fill {
			opacity: 1;
		}
	}
	.tab.menuopen:not(.on) .fill {
		opacity: 1;
	}
	.tab:not(.on):is(:active, :global([data-touch-press])):not(:has(.x:active)) .fill {
		background: var(--bg-tabbar-press);
		opacity: 1;
	}
	.tab.carried {
		opacity: 0.45;
	}
	/* the tab fills the strip to its bottom edge and the strip scrolls (clips): an outer ring lost its bottom and, on the
	   first tab of a phone, its left side, so the ring is drawn inside (scripts/ui-focus.py) */
	.tab:focus-visible {
		outline-offset: -2px;
	}

	/* a group is a tray of its sessions' chips, the same 28px row and 8px corners as a tab: a faint fill (the strip 5%
	   toward --text, under hover's 8%) with no ring, the chips edge to edge inside it at a tab's own height and padding. So
	   the open chip is the front tab's grey pill exactly, and the group's first and last icons stand where a tab's would.
	   The chips are what pick the pane while the group is enlarged, so the tray keeps its whole width and the bar scrolls. */
	.gbox {
		position: relative; /* no z-index: its tray paints under the strip's marker, its chips over it */
		flex: none;
		min-width: 0;
		display: flex;
		align-items: center;
		height: 28px;
		border-radius: var(--radius-sm);
		transition:
			margin var(--motion-fast) var(--ease-std),
			background var(--motion-fast) var(--ease-std);
	}
	.gbox + .gbox {
		margin-left: 4px;
	}
	@media (min-width: 601px) {
		.gbox {
			background: var(--bg-tabbar-group);
		}
		.gbox:not(.on).menuopen {
			background: var(--bg-tabbar-hover);
		}
		.gbox :global(.strip) {
			gap: 0;
		}
		.gbox :global(.gchip) {
			height: 28px;
			border-radius: var(--radius-sm);
		}
		.gbox :global(.gchip.on) {
			background: var(--bg-tabbar-on);
		}
		/* the backing of a chip's "leave" button: the colour under it (the tray, the hover pill or the front chip's) */
		.gbox :global(.gitem) {
			--xbg: var(--bg-tabbar-group);
		}
		.gbox :global(.gitem:has(.gchip.on)) {
			--xbg: var(--bg-tabbar-on);
		}
	}
	/* a chip under the pointer on the strip's tone (SessionStrip's own hover is the page's --bg-hover) */
	@media (hover: hover) and (min-width: 601px) {
		.gbox :global(.gitem:hover > .gchip:not(.on)) {
			background: var(--bg-tabbar-hover);
		}
		.gbox :global(.gitem:hover:not(:has(.gchip.on))) {
			--xbg: var(--bg-tabbar-hover);
		}
	}
	.gbox.carried {
		opacity: 0.45;
	}

	/* the neighbours step aside: the tab grows a 24px gap on the side where the carried one would land, animated, with
	   the line in the middle of it. The pseudo-element fills the gap and takes the pointer, so the tab under it stays the
	   same one while the gap opens (no flicker). */
	.tab.before,
	.gbox.before {
		margin-left: 24px;
	}
	.tab.after,
	.gbox.after {
		margin-right: 24px;
	}
	.tab.before::before,
	.tab.after::after,
	.gbox.before::before,
	.gbox.after::after {
		content: "";
		position: absolute;
		top: 0;
		bottom: 0; /* the tab's own 28px */
		width: 24px; /* the margin it fills */
		background: linear-gradient(var(--accent), var(--accent)) center / 2px 100% no-repeat;
		z-index: 2;
	}
	.tab.before::before,
	.gbox.before::before {
		left: -24px;
	}
	.tab.after::after,
	.gbox.after::after {
		right: -24px;
	}
	.tail {
		position: relative;
		flex: none;
		width: 4px; /* air after the last tab, where a drop at the end shows its line: with the strip's 4px gap, "+" stands 8px after the last pill */
		align-self: stretch;
	}
	.tail.over::before {
		content: "";
		position: absolute;
		top: 5px;
		bottom: 5px; /* 28px, centred in the 38px strip like the tabs */
		left: 0;
		width: 2px;
		border-radius: 1px;
		background: var(--accent);
		z-index: 2;
		pointer-events: none;
	}

	/* the parent mark (fork icon + "@parent", like "forked from"): who made this conversation, after its title and quieter than its own handle */
	.from {
		flex: none;
		max-width: clamp(32px, calc(var(--tab-max, 9999px) - 132px), 96px); /* caps long parent @names inside the active pill */
		display: flex;
		align-items: center;
		gap: 4px;
		font-size: var(--fs-2xs);
		color: var(--text-faint);
		line-height: 16px; /* whole-pixel line box, centred on the title's like the handle (ui/Handle) */
	}
	.from :global(svg) {
		width: 12px;
		height: 12px;
		stroke-width: 2;
	}
	.fn {
		min-width: 0;
		overflow: hidden;
		white-space: nowrap;
		text-overflow: ellipsis;
	}
	/* Session marks match the sidebar, including when locked and scheduled together. */
	.tlock, .tclock {
		flex: none;
		display: inline-flex;
		align-items: center;
		color: var(--text-faint);
	}
	.tdraft {
		flex: none;
		display: inline-flex;
		align-items: center;
		color: var(--text-dim);
	}
	.tdraft :global(svg), .tlock :global(svg), .tclock :global(svg) {
		width: 12px;
		height: 12px;
		stroke-width: 2;
	}
	/* the title takes the tab's spare width, so the close button sits at its right end as in a browser */
	.t {
		flex: 1 1 auto;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.tab.on .t {
		font-weight: 600;
	}
	.n {
		flex: none;
		font-size: var(--fs-2xs);
		color: var(--text-faint);
	}
	.ico {
		position: relative; /* hosts the status dot (Pin) and the pinned mark (PinMark) */
		display: grid;
		flex: none;
	}
	.ico > :global(svg), /* the icon's own glyph only: the pinned mark keeps its own size */
	.x :global(svg) {
		width: 14px;
		height: 14px;
		stroke-width: 1.9;
	}
	/* the close button sits at the tab's right end, where a browser's is, but only while the pointer is on the tab, and over
	   the end of the title rather than in a slot of its own: a tab is only as wide as its icon and title, never grows on
	   hover, and leaves no blank where a hidden × would wait (that blank set "+" after the last tab apart like a tab without
	   a title). Its box is the pill's own colour (--xbg) with a 24px fade on its left, so the title runs out under it instead
	   of being cut. The glyph's right edge is 8px in from the pill's, as the icon's left edge is on the other side. */
	.tab {
		--xbg: var(--bg-tabbar);
	}
	.tab.menuopen {
		--xbg: var(--bg-tabbar-hover);
	}
	@media (hover: hover) {
		.tab:hover {
			--xbg: var(--bg-tabbar-hover);
		}
	}
	.tab.on.tab {
		--xbg: var(--bg-tabbar-on); /* .tab.on.tab: outranks the hover rule above, the front pill keeps its own colour */
	}
	.x {
		position: absolute;
		right: 5px;
		top: 4px;
		display: grid;
		place-items: center;
		width: 20px;
		height: 20px;
		border-radius: var(--radius-pill); /* a round close target, as in Chrome */
		background-color: var(--xbg);
		color: var(--text-dim);
		opacity: 0;
		transition:
			opacity var(--motion-feedback) var(--ease-std),
			color var(--motion-feedback) var(--ease-std);
	}
	.x::before {
		content: "";
		position: absolute;
		top: 0;
		bottom: 0;
		right: 100%;
		width: 24px;
		background: linear-gradient(to right, color-mix(in srgb, var(--xbg) 0%, transparent), color-mix(in srgb, var(--xbg) 60%, transparent) 50%, var(--xbg));
		pointer-events: none;
	}
	.tab.menuopen .x,
	.x:focus-visible {
		opacity: 1;
	}
	/* a real pointer only: on touch the × is always there (below), and a sticky :hover must not be what draws it */
	@media (hover: hover) {
		.tab:hover .x {
			opacity: 1;
		}
	}
	.x:focus-visible {
		outline-offset: -2px; /* inside the 20px target so the outer ring is never clipped by the scrolling .tabs strip */
	}
	/* no hover on a touch screen: the × is always there, after the title as before */
	@media (pointer: coarse) {
		.x {
			position: relative; /* in flow, and still the box its touch area (.tap) is centred on */
			right: auto;
			top: auto;
			flex: none;
			opacity: 1;
			color: var(--text-faint);
		}
		.tab.on .x {
			color: var(--text-dim);
		}
		/* Extend towards the edge, not over the title. Leave 1px for fractional zoom / hit rounding. */
		.x.tap::after {
			left: -3px;
			width: calc(100% + 7px);
			transform: translateY(-50%);
		}
	}
	/* where the × sits after the title (touch, the phone strip) it has room of its own: no backing, no fade */
	@media (pointer: coarse), (max-width: 600px) {
		/* the in-flow close button takes 24px more of the pill */
		.tab {
			--handle-max: clamp(44px, calc(var(--tab-max, 9999px) - 104px), 128px);
		}
		.tab:has(.from) {
			--handle-max: clamp(32px, calc(var(--tab-max, 9999px) - 196px), 128px);
		}
		.from {
			max-width: clamp(32px, calc(var(--tab-max, 9999px) - 156px), 96px);
		}
		.x {
			background-color: transparent;
		}
		.x::before {
			display: none;
		}
	}
	@media (hover: hover) {
		.x:hover {
			background-image: linear-gradient(color-mix(in srgb, var(--text) 10%, transparent), color-mix(in srgb, var(--text) 10%, transparent)); /* a step darker than the pill it sits on */
			color: var(--text);
		}
	}
	.x:is(:active, :global([data-touch-press])) {
		background-image: linear-gradient(color-mix(in srgb, var(--text) 18%, transparent), color-mix(in srgb, var(--text) 18%, transparent));
		color: var(--text);
	}

	/* A phone keeps the compact strip it had: rounded chips of their own width on the page colour, the selection a soft fill
	   (the sidebar rows and the drawer look the same way). "+" and the count are in the header there. */
	@media (max-width: 600px) {
		.bar {
			align-items: center;
			padding: 0 8px 0 max(8px, var(--sal));
			background: var(--bg);
			box-shadow: inset 0 -1px var(--border); /* the header's hairline above: the strip's darker --tabbar-line is for the grey bar only */
		}
		.tabs {
			height: 100%;
			align-items: center;
			gap: 4px;
			padding-left: 0;
		}
		.tabs > :global(.slide-ind) {
			background: var(--bg-active);
			border-radius: var(--radius-sm);
		}
		.tab {
			flex: none;
			height: 28px;
			padding: 0 4px 0 8px;
			min-width: 0;
			border-radius: var(--radius-sm);
		}
		.tab.on {
			background: var(--bg-active);
		}
		/* the pill (.fill) is out here, so a press is the tab's own tint, distinct from the selected tab */
		.tab:not(.on):is(:active, :global([data-touch-press])):not(:has(.x:active)) {
			background: var(--bg-press);
			color: var(--text);
		}
		.t {
			flex: 0 1 auto;
		}
		.tail {
			width: 8px; /* no "+" after the tabs here: the strip's own air at its end */
		}
		.fill {
			display: none;
		}
		.gbox {
			height: 28px;
			padding: 0 4px;
			border-radius: var(--radius-sm);
			outline: 0;
			border: 1px solid var(--border);
		}
		.gbox.on {
			border-color: var(--text-faint);
			border-radius: var(--radius-sm);
		}
		.gbox + .gbox,
		.gbox:first-child {
			margin-left: 0;
		}
		/* The active phone tab and all touch tabs keep a visible × after the title. */
		.x {
			position: relative; /* in flow, and still the box its touch area (.tap) is centred on */
			right: auto;
			top: auto;
			flex: none;
			color: var(--text-faint);
			width: 22px;
			height: 22px;
		}
		.tab.on .x {
			opacity: 1;
		}

		.tab.before,
		.gbox.before {
			margin-left: 20px; /* with the strip's 4px gap, the 24px the line's box fills */
		}
		.tab.after,
		.gbox.after {
			margin-right: 20px; /* as above */
		}
		.tab.before::before,
		.tab.after::after,
		.gbox.before::before,
		.gbox.after::after,
		.tail.over::before {
			top: 4px;
			bottom: 4px;
		}
	}

	/* In a narrow mouse window, overlay the inactive × as on desktop. The phone strip has no hover fill. */
	@media (max-width: 600px) and (pointer: fine) {
		.tab:not(.on) {
			--xbg: var(--bg);
			padding-right: 8px;
		}
		.tab:not(.on) .x {
			position: absolute;
			top: 3px; /* centre 22px in the 28px pill */
			right: 4px; /* 14px glyph ends 8px from the edge */
			background-color: var(--xbg);
		}
		.tab:not(.on) .x::before {
			display: block;
		}
	}

	.fdiv {
		flex: none;
		width: 1px;
		height: 16px;
		margin: 0 4px;
		background: var(--tabbar-line);
		align-self: center;
	}
	.fdot {
		flex: none;
		width: 6px; /* optical 6px indicator matching sidebar status dots */
		height: 6px; /* optical 6px indicator matching sidebar status dots */
		border-radius: var(--radius-pill);
		background: var(--warn);
	}
	.fdot.add {
		background: var(--ok);
	}
	.fdot.del {
		background: var(--danger);
	}
</style>
