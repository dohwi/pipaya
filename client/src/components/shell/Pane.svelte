<script lang="ts">
	import { tick } from "svelte";
	import Guard from "../ui/Guard.svelte";
	import { isRetiredCli } from "@shared/cli-kinds";
	import { needsCliChatUpdate } from "../../lib/agent-family";
	import { sessionTitle } from "../../lib/session-title";
	import { mouseNavDirection } from "../../lib/back-trail";
	import { runAction } from "../../lib/actions";
	import { RENAME_KEY } from "../../lib/keys";
	import ExtensionMount from "../extensions/ExtensionMount.svelte";
	import { extensions } from "../../lib/extensions/host.svelte";
	import { peerLabel } from "../../lib/peers";
	import { workDir } from "../../lib/nav";
	import { t } from "../../lib/i18n";
	import Icon from "../ui/Icon.svelte";
	import InlineRenameField from "../ui/InlineRenameField.svelte";
	import AgentBadge from "./AgentBadge.svelte";
	import EmptyHero from "../chat/EmptyHero.svelte";
	import Dunes from "../chat/Dunes.svelte";
	import MessageList from "../chat/MessageList.svelte";
	import FindBar from "../chat/FindBar.svelte";
	import BtwPopover from "../chat/BtwPopover.svelte";
	import Button from "../ui/Button.svelte";
	import { conversation, inWindow, routeWindow } from "../../lib/session-windows.svelte";
	import Composer from "../chat/Composer.svelte";
	import DropLayer from "./DropLayer.svelte";
	import SessionToasts from "./SessionToasts.svelte";
	import { activityOf } from "../../lib/activity";
	import { dragSource } from "../../lib/dnd.svelte";
	import { closeContextMenu, openContextMenu, type MenuItem } from "../../lib/context-menu";
	import { delegatePressMenu, type Point } from "../../lib/press-menu";
	import { marquee } from "../../lib/fit-text";
	import { memberMenu } from "../../lib/member-menu";
	import { setPane } from "../../lib/pane";
	import { InlineRename } from "../../lib/inline-rename.svelte";
	import { registerRenamePlace, renameInHeader } from "../../lib/rename-places";
	import { app } from "../../lib/store.svelte";
	import { btw } from "../../lib/btw.svelte";
	import ExtensionSlot from "../extensions/ExtensionSlot.svelte";
	import Lazy from "../ui/Lazy.svelte";
	import { isTerminalId, platformName } from "../../lib/terminal";
	import { viewport } from "../../lib/viewport.svelte";
	import { holdPrevious } from "../../lib/hold-previous.svelte";

	const loadResults = () => import("../chat/ChatResultsDialog.svelte");
	const loadTerminal = () => import("../terminal/TerminalView.svelte");

	/**
	 * One conversation with its own input. `id` null = a new chat that has no session yet.
	 * `grouped`: shown as one of several panes, so it gets a title bar (to drag it around) and can be focused by a click.
	 * `peek`: mounted inside `SessionQuickModal` over the main screen; holds focus while the background pane yields it.
	 */
	let { id, grouped = false, peek = false }: { id: string | null; grouped?: boolean; peek?: boolean } = $props();

	const focused = $derived(peek ? true : (!app.chatPeek && (!grouped || id === app.activeId)));
	setPane(() => ({ id, focused }));
	const results = $derived(app.ui.resultsDialog);
	const showingResults = $derived(!peek && focused && results && results.id === id && results.serverId === app.serverId);
	$effect(() => {
		if (!showingResults) return;
		const target = results;
		return () => { if (app.ui.resultsDialog === target) app.ui.resultsDialog = null; };
	});

	// Track mounted panes per session so `/btw` is discarded only when the last pane leaves that session.
	$effect(() => {
		const sid = id;
		btw.retain(sid);
		return () => btw.release(sid);
	});

	const group = $derived(grouped && id ? app.groupOf(id) : undefined);
	const full = $derived(app.isFull(group?.id));
	const zoomed = $derived(grouped && !!id && (full || app.zoomId === id));
	const hasBar = $derived(grouped && (!zoomed || viewport.narrow));
	// Zoom swaps the bar for a corner control. Keep keyboard focus on the equivalent button, including on Esc,
	// but never take it back from another pane, a dialog or the composer.
	let zoomButton: HTMLButtonElement | undefined;
	$effect.pre(() => {
		if (!grouped) return;
		const corner = zoomed && !viewport.narrow;
		if (!zoomButton?.matches(":focus-visible")) return;
		void tick().then(() => {
			if (id === app.activeId && document.activeElement === document.body && corner === (zoomed && !viewport.narrow)) {
				zoomButton?.focus({ preventScroll: true });
			}
		});
	});
	/** The button: full mode toggles back to the grid, otherwise the temporary zoom. */
	function toggleZoom() {
		if (!id) return;
		if (full && group) app.toggleFull(group.id);
		else app.zoomId = zoomed ? null : id;
	}
	const chat = $derived(app.chatOf(id));
	/**
	 * What the list draws: the conversation that was on screen stays a moment (dimmed) while a newly opened one loads, so
	 * a switch is one swap instead of an empty frame and a skeleton (see hold-previous).
	 */
	const hold = holdPrevious(() => chat, (c) => c.ready);
	const shown = $derived(hold.value);
	const session = $derived(app.session(id));
	/** A terminal pane: the server's shell instead of a conversation */
	const term = $derived(app.terminal(id));
	const isTerm = $derived(isTerminalId(id));
	const restoring = $derived(!id && (!app.serverId || app.restoringPane));
	// Only a just-created chat is known empty before loading. Keep existing transcripts in their normal layout.
	const centered = $derived(!restoring && !isTerm && !needsCliChatUpdate(session) && (!id || Boolean(chat && (chat.ready || chat.awaitingFirstPrompt) && !chat.loadError && !chat.items.length && !chat.workdirChanges.length && !chat.settingsChanges.length && !chat.hasEarlier && !chat.running && !chat.compacting && !chat.retrying)));
	const activity = $derived(id && !isTerm ? activityOf(app, id) : "idle");
	// Opening a pane acknowledges done/failed. Keep the result in this header for the visit,
	// without keeping the session unread or masking the next run.
	let result = $state<"done" | "failed" | null>(null);
	$effect.pre(() => {
		if (!grouped) return;
		if (activity === "done" || activity === "failed") result = activity;
		else if (activity !== "idle" || id !== app.activeId) result = null;
	});
	const headerActivity = $derived(grouped && id === app.activeId && activity === "idle" && result ? result : activity);
	/** A label an extension put on this session. */
	const tag = $derived(id ? (peerLabel(session, extensions.labelOf(id))) : undefined);

	/** The title being renamed in place (double click on it, or "이름 바꾸기" in the menu). */
	const rename = new InlineRename();
	const titleNow = () => (term ? term.title : (session ? sessionTitle(session.title) : ""));
	/** A click in this pane makes F2 rename its own title here, even while a split tab is open (`rename-places`) */
	$effect(() =>
		registerRenamePlace({
			order: 3,
			zone: id ? `[data-pane="${id}"]` : undefined,
			open: () => (hasBar && id && focused && titleNow() ? { id, title: titleNow() } : null),
			start: (target, title) => rename.start(target, title),
		})
	);
	function commitRename() {
		const done = rename.commit();
		if (!done) return;
		void (app.terminal(done.id) ? app.renameTerminal(done.id, done.name) : app.rename(done.id, done.name));
	}

	/** The title bar and the empty space around a conversation share the same menu. */
	function paneMenu(pt: Point) {
		if (!id) return;
		const pane = id;
		const extra: MenuItem[] = grouped ? [
			{ icon: zoomed ? "shrink" : "expand", label: zoomed ? t("작게 보기") : t("크게 보기"), title: "", run: toggleZoom },
		] : [];
		const start = (tid: string, name: string) => hasBar ? rename.start(tid, name) : renameInHeader(tid, name);
		openContextMenu(pt, `pane:${pane}`, memberMenu(pane, titleNow(), start, extra));
		return closeContextMenu;
	}

	function spaceMenu(node: HTMLElement) {
		// Match the actual background, never an ancestor of selectable text, a field or another menu.
		return delegatePressMenu(node, (target) => {
			if (!id || !session || peek || conversation || shown.held || rename.is(id)) return;
			if (target !== node && !target.hasAttribute("data-pane-space")) return;
			const selection = getSelection();
			if (selection && !selection.isCollapsed && selection.containsNode(node, true)) return;
			return paneMenu;
		});
	}

	function focus() {
		if (grouped && id && id !== app.activeId) void app.openSession(id);
	}
	function focusPointer(e: PointerEvent) {
		if (mouseNavDirection(e.button)) return;
		focus();
	}
</script>

{#snippet zoomToggle()}
	<button
		bind:this={zoomButton}
		class="x tap"
		onpointerdown={(e) => e.stopPropagation()}
		onclick={toggleZoom}
		aria-label={zoomed ? t("작게 보기") : t("크게 보기")}
		data-tip={zoomed ? (full ? t("작게 보기") : t("작게 보기 (Esc)")) : t("크게 보기")}
	><Icon name={zoomed ? "shrink" : "expand"} /></button>
{/snippet}

<!-- Capture moves focus between panes; the background menu is a shortcut to existing commands. -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<section class="pane" use:spaceMenu data-part="pane" data-pane={id ?? undefined} class:grouped class:centered class:kb={viewport.keyboard} class:focused={grouped && focused} data-activity={grouped ? headerActivity : undefined} onpointerdowncapture={focusPointer} onfocusincapture={focus}>
	{#if results && showingResults}
		{#key results}<Lazy load={loadResults} target={results} onclose={() => (app.ui.resultsDialog = null)} />{/key}
	{/if}
	<!-- Zoomed: the strip carries the title; the path and shrink control move to the corner. -->
	{#if hasBar && id}
		<header
			class="bar"
			tabindex="-1"
			use:dragSource={{ id, menu: paneMenu, disabled: rename.is(id) }}
			onkeydown={(e) => {
				// F2 renames while the title bar has focus; the terminal and the input below keep F2 for themselves
				if (e.key !== RENAME_KEY || rename.is(id) || (e.target as Element).closest("input")) return;
				e.preventDefault();
				rename.start(id, titleNow());
			}}
			data-tip={rename.is(id) ? undefined : t("끌어서 다른 칸으로 옮기기 · 더블 클릭으로 전체 화면 전환")}
			ondblclick={(e) => {
				if ((e.target as HTMLElement).closest("button, input, .t")) return;
				if (group) app.toggleFull(group.id);
			}}
		>
			{#if isTerm}
				<span class="ticon"><Icon name="terminal" /></span>
			{:else}
				<AgentBadge {id} state={headerActivity} size={16} />
			{/if}
			{#if rename.is(id)}
				<InlineRenameField
					variant="bar"
					value={rename.draft}
					ariaLabel={t("이름 바꾸기")}
					oninput={(v) => (rename.draft = v)}
					oncommit={commitRename}
					oncancel={() => rename.cancel()}
					stopPointer
				/>
			{:else}
			<span class="tt">
				{#if term}
				<span class="t">{term.title}{#if app.terminalSupport}<span class="os mono">{platformName(app.terminalSupport.platform)}</span>{/if}</span>
				<span class="cwd mono" data-tip={term.cwd}>{term.cwd.split(/[\\/]/).slice(-2).join("/")}</span>
				{:else}
				{#snippet label()}{#if tag}<span class="who mono" data-tip={session?.name ? t("이 대화의 이름. 다른 대화에서 @{name}(으)로 부를 수 있습니다", { name: session.name }) : tag.title}>{tag.text}</span>{/if}{session ? sessionTitle(session.title) : t("대화")}{/snippet}
				<span class="t" use:marquee={`${tag?.text ?? ""}${session ? sessionTitle(session.title) : ""}`}><span class="track"><span class="mq">{@render label()}</span><span class="dup" aria-hidden="true">{@render label()}</span></span></span>
				{#if session}<span class="cwd mono" data-tip={workDir(session)}>{workDir(session).split(/[\\/]/).slice(-2).join("/")}</span>{/if}
				{/if}
			</span>
			{/if}
			<div class="tools">
				{@render zoomToggle()}
				<button class="x tap" onpointerdown={(e) => e.stopPropagation()} onclick={() => app.leaveGroup(id)} aria-label={t("그룹에서 빼기")} data-tip={t("그룹에서 빼기")}><Icon name="unlink" /></button>
				{#if isTerm}<button class="x tap" onpointerdown={(e) => e.stopPropagation()} onclick={() => app.closeTerminal(id)} aria-label={t("터미널 닫기")} data-tip={t("터미널 닫기 (셸 종료)")}><Icon name="x" /></button>{/if}
			</div>
		</header>
	{/if}

	{#if zoomed && !viewport.narrow && id}
		<!-- the title bar is hidden while zoomed: the path and the shrink button float in the pane's top-right corner -->
		{@const dir = term?.cwd ?? (session ? workDir(session) : "")}
		<div class="corner">
			{#if dir}<span class="cwd mono" data-tip={dir}>{dir.split(/[\\/]/).slice(-2).join("/")}</span>{/if}
			{@render zoomToggle()}
		</div>
	{/if}

	{#if restoring}
		<!-- Never bind the saved session's input to the session-less draft while its id is being resolved. -->
		<div class="gone" data-part="restoring-pane">
			{#if !app.serverId && app.servers.length}
				<Button size="sm" onclick={() => runAction("switchServer")}>{t("서버 전환")}</Button>
			{:else if app.net === "offline" || app.net === "unauthorized" || app.net === "incompatible"}
				<Button size="sm" onclick={() => app.newChat()}>{t("새 대화")}</Button>
			{:else}
				<span role="status">{t("불러오는 중…")}</span>
			{/if}
		</div>
	{:else if isTerm}
	<div class="body">
		<SessionToasts id={id!} />
		{#if term}
			{#key term.id}<Lazy load={loadTerminal} inline terminal={term} {focused} />{/key}
		{:else}
			<div class="gone">{t("터미널이 닫혔습니다")}</div>
		{/if}
	</div>
	{#if !peek}<DropLayer target={id!} />{/if}
	{:else if needsCliChatUpdate(session)}
		<div class="gone">{#if id}<SessionToasts {id} />{/if}{t("이 CLI 대화를 채팅으로 열려면 연결된 서버를 업데이트하세요.")}</div>
	{:else}
	{#if centered && app.prefs.seasonal}
		{#key id}
			<Dunes enter={!!id && !peek && !grouped && app.ui.enteringChat === id} reduced={app.prefs.isReducedMotion} />
		{/key}
	{/if}

	<ExtensionMount slot="pane.top" props={{ paneId: id }} />
	<div class="body" data-pane-space>
		{#if id}<SessionToasts {id} />{/if}
		{#if centered}
			<EmptyHero paneId={id} />
		{:else if shown.chat}
			{#key shown.chat.id}
				<div class="list" data-pane-space class:held={shown.held} inert={shown.held} aria-hidden={shown.held || undefined}>
					<Guard name="messages"><MessageList chat={shown.chat} held={shown.held} late={shown.late} /></Guard>
				</div>
			{/key}
		{/if}
		{#if shown.chat}
			<FindBar paneId={id} {focused} />
			<BtwPopover paneId={id} {focused} />
		{/if}
	</div>

	<ExtensionSlot slot="footer" />
	<ExtensionMount slot="pane.bottom" props={{ paneId: id }} />
	{#if !conversation && id && app.serverId && inWindow(app.serverId, id)}
		{@const route = { server: app.serverId, session: id }}
		<div class="detached-actions">
			<Button size="sm" onclick={() => void routeWindow("open", route)}>{t("세션 창으로 이동")}</Button>
			<Button size="sm" onclick={() => void routeWindow("dock", route)}>{t("메인 창으로 가져오기")}</Button>
		</div>
	{:else if isRetiredCli(session?.provider)}
		<div class="detached-actions">
			{t("이 CLI는 더 이상 지원하지 않습니다. 기존 대화는 읽을 수 있습니다.")}
			{#if id && chat?.running}<Button size="sm" disabled={chat.stopping} onclick={() => void app.abort(id)}>{t("중지")}</Button>{/if}
		</div>
	{:else}
	<Guard name="composer" shape="composer"><Composer {centered} /></Guard>
	<!-- covers the input and the stats line too, so a drop zone reaches the bottom edge of the pane -->
	{#if id && !peek}<DropLayer target={id} />{/if}
	{/if}
	{/if}
</section>

<style>
	.detached-actions { display: flex; flex-wrap: wrap; justify-content: center; gap: 8px; padding: 12px; }
	.pane {
		flex: 1;
		min-width: 0;
		min-height: 0;
		display: flex;
		flex-direction: column;
		position: relative;
		container-type: inline-size;
		isolation: isolate; /* the empty-state landscape sits at z-index -1 inside it: above the pane background, below the content */
		background: var(--bg);
	}
	.pane.grouped {
		border: 1px solid var(--border);
		border-radius: var(--radius-sm);
		overflow: hidden;
	}
	.pane.focused {
		border-color: var(--accent-hover);
	}
	.pane[data-activity="working"] .bar {
		--pane-activity: var(--working);
		background: var(--working-soft);
	}
	.pane[data-activity="asking"] .bar {
		--pane-activity: var(--warn);
		background: var(--warn-soft);
	}
	.pane[data-activity="done"] .bar {
		--pane-activity: var(--ok);
		background: var(--ok-soft);
	}
	.pane[data-activity="failed"] .bar {
		--pane-activity: var(--danger);
		background: var(--danger-soft);
	}
	.bar {
		flex: none;
		display: flex;
		align-items: center;
		gap: 8px;
		height: 37px; /* 36px content + bottom hairline */
		padding: 0 4px 0 12px;
		background: var(--bg-side);
		border-bottom: 1px solid var(--border);
		cursor: grab;
		user-select: none;
	}
	.bar:active {
		cursor: grabbing;
	}

	.tools {
		display: flex;
		gap: 4px;
	}
	/* Keep room for the title even when the last two folders have long names. */
	.tt {
		flex: 1;
		min-width: 0;
		display: flex;
		align-items: center;
		gap: 8px;
	}
	.tt .cwd {
		max-width: 36%;
	}
	@container (max-width: 360px) {
		.tt .cwd { display: none; }
	}
	.ticon {
		display: grid;
		place-items: center;
		width: 16px;
		height: 16px;
		color: var(--text-dim);
	}
	.ticon :global(svg) {
		width: 14px;
		height: 14px;
		stroke-width: 1.9;
	}
	.os {
		margin-left: 8px;
		font-size: var(--fs-2xs);
		font-weight: 500;
		color: var(--text-faint);
	}
	.gone {
		flex: 1;
		display: grid;
		place-items: center;
		color: var(--text-faint);
		font-size: var(--fs-sm);
	}
	.cwd {
		flex: 0 1 auto;
		min-width: 0;
		margin-left: auto;
		font-size: var(--fs-2xs);
		line-height: 16px;
		color: var(--text-dim);
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.t {
		flex: 0 1 auto;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-size: var(--fs-sm);
		line-height: 20px;
		font-weight: 500;
		color: var(--pane-activity, var(--text-dim));
	}
	.who {
		margin-right: 4px;
		font-size: var(--fs-2xs);
		font-weight: 700;
	}
	/* a title that does not fit flows by while the pane is focused, looping back to its start */
	.t .track {
		display: inline;
	}
	.t .dup {
		display: none;
	}
	@media (hover: hover) {
		.focused .t:global([data-over]) {
			text-overflow: clip;
			-webkit-mask-image: var(--mq-mask);
			mask-image: var(--mq-mask);
		}
		.focused .t:global([data-over]) .track {
			display: flex;
			width: max-content;
			animation: mq var(--mq-d, 8s) linear infinite;
		}
		.focused .t:global([data-over]) .mq,
		.focused .t:global([data-over]) .dup {
			display: block;
			flex: none;
			padding-right: 32px;
		}
	}
	@keyframes mq {
		from {
			translate: 0;
		}
		to {
			translate: -50%;
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.t:global([data-over]) .track {
			animation: none !important;
		}
	}
	.x {
		flex: none;
		display: grid;
		place-items: center;
		width: 28px;
		height: 28px;
		border-radius: var(--radius-xs);
		color: var(--text-dim);
	}
	.x:focus-visible,
	.bar:focus-visible {
		outline-offset: -2px;
	}
	.x:enabled:is(:active, :global([data-touch-press])) {
		background: var(--bg-press);
	}
	@media (hover: hover) {
		.x:hover {
			background: var(--bg-hover);
			color: var(--text);
		}
	}
	.x :global(svg) {
		width: 16px;
		height: 16px;
		stroke-width: 1.9;
	}
	.corner {
		position: absolute;
		top: 8px;
		right: 16px; /* clear of the message list's scrollbar */
		z-index: 5;
		display: flex;
		align-items: center;
		gap: 8px;
		max-width: calc(100% - 32px);
		padding-left: 8px;
		border-radius: var(--radius-sm);
		background: var(--bg-elev);
		border: 1px solid var(--border);
	}
	.corner .cwd {
		max-width: 240px;
	}
	.body {
		flex: 1;
		min-height: 0;
		display: flex;
		flex-direction: column;
		position: relative;
	}
	/* the list's own box, so the conversation kept during a switch can be dimmed as a whole (its fade and jump button too) */
	.list {
		flex: 1;
		min-height: 0;
		display: flex;
		flex-direction: column;
		position: relative;
	}
	.list.held {
		opacity: 0.5;
		transition: opacity var(--motion-fast) var(--ease-std);
	}
	/* Equal free space above the greeting and below the composer; keep pane chrome and session toasts at the top. */
	.pane.centered > .body { flex: 1 1 auto; justify-content: flex-end; }
	.pane.centered::after { content: ""; flex: 1 1 0; }
	/* A touch keyboard took the bottom half: the composer rests on it like in a chat and the greeting centres in what is left above, instead of the whole block sliding up. */
	.pane.centered.kb > .body { justify-content: center; }
	.pane.centered.kb::after { content: none; }
	@media (max-height: 480px) {
		.pane.centered:has(> :global(.has-attachments)) > .body { flex: 1 0 32px; }
	}
	@media (pointer: coarse) {
		.bar { height: 45px; /* 44px targets + hairline */ }
		.x { width: 36px; height: 36px; }
		.tools { gap: 8px; /* adjacent 44px tap targets meet but never overlap */ }
	}
</style>
