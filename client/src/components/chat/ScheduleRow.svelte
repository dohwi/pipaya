<script lang="ts">
	import Badge from "../ui/Badge.svelte";
	import ConfirmDialog from "../ui/ConfirmDialog.svelte";
	import Icon from "../ui/Icon.svelte";
	import { errorText } from "../../lib/api";
	import { fullTime } from "../../lib/format";
	import { t, tc } from "../../lib/i18n";
	import { QUEUE_BADGE_W } from "../../lib/queue";
	import { cadence, labelOf, lastRunTone, resultOf, splitEvery } from "../../lib/schedules";
	import { liveNext } from "../../lib/minute-clock.svelte";
	import { app } from "../../lib/store.svelte";
	import type { Schedule } from "../../lib/types";

	/**
	 * One scheduled task as a row of the queue above the input (QueuedList puts these after the waiting messages).
	 * Only switched-on tasks are listed. The row opens the task in Settings > Scheduled tasks; ✕ asks whether to pause it
	 * (it leaves the queue and stays in Settings, off) or delete it. `n`: its place among the conversation's tasks, soonest first; null when alone.
	 * `blocked`: the press was a drag of the list, not a click.
	 */
	let { s, n, serverId, sessionId, blocked = () => false }: { s: Schedule; n: number | null; serverId: string; sessionId: string; blocked?: () => boolean } = $props();

	const tone = $derived(lastRunTone(s));
	const result = $derived(resultOf(s));
	// On narrow panes the repeat icon carries “every”; keep the actual interval beside it.
	const interval = $derived.by(() => {
		if (s.kind !== "interval" || !s.everyMs) return null;
		const { amount, unit } = splitEvery(s.everyMs);
		if (unit === "day") return tc("duration", "{n}일", { n: amount });
		if (unit === "hour") return t("{h}시간", { h: amount });
		if (amount > 60) return t("{h}시간 {m}분", { h: Math.floor(amount / 60), m: amount % 60 });
		return t("{m}분", { m: amount });
	});
	let asking = $state(false);
	let busy = $state(false);

	async function run(fn: () => Promise<void>) {
		if (busy) return;
		busy = true;
		try {
			await fn();
		} catch (e) {
			app.toast(errorText(e), "error", sessionId);
		} finally {
			busy = false;
		}
	}
	function pause() {
		asking = false;
		const api = app.api;
		if (!api) return;
		const scheduleId = s.id;
		const name = labelOf(s, 40);
		const targetServer = serverId;
		const targetSession = sessionId;
		void run(async () => {
			app.schedules.patch(targetServer, scheduleId, await api.patchSchedule(scheduleId, { enabled: false }));
			app.toast(t("‘{name}’ 예약을 일시정지했습니다", { name }), "ok", targetSession, {
				label: t("다시 켜기"),
				run: () => {
					const linkApi = app.links[targetServer]?.api;
					if (!linkApi) return;
					void linkApi
						.patchSchedule(scheduleId, { enabled: true })
						.then((next) => app.schedules.patch(targetServer, scheduleId, next))
						.catch((e) => app.toast(errorText(e), "error", targetSession));
				},
			});
		});
	}
	function remove() {
		asking = false;
		const api = app.api;
		if (!api) return;
		const name = labelOf(s, 40);
		const id = s.id;
		void run(async () => {
			await api.deleteSchedule(id);
			app.schedules.patch(serverId, id, null);
			app.toast(t("‘{name}’ 작업을 지웠습니다", { name }), "ok", sessionId);
		});
	}
	const tip = $derived(
		[labelOf(s, 200), cadence(s), s.nextRunAt ? t("다음 실행 {when}", { when: fullTime(s.nextRunAt) }) : null, result?.label].filter(Boolean).join(" · "),
	);
</script>

<button type="button" class="so wide" onclick={() => { if (!blocked()) app.openScheduleEdit(s.id); }} data-tip={tip} aria-label={tip}>
	{#if n === null}
		<span class="single"><Icon name={interval ? "retry" : "clock"} /></span>
	{:else}
		<span class="sb" style:--queue-badge="{QUEUE_BADGE_W}px"><Badge size="sm" mono><span class="in"><Icon name={interval ? "retry" : "clock"} /><span class="n">{n}</span></span></Badge></span>
	{/if}
	<span class="name">{labelOf(s)}</span>
	<span class="cad" class:repeats={!!interval}>{cadence(s)}</span>
	{#if interval}<span class="short">{interval}</span>{/if}
	{#if tone}
		<span class="result {tone}"><Icon name={tone === "danger" ? "alert-circle" : "alert"} /><span>{result?.label}</span></span>
	{/if}
	{#if s.nextRunAt}<time class="when" datetime={new Date(s.nextRunAt).toISOString()}>{liveNext(s.nextRunAt)}</time>{/if}
</button>
<button type="button" class="sx" onclick={() => (asking = true)} disabled={busy} aria-label={t("{name} 멈추기", { name: labelOf(s) })} data-tip={t("일시정지 또는 삭제")}><Icon name="x" /></button>

{#if asking}
	<ConfirmDialog
		id="schedule-pause"
		icon="clock"
		tone="neutral"
		title={t("‘{name}’ 예약을 멈출까요?", { name: labelOf(s, 40) })}
		description={t("일시정지하면 대기열에서 빠지고, 설정 › 예약 작업에 꺼진 채로 남아 다시 켤 수 있습니다. 삭제는 되돌릴 수 없습니다.")}
		oncancel={() => (asking = false)}
		actions={[
			{ label: t("일시정지"), variant: "primary", onclick: pause },
			{ label: t("삭제"), variant: "ghost", destructive: true, onclick: remove },
			{ label: t("취소"), variant: "ghost", onclick: () => (asking = false) },
		]}
	/>
{/if}

<style>
	/* The badge and the text are one button, like a queue row (QueuedList .qo): no box, hover brightens the name. */
	.so {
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
	.so:is(:active, :global([data-touch-press])) .name {
		color: var(--text);
		text-decoration: underline;
		text-underline-offset: 3px;
	}
	@media (hover: hover) {
		.so:hover .name {
			color: var(--text);
		}
	}
	.single {
		display: inline-flex;
		color: var(--text-dim);
	}
	.single :global(svg) {
		width: 16px;
		height: 16px;
	}
	.sb {
		display: inline-flex;
		flex: none;
		min-width: var(--queue-badge);
	}
	.sb :global(.badge) { flex: 1; }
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
	.n {
		font-variant-numeric: tabular-nums;
	}
	.name {
		flex: 1;
		min-width: 16%;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.cad, .short, .when, .result {
		white-space: nowrap;
		font-variant-numeric: tabular-nums;
	}
	.cad, .short {
		color: var(--text-faint);
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.when {
		color: var(--text);
		font-weight: 500;
		flex-shrink: 0;
		max-width: 48%;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.result {
		display: inline-flex;
		align-items: center;
		gap: 4px;
	}
	.result :global(svg) { width: 14px; height: 14px; }
	.result.warn { color: var(--warn); }
	.result.danger { color: var(--danger); }
	.short { display: none; }
	@container (max-width: 560px) {
		.result span, .repeats { display: none; }
		.short { display: inline; }
		.so { gap: 4px; }
		.sb, .single { margin-right: 4px; }
	}
	/* Keep both the title and the time on a 320px phone, even for “tomorrow 9:00 AM”. */
	@container (max-width: 360px) {
		.sb { min-width: 0; margin-right: 0; }
		.sb :global(.badge) { padding-inline: 4px; }
		.in { gap: 0; padding-inline: 0; }
		.cad, .short, .when { font-size: var(--fs-2xs); font-variant-numeric: normal; }
	}
	/* the same 22px ✕ as a queue row (QueuedList .qx) */
	.sx {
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
		.sx:hover:not(:disabled) {
			color: var(--text);
			background: var(--bg-hover);
		}
	}
	.sx :global(svg) {
		width: 14px;
		height: 14px;
		stroke-width: 2;
	}
	/* a finger needs more than 22px, as a queue row's ✕: 40 × 26 without overlapping the next row */
	@media (pointer: coarse) {
		.sx {
			position: relative;
		}
		.sx::after {
			content: "";
			position: absolute;
			inset: -2px -9px; /* 22 + 4 = 26 high, 22 + 18 = 40 wide */
		}
		/* the list's last row: the box stops at the row, or the list scrolls by 2px (as in QueuedList) */
		:global(li:last-child) > .sx::after {
			bottom: 0;
		}
	}
</style>
