<script lang="ts">
	import { sessionTitle } from "../../../lib/session-title";
	import { extensions } from "../../../lib/extensions/host.svelte";
	import { ACTIVITY_ICON, ACTIVITY_LABEL, ACTIVITY_TONE, mostUrgent } from "../../../lib/activity";
	import { t } from "../../../lib/i18n";
	import { liveNext } from "../../../lib/minute-clock.svelte";
	import { tilde } from "../../../lib/format";
	import { workDir } from "../../../lib/nav";
	import { nestKey } from "../../../lib/sidebar-model";
	import { placeMark } from "../../../lib/projects";
	import { middleCut } from "../../../lib/fit-text";
	import { goalLabel, goalUsage } from "../../../lib/goals";
	import { parentLabel, peerLabel } from "../../../lib/peers";
	import type { DropOpts } from "../../../lib/dnd.svelte";
	import { getSidebarCtx, type SidebarNode } from "../../../lib/sidebar-ctx";
	import type { Session } from "../../../lib/types";
	import { app } from "../../../lib/store.svelte";
	import { sendLocked } from "../../../lib/composer/send-lock.svelte";
	import { hasDraft } from "../../../lib/composer/draft-state.svelte";
	import { workspaceViewer } from "../../../lib/workspace-viewer.svelte";
	import DraftMark from "../../ui/DraftMark.svelte";
	import Handle from "../../ui/Handle.svelte";
	import Icon from "../../ui/Icon.svelte";
	import PinMark from "../../ui/PinMark.svelte";
	import AgentBadge from "../AgentBadge.svelte";
	import RowTitle from "./RowTitle.svelte";
	import TabRow from "./TabRow.svelte";

	/** A conversation: a fixed status slot, an optional extension label and its title.
	 * `under`: listed under the one that made it, so it names the branch it works on instead of its maker. `kids`: the ones listed under it. */
	let { n, x, drop, member = false, under = false, kids = [] }: { n: SidebarNode; x: Session; drop: DropOpts; member?: boolean; under?: boolean; kids?: readonly Session[] } = $props();

	const sb = getSidebarCtx();
	const st = $derived(sb.stateOf(n, x));
	const label = $derived(peerLabel(x, extensions.labelOf(x.id)));
	/** the parent mark ("made by @parent") when another open session made this one (an agent's peer create, or a fork) */
	const parent = $derived(parentLabel(x, (id) => app.links[n.server.id]?.sessionById.get(id)));
	const moved = $derived(!!x.activeDir && x.activeDir !== x.cwd);
	const movedTip = $derived(moved ? t("작업 폴더: {path}", { path: placeMark(workDir(x), n.repos[workDir(x)], n.home).title }) : "");
	const place = $derived(under && !moved ? placeMark(workDir(x), n.repos[workDir(x)], n.home) : undefined);
	const from = $derived(under ? place : parent);
	const foldKey = $derived(kids.length ? nestKey(x.id) : undefined);
	const folded = $derived(!!foldKey && sb.isFolded(foldKey));
	const kidState = $derived(mostUrgent(kids.map((k) => sb.stateOf(n, k))));
	/** The conversation's goal: its mark is in the agent badge's corner (AgentBadge), which the pin gives up meanwhile. */
	const goal = $derived(app.goals.of(n.server.id, x.id));
	/** Unsent composer input in a conversation that is not the one on screen (the open one shows its own composer). */
	const active = $derived(!app.graphOpen && !workspaceViewer.activeFile && n.current && x.id === app.activeId);
	const locked = $derived(sendLocked(n.server.id, x.id));
	const drafting = $derived(!active && hasDraft(x.id, n.server.id));
	const tip = $derived([label?.title ?? "", sessionTitle(x.title), x.scheduled && !moved ? tilde(workDir(x), n.home) : "", st !== "idle" ? ACTIVITY_LABEL[st] : "", goal ? `${t("목표")} ${goalLabel(goal.status)} · ${goalUsage(goal)}` : "", parent?.title ?? (x.parentId ? t("분기된 대화") : ""), movedTip || place?.title || "", drafting ? t("작성 중") : "", locked ? t("입력창 잠김") : ""].filter(Boolean).join(" · "));
	/** Switched-on scheduled tasks of this conversation (kept current for every live server). */
	const sched = $derived(app.schedules.of(n.server.id, x.id));
	const schedTip = $derived(sched.next === null ? t("예약 {n}개", { n: sched.count }) : `${t("예약 {n}개", { n: sched.count })} · ${t("다음 실행 {when}", { when: liveNext(sched.next) })}`);
</script>

{#snippet body(pinned: boolean)}
	<span class="lead">
		{#if goal || pinned}
			<AgentBadge id={x.id} server={n.server.id} state={st} size={16} />
			{#if pinned && !goal}<PinMark tone={ACTIVITY_TONE[st]} />{/if}
		{:else if st !== "idle"}
			<span class="activity {ACTIVITY_TONE[st]}" role="img" aria-label={ACTIVITY_LABEL[st]}><Icon name={ACTIVITY_ICON[st]} /></span>
		{:else}
			<span class="sr-only">{ACTIVITY_LABEL.idle}</span>
			{#if active}<span class="current-dot" aria-hidden="true"></span>{/if}
		{/if}
	</span>
	<span class="copy" class:identified={!!label}>
		{#if label}<span class="handle"><Handle text={label.text} state={st} /></span>{/if}
		<span class="details">
			<span class="name"><RowTitle text={sessionTitle(x.title)} /></span>
			{#if from}<span class="from mono" class:place><Icon name={place?.icon ?? "fork"} /><span class="fn">{place ? middleCut(place.text, 9) : from.text}</span></span>{/if}
		</span>
	</span>
	{#if moved || drafting || locked || sched.count}<span class="marks">
		{#if moved}<span class="workdir" role="img" aria-label={movedTip} data-tip={movedTip}><Icon name="fork" /></span>{/if}
		{#if drafting}<span class="draft" role="img" aria-label={t("작성 중")} data-tip={t("작성 중")}><DraftMark /></span>{/if}
		{#if locked}<span class="lock" role="img" aria-label={t("입력창 잠김")} data-tip={t("입력창 잠김")}><Icon name="lock" /></span>{/if}
		{#if sched.count}<span class="clock" role="img" aria-label={schedTip} data-tip={schedTip}><Icon name="clock" /></span>{/if}
	</span>{/if}
	{#if folded}<span class="cbadge tint {ACTIVITY_TONE[kidState]}" data-tip={t("{n}개", { n: kids.length }) + (kidState !== "idle" ? ` · ${ACTIVITY_LABEL[kidState]}` : "")}>{kids.length}</span>{/if}
{/snippet}

<TabRow {n} {x} target={{ kind: "session", x }} {tip} {drop} {member} {under} {foldKey} holdsOpen={kids.some((k) => k.id === app.activeId)} {body} />

<style>
	/* Keep titles aligned as work starts and stops. Model identity stays on the tab. */
	.activity { display: grid; place-items: center; }
	.activity :global(svg) { width: 14px; height: 14px; stroke-width: 2; }
	.activity.info { color: var(--info); }
	.activity.warn { color: var(--warn); }
	.activity.ok { color: var(--ok); }
	.activity.danger { color: var(--danger); }
	.current-dot {
		width: 6px; /* optical centre inside the 16px status slot */
		height: 6px;
		border-radius: 50%;
		background: var(--text-dim);
	}
	/* After the title, which gives way first (it is the one that shrinks and gets the ellipsis). A 20px box like the "+" / "⋯" buttons, pulled
	   8px into the open button's padding so its glyph centres on the action column (x 256); on hover the "⋯" takes that column and the clock steps to the list button's (x 236). */
	.marks {
		display: flex;
		align-items: center;
		flex: none;
		margin-right: -8px; /* the open button's right padding: the last 20px box ends where the "⋯" button ends */
	}
	.marks > span {
		display: grid;
		place-items: center;
		flex: none;
		width: 20px;
		height: 20px;
	}
	.draft, .workdir {
		color: var(--text-dim);
	}
	.lock, .clock {
		color: var(--text-faint);
	}
	.marks :global(svg) {
		width: 14px;
		height: 14px;
		stroke-width: 2;
	}
	.marks:not(:last-child) {
		margin-right: 0;
	}
	/* Give fixed controls their columns first, then the handle. Only the remainder
	   can show metadata, even when a hover action or another mark appears. */
	.copy, .details, .name {
		display: flex;
		align-items: center;
		flex: 1;
		min-width: 0;
		gap: 4px;
	}
	.handle {
		display: flex;
		min-width: 0;
		max-width: var(--handle-max);
	}
	.handle :global(.who) {
		max-width: 100%;
	}
	/* The 4px metadata gap and both 8px end paddings are empty when only
	   the handle fits. Borrow them for its ink, not its layout: shorter
	   handles, metadata and the left edge stay put as actions appear. */
	.identified:last-child .handle :global(.who) {
		max-width: min(var(--handle-max), calc(100% + var(--row-end-room)));
	}
	.details {
		container: row-details / inline-size;
	}
	.name {
		container: row-title / inline-size;
	}
	@container row-title (width < 40px) {
		.identified .name :global(.title) { display: none; }
	}
	/* At maximum indentation the hover button can leave just 50px after the logo.
	   Keep the clock on its column but tighten neighbouring marks. */
	:global(.open):has(> .copy) {
		container: session-row / inline-size;
	}
	@container session-row (width < 104px) {
		.marks > span:not(:last-child) { width: 16px; }
		.identified:has(+ .marks > :nth-child(2)) { gap: 0; }
		.marks:has(> :nth-child(3)) .draft,
		.marks:not(:last-child) .draft:not(:only-child) { display: none; }
	}
	/* At 200% zoom a nested member can have just 54px for the logo, name and two marks.
	   Keep both marks, stacked within the touch row, rather than reducing the handle to a sliver. */
	@container session-row (width < 80px) {
		.marks { flex-direction: column; }
		.marks > span { height: 16px; }
	}
	/* If a clock would displace the name, use the empty first column before the fold
	   or branch. The row, not the size container, positions these marks. */
	@container sidebar-list (width < 196px) {
		:global(.item.tab) .marks {
			position: absolute;
			left: 0;
			margin: 0;
			flex-direction: column;
		}
		.marks > span { height: 16px; }
		/* Only borrow the 8px padding before the action. */
		.copy.identified .handle :global(.who) {
			max-width: min(var(--handle-max), calc(100% + 8px));
		}
	}
	/* Only reclaim the metadata gap when the remaining width cannot show a title. */
	@container session-row (width < 48px) {
		.identified { gap: 0; }
	}
	/* Inline rename owns the entire text area, even if the title was hidden. */
	.copy:has(:global(.inline-rename)) .handle,
	.copy:has(:global(.inline-rename)) .from {
		display: none;
	}
	.from {
		flex: 0 1 auto;
		min-width: 0;
		display: flex;
		align-items: center;
		gap: 4px;
		max-width: 72px; /* a long parent name never crowds out the conversation title */
		font-size: var(--fs-2xs);
		color: var(--text-faint);
		line-height: 16px; /* whole-pixel line box, centred on the title's like the handle (ui/Handle) */
	}
	/* Keep both ends of similar branches when the whole middle cut fits. */
	.from.place {
		max-width: 84px;
	}
	.from :global(svg) {
		flex: none;
		width: 12px;
		height: 12px;
		stroke-width: 2;
	}
	/* Leave space for a readable title before adding the parent or branch. The tooltip keeps both. */
	@container row-details (width < 128px) {
		.from { display: none; }
	}
	.fn {
		min-width: 0;
		overflow: hidden;
		white-space: nowrap;
		text-overflow: ellipsis;
	}
</style>
