<script lang="ts">
	import { sessionTitle } from "../../../lib/session-title";
	import { extensions } from "../../../lib/extensions/host.svelte";
	import { ACTIVITY_LABEL, ACTIVITY_TONE } from "../../../lib/activity";
	import { t } from "../../../lib/i18n";
	import { liveNext } from "../../../lib/minute-clock.svelte";
	import { tilde } from "../../../lib/format";
	import { workDir } from "../../../lib/nav";
	import { goalLabel, goalUsage } from "../../../lib/goals";
	import { parentLabel, peerLabel } from "../../../lib/peers";
	import type { DropOpts } from "../../../lib/dnd.svelte";
	import { getSidebarCtx, type SidebarNode } from "../../../lib/sidebar-ctx";
	import type { Session } from "../../../lib/types";
	import { app } from "../../../lib/store.svelte";
	import { hasDraft } from "../../../lib/composer/draft-state.svelte";
	import { workspaceViewer } from "../../../lib/workspace-viewer.svelte";
	import DraftMark from "../../ui/DraftMark.svelte";
	import Handle from "../../ui/Handle.svelte";
	import Icon from "../../ui/Icon.svelte";
	import PinMark from "../../ui/PinMark.svelte";
	import AgentBadge from "../AgentBadge.svelte";
	import RowTitle from "./RowTitle.svelte";
	import TabRow from "./TabRow.svelte";

	/** A conversation: the model's logo (it takes the state colour and a dot while working, asking, done or failed), an extension's label, its title. */
	let { n, x, drop, member = false }: { n: SidebarNode; x: Session; drop: DropOpts; member?: boolean } = $props();

	const sb = getSidebarCtx();
	const st = $derived(sb.stateOf(n, x));
	const label = $derived(peerLabel(x) ?? extensions.labelOf(x.id));
	/** the parent mark ("made by @parent") when another open session made this one (an agent's peer create, or a fork) */
	const parent = $derived(parentLabel(x, (id) => app.links[n.server.id]?.sessionById.get(id)));
	/** The conversation's goal: its mark is in the agent badge's corner (AgentBadge), which the pin gives up meanwhile. */
	const goal = $derived(app.goals.of(n.server.id, x.id));
	/** Unsent composer input in a conversation that is not the one on screen (the open one shows its own composer). */
	const active = $derived(!app.graphOpen && !workspaceViewer.activeFile && n.current && x.id === app.activeId);
	const drafting = $derived(!active && hasDraft(x.id, n.server.id));
	const tip = $derived([label?.title ?? "", sessionTitle(x.title), x.scheduled ? tilde(workDir(x), n.home) : "", st !== "idle" ? ACTIVITY_LABEL[st] : "", goal ? `${t("목표")} ${goalLabel(goal.status)} · ${goalUsage(goal)}` : "", parent?.title ?? (x.parentId ? t("분기된 대화") : ""), drafting ? t("작성 중") : ""].filter(Boolean).join(" · "));
	/** Switched-on scheduled tasks of this conversation (kept current for every live server). */
	const sched = $derived(app.schedules.of(n.server.id, x.id));
	const schedTip = $derived(sched.next === null ? t("예약 {n}개", { n: sched.count }) : `${t("예약 {n}개", { n: sched.count })} · ${t("다음 실행 {when}", { when: liveNext(sched.next) })}`);
</script>

{#snippet body(pinned: boolean)}
	<span class="lead"><AgentBadge id={x.id} server={n.server.id} state={st} size={16} />{#if pinned && !goal}<PinMark tone={ACTIVITY_TONE[st]} />{/if}</span>
	{#if label}<Handle text={label.text} state={st} />{/if}
	<RowTitle text={sessionTitle(x.title)} />
	{#if parent}<span class="from mono"><Icon name="fork" /><span class="fn">{parent.text}</span></span>{/if}
	{#if drafting || sched.count}<span class="marks">
		{#if drafting}<span class="draft" role="img" aria-label={t("작성 중")} title={t("작성 중")}><DraftMark /></span>{/if}
		{#if sched.count}<span class="clock" role="img" aria-label={schedTip} title={schedTip}><Icon name="clock" /></span>{/if}
	</span>{/if}
{/snippet}

<TabRow {n} {x} target={{ kind: "session", x }} {tip} {drop} {member} {body} />

<style>
	/* After the title, which gives way first (it is the one that shrinks and gets the ellipsis). A 20px box like the "+" / "⋯" buttons, pulled
	   8px into the open button's padding so its glyph centres on the action column (x 256); on hover the "⋯" takes that column and the clock steps to the list button's (x 236). */
	.marks {
		display: flex;
		align-items: center;
		flex: none;
		margin-right: -8px; /* the open button's right padding: the last 20px box ends where the "⋯" button ends */
	}
	.draft,
	.clock {
		display: grid;
		place-items: center;
		flex: none;
		width: 20px;
		height: 20px;
	}
	.draft {
		color: var(--text-dim);
	}
	.clock {
		color: var(--text-faint);
	}
	.draft :global(svg),
	.clock :global(svg) {
		width: 14px;
		height: 14px;
		stroke-width: 2;
	}
	/* the parent mark (fork icon + "@parent", like "forked from") after the title: gives way to it only when the row is narrow (the title shrinks first) */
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
</style>
