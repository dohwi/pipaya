<script lang="ts">
	import Badge from "../ui/Badge.svelte";
	import ConfirmDialog from "../ui/ConfirmDialog.svelte";
	import Icon from "../ui/Icon.svelte";
	import { errorText } from "../../lib/api";
	import { t, tc } from "../../lib/i18n";
	import { compact } from "../../lib/format";
	import { QUEUE_BADGE_W } from "../../lib/queue";
	import { goalLabel, goalLevel, goalTone, goalUsage, readGoal, sameGoal } from "../../lib/goals";
	import { app } from "../../lib/store.svelte";
	import type { Goal } from "../../lib/types";

	/**
	 * The conversation's goal as the first row of the queue above the input (QueuedList): what the next turn will work on
	 * by itself, so it sits with the messages that wait for it. The row opens the goal dialog; ✕ asks whether to pause it
	 * (it stays, and /goal resume or the dialog starts it again) or clear it, like a scheduled task's ✕ (ScheduleRow).
	 * `blocked`: the press was a drag of the list, not a click.
	 */
	let { g, serverId, sessionId, blocked = () => false }: { g: Goal; serverId: string; sessionId: string; blocked?: () => boolean } = $props();

	const level = $derived(g.status === "complete" ? "" : goalLevel(g));
	let asking = $state.raw<{ goal: Goal; server: string } | null>(null);
	let busy = $state(false);
	const status = $derived(g.status === "paused" ? tc("state", "일시정지") : goalLabel(g.status));
	const usage = $derived(g.tokenBudget ? goalUsage(g) : t("{n} 토큰", { n: compact(g.tokensUsed) }));
	const tip = $derived([t("목표"), g.objective, status, goalUsage(g)].join(" · "));

	async function change(action: "pause" | "clear" | "resume", target = asking) {
		if (busy || !target) return;
		asking = null;
		const { server, goal } = target;
		const id = goal.sessionId;
		const api = app.links[server]?.api;
		if (!api) return;
		busy = true;
		try {
			const latest = await readGoal(api, id);
			if (app.links[server]?.api !== api) return;
			if (!sameGoal(goal, app.goals.of(server, id))) throw new Error(t("목표가 바뀌었습니다. 다시 확인하세요."));
			app.goals.patch(server, id, latest);
			if (!sameGoal(goal, latest)) throw new Error(t("목표가 바뀌었습니다. 다시 확인하세요."));
			if (action === "clear") {
				await api.deleteGoal(id);
				app.goals.patch(server, id, null);
				app.toast(t("목표를 지웠습니다"), "ok", id);
				return;
			}
			const saved = await api.patchGoal(id, { status: action === "pause" ? "paused" : "active" });
			app.goals.patch(server, id, saved);
			if (action === "pause") app.toast(t("목표를 일시정지했습니다. /goal resume으로 이어 갑니다"), "ok", id, {
				label: t("재개"),
				run: () => void change("resume", { server, goal: saved }),
			});
		} catch (e) {
			app.toast(errorText(e), "error", id);
		} finally {
			busy = false;
		}
	}
</script>

<button type="button" class="go wide" onclick={() => { if (!blocked()) app.openGoal(sessionId); }} data-tip={tip} aria-label={tip}>
	<span class="gb"><Badge size="sm" tone={goalTone(g.status)} minWidth={QUEUE_BADGE_W}><span class="in"><Icon name="target" />{status}</span></Badge></span>
	<span class="obj">{g.objective}</span>
	<span class="use {level}">{usage}</span>
</button>
<button type="button" class="gx" onclick={() => (asking = { goal: g, server: serverId })} disabled={busy} aria-label={g.status === "active" ? t("목표 멈추기") : t("목표 지우기")} data-tip={g.status === "active" ? t("일시정지 또는 지우기") : t("목표 지우기")}><Icon name="x" /></button>

{#if asking}
	<ConfirmDialog
		id="goal-stop"
		icon="target"
		tone="neutral"
		title={g.status === "active" ? t("목표를 멈출까요?") : t("목표를 지울까요?")}
		description={g.status === "active"
			? t("일시정지하면 지금 턴이 끝난 뒤 이어서 진행하지 않고, 목표는 대기열에 남습니다. 지우면 진행 기록도 함께 사라집니다.")
			: t("지우면 목표와 진행 기록이 사라집니다.")}
		oncancel={() => (asking = null)}
		actions={[
			...(g.status === "active" ? [{ label: t("일시정지"), variant: "primary" as const, onclick: () => void change("pause") }] : []),
			{ label: t("지우기"), variant: "ghost", destructive: true, onclick: () => void change("clear") },
			{ label: t("취소"), variant: "ghost", onclick: () => (asking = null), focus: g.status !== "active" },
		]}
	/>
{/if}

<style>
	/* The same row as a queued message or a scheduled task (QueuedList .qo, ScheduleRow .so): badge + one cut line, no box. */
	.go {
		flex: 1;
		min-width: 0;
		display: flex;
		align-items: center;
		gap: 8px;
		text-align: left;
		color: inherit;
		font-size: inherit;
		line-height: 22px; /* the 22px row of the ✕ beside it (ROW in QueuedList) */
		border-radius: var(--radius-xs);
		--row-press: transparent;
	}
	.go:is(:active, :global([data-touch-press])) .obj {
		color: var(--text);
		text-decoration: underline;
		text-underline-offset: 3px;
	}
	@media (hover: hover) {
		.go:hover .obj {
			color: var(--text);
		}
	}
	.gb {
		display: inline-flex;
		flex: none;
	}
	.in {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		padding: 0 1px;
	}
	/* as QueueBadge: the badge's 1px bottom padding is given back to the icon so it sits on the pill's centre */
	.in :global(svg) {
		width: 12px;
		height: 12px;
		margin-bottom: -1px;
		stroke-width: 2.2;
	}
	.obj {
		flex: 1;
		min-width: 0;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.use.warn {
		color: var(--warn);
	}
	.use.danger {
		color: var(--danger);
	}
	.use {
		max-width: 45%;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
		font-variant-numeric: tabular-nums;
	}
	/* the same 22px ✕ as a queue row (QueuedList .qx) */
	.gx {
		flex: none;
		display: grid;
		place-items: center;
		width: 22px;
		height: 22px;
		margin-left: auto;
		margin-right: -4px; /* 22px button, 14px glyph: the glyph's right end (not the button) sits on the 16px text line */
		border-radius: var(--radius-xs);
		color: var(--text-faint);
		cursor: pointer;
	}
	@media (hover: hover) {
		.gx:hover:not(:disabled) {
			color: var(--text);
			background: var(--bg-hover);
		}
	}
	.gx :global(svg) {
		width: 14px;
		height: 14px;
		stroke-width: 2;
	}
	/* a finger needs more than 22px, as a queue row's ✕: 40 × 26 without overlapping the next row */
	@media (pointer: coarse) {
		.gx {
			position: relative;
		}
		.gx::after {
			content: "";
			position: absolute;
			inset: -2px -9px; /* 22 + 4 = 26 high, 22 + 18 = 40 wide */
		}
		:global(li:last-child) > .gx::after {
			bottom: 0;
		}
	}
</style>
