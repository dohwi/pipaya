<script lang="ts">
	import { onMount } from "svelte";
	import Icon from "../ui/Icon.svelte";
	import Button from "../ui/Button.svelte";
	import Segmented from "../ui/Segmented.svelte";
	import { composerPopup } from "../../lib/composer/popup-anchor";
	import { modalLayer } from "../../lib/dialog";
	import { fmt } from "../../lib/format";
	import { localeTag, t, tc } from "../../lib/i18n";
	import { surfaceIn, surfaceOut } from "../../lib/motion";
	import { cadence, toLocalInput } from "../../lib/schedules";
	import { dialMark, everyMinutesProblem, hourOf, quickEvery, quickTimes, stepEvery, whenLabel, withClock, withDate } from "../../lib/schedule-send";
	import type { ScheduleInput } from "../../lib/types";

	/**
	 * "예약 전송": when to send what is in the composer, once or every so often. Opens above the composer box with its
	 * edges, corners and text line, like the box's menus. It only picks the time: the composer owns the message and makes
	 * the task (`onsubmit` answers with what went wrong, or null). `ask`: the input is empty, so the message is typed here.
	 */
	let { ask, newChat, blocked = null, onsubmit, onclose }: {
		ask: boolean;
		/** Sent to a chat made for it, not to an open one. */
		newChat: boolean;
		/** Why this draft cannot be scheduled (an attachment, a command). */
		blocked?: string | null;
		onsubmit: (time: Pick<ScheduleInput, "kind" | "runAt" | "everyMs">, message: string) => Promise<string | null>;
		/** `message`: what was typed here, so closing does not lose it. */
		onclose: (message: string) => void;
	} = $props();

	let now = $state(Date.now());
	let kind = $state<"once" | "interval">("once");
	let at = $state(quickTimes(Date.now())[1]!.value);
	let every = $state(60);
	let message = $state("");
	let clock = $state(false);
	/** The hand the dial moves. */
	let hand = $state<"hour" | "minute">("hour");
	let busy = $state(false);
	let failed = $state<string | null>(null);

	const uid = $props.id();
	const date = $derived(new Date(at));
	const pm = $derived(date.getHours() >= 12);
	const pad = (n: number) => String(n).padStart(2, "0");
	const quick = $derived(kind === "once" ? quickTimes(now) : quickEvery());
	const chosen = $derived(kind === "once" ? at : every);
	const wrongTime = $derived(kind === "once" ? (at <= now ? t("지난 시각은 고를 수 없습니다.") : null) : everyMinutesProblem(every));
	const problem = $derived(blocked ?? wrongTime);
	const empty = $derived(ask && !message.trim());
	const action = $derived(wrongTime ? t("예약하기") : kind === "once" ? t("{when}에 예약", { when: whenLabel(at, now) }) : t("{every} 반복", { every: cadence({ kind, everyMs: every * 60_000 }) }));
	// Display the device offset at the selected instant (a DST boundary can change it).
	const zone = $derived.by(() => {
		const instant = kind === "once" ? at : wrongTime ? now : now + every * 60_000;
		const local = fmt(localeTag(), { timeZoneName: "shortOffset" });
		return local.formatToParts(instant).find((p) => p.type === "timeZoneName")?.value ?? local.resolvedOptions().timeZone;
	});
	const note = $derived(
		empty ? t("보낼 메시지를 입력하세요")
		: kind === "interval" ? t("첫 실행: {when}", { when: whenLabel(now + every * 60_000, now) })
		: newChat ? t("예약 전용 대화를 새로 만들어 보냅니다")
		: t("그때 대화가 실행 중이거나 닫혀 있으면 건너뜁니다"));

	function pickQuick(value: number) {
		failed = null;
		if (kind === "once") at = value;
		else every = value;
	}
	function setClock(hour: number, minute: number) {
		failed = null;
		at = withClock(at, hour, minute);
	}
	function typed(e: Event, min: number, max: number, set: (n: number) => void) {
		const raw = (e.currentTarget as HTMLInputElement).value;
		const n = Number(raw);
		if (raw !== "" && Number.isInteger(n) && n >= min && n <= max) set(n);
	}
	/** A half-typed or refused number goes back to the time it stands for. */
	const settle = (e: Event, value: string) => ((e.currentTarget as HTMLInputElement).value = value);
	const part = (id: string) => Number((sheet?.querySelector<HTMLInputElement>(`[data-every="${id}"]`))?.value || 0);
	function typeEvery() {
		failed = null;
		every = part("hours") * 60 + part("minutes");
	}

	/* ---------- dial ---------- */
	const R = 82;
	const mark = (i: number) => ({ x: 108 + R * Math.sin((i * Math.PI) / 6), y: 108 - R * Math.cos((i * Math.PI) / 6) });
	const tip = $derived(mark(hand === "hour" ? date.getHours() % 12 : date.getMinutes() / 5));
	let dragging = false;
	function turn(e: PointerEvent) {
		const r = (e.currentTarget as Element).getBoundingClientRect();
		const m = dialMark(e.clientX - r.left - r.width / 2, e.clientY - r.top - r.height / 2);
		if (hand === "hour") setClock(hourOf(m, pm), date.getMinutes());
		else setClock(date.getHours(), m * 5);
	}
	function dialDown(e: PointerEvent) {
		if (e.button !== 0) return;
		e.preventDefault();
		dragging = true;
		(e.currentTarget as Element).setPointerCapture(e.pointerId);
		turn(e);
	}
	function dialUp() {
		if (dragging && hand === "hour") hand = "minute";
		dragging = false;
	}

	async function submit(e: Event) {
		e.preventDefault();
		now = Date.now();
		if (busy || problem || empty) return;
		busy = true;
		failed = null;
		try {
			failed = await onsubmit(kind === "once" ? { kind, runAt: at } : { kind, everyMs: every * 60_000 }, message);
		} finally {
			busy = false;
		}
	}

	let sheet = $state<HTMLElement>();
	onMount(() => {
		const outside = (e: PointerEvent) => {
			if (!busy && e.target instanceof Node && !sheet?.contains(e.target)) onclose(message);
		};
		addEventListener("pointerdown", outside, true);
		const tick = setInterval(() => (now = Date.now()), 10_000);
		return () => {
			removeEventListener("pointerdown", outside, true);
			clearInterval(tick);
		};
	});
</script>

<div
	bind:this={sheet}
	class="sheet"
	role="dialog"
	aria-modal="true"
	aria-label={t("예약 전송")}
	tabindex="-1"
	use:composerPopup={{ anchor: "bar", want: 0 }}
	use:modalLayer={{ onclose: () => onclose(message), dismissible: !busy }}
	in:surfaceIn={{ y: 8 }}
	out:surfaceOut={{ y: 8 }}
>
	<form class:clocked={clock && kind === "once"} onsubmit={submit}>
		<div class="head">
			<div class="heading">
				<h2>{t("예약 전송")}</h2>
				<span class="zone" data-tip={fmt(localeTag(), {}).resolvedOptions().timeZone}>{zone}</span>
			</div>
			<Segmented size="toolbar" full={false} label={t("반복")} value={kind} options={[{ id: "once", label: t("한 번") }, { id: "interval", label: t("반복") }]}
				onchange={(k) => { kind = k; failed = null; }} />
		</div>
		{#if ask}
			<textarea class="field msg" rows="2" bind:value={message} aria-label={t("보낼 메시지")} placeholder={t("보낼 메시지")}></textarea>
		{/if}
		<div class="quicks" role="group" aria-label={t("빠른 선택")}>
			{#each quick as q (q.label)}
				<button type="button" class="quick" aria-pressed={q.value === chosen} onclick={() => pickQuick(q.value)}>{q.label}</button>
			{/each}
		</div>
		{#if kind === "once"}
			<div class="row once">
				<input class="field" type="date" aria-label={t("날짜")} value={toLocalInput(at).slice(0, 10)} min={toLocalInput(now).slice(0, 10)}
					onchange={(e) => { const next = withDate(at, e.currentTarget.value); if (next === null) settle(e, toLocalInput(at).slice(0, 10)); else { at = next; failed = null; } }} />
				<button type="button" class="field time" class:open={clock} aria-expanded={clock} aria-controls={clock ? uid : undefined} onclick={() => { clock = !clock; hand = "hour"; }}>
					{fmt(localeTag(), { hour: "numeric", minute: "2-digit" }).format(at)}
					<Icon name={clock ? "chevron-down" : "chevron-right"} />
				</button>
			</div>
			{#if clock}
				<div class="clock" id={uid}>
					<div class="digits">
						<Segmented size="toolbar" full={false} label={t("오전 / 오후")} value={pm ? "pm" : "am"} options={[{ id: "am", label: t("오전") }, { id: "pm", label: t("오후") }]}
							onchange={(v) => setClock(hourOf(date.getHours(), v === "pm"), date.getMinutes())} />
						<span class="hm">
							<input class:on={hand === "hour"} type="number" inputmode="numeric" min="1" max="12" aria-label={t("시")} value={date.getHours() % 12 || 12}
								onfocus={(e) => { hand = "hour"; e.currentTarget.select(); }}
								oninput={(e) => typed(e, 1, 12, (n) => setClock(hourOf(n, pm), date.getMinutes()))}
								onblur={(e) => settle(e, String(date.getHours() % 12 || 12))} />:<input
								class:on={hand === "minute"} type="number" inputmode="numeric" min="0" max="59" aria-label={t("분")} value={pad(date.getMinutes())}
								onfocus={(e) => { hand = "minute"; e.currentTarget.select(); }}
								oninput={(e) => typed(e, 0, 59, (n) => setClock(date.getHours(), n))}
								onblur={(e) => settle(e, pad(date.getMinutes()))} />
						</span>
					</div>
					<!-- The two number fields above are the keyboard and screen reader way to the same time. -->
					<svg class="dial" viewBox="0 0 216 216" aria-hidden="true" onpointerdown={dialDown} onpointermove={(e) => dragging && turn(e)} onpointerup={dialUp} onpointercancel={() => (dragging = false)}>
						<circle class="face" cx="108" cy="108" r="107" />
						<line x1="108" y1="108" x2={tip.x} y2={tip.y} />
						<circle class="tip" cx="108" cy="108" r="3" />
						<!-- Between five-minute marks, keep the neighbouring labels readable. -->
						<circle class="tip" class:between={hand === "minute" && date.getMinutes() % 5 !== 0} cx={tip.x} cy={tip.y} r="18" />
						{#each { length: 12 } as _, i (i)}
							{@const m = mark(i)}
							<text x={m.x} y={m.y} class:on={hand === "hour" ? date.getHours() % 12 === i : date.getMinutes() === i * 5}>{hand === "hour" ? i || 12 : pad(i * 5)}</text>
						{/each}
					</svg>
				</div>
			{/if}
		{:else}
			<div class="row">
				{#each [{ id: "hours", value: Math.floor(every / 60), by: 60, unit: t("시간"), short: tc("duration", "시간"), less: t("1시간 줄이기"), more: t("1시간 늘리기") }, { id: "minutes", value: every % 60, by: 5, unit: t("분"), short: tc("duration", "분"), less: t("5분 줄이기"), more: t("5분 늘리기") }] as s (s.id)}
					<div class="step">
						<button type="button" aria-label={s.less} onclick={() => pickQuick(stepEvery(every, -s.by))}>−</button>
						<label><input type="number" inputmode="numeric" min="0" data-every={s.id} aria-label={s.unit} value={s.value} onfocus={(e) => e.currentTarget.select()} onchange={typeEvery} />{s.short}</label>
						<button type="button" aria-label={s.more} onclick={() => pickQuick(stepEvery(every, s.by))}>+</button>
					</div>
				{/each}
			</div>
		{/if}
		<p class="note" class:bad={!!(failed ?? problem)} role="status" id="{uid}-note">{failed ?? problem ?? note}</p>
		<div class="go"><Button type="submit" variant="primary" {busy} disabled={!!problem || empty} aria-describedby="{uid}-note">{action}</Button></div>
	</form>
</div>

<style>
	/* the composer's menus share this frame: its edges, corners and text line, 8px clear of the box */
	.sheet {
		position: absolute;
		inset-inline: -1px;
		bottom: calc(100% + 9px); /* 8px clear of the box's border, until `composerPopup` places it over the input */
		overflow-y: auto;
		scroll-padding-bottom: calc(var(--control-h) + 24px);
		overscroll-behavior: contain;
		container-type: inline-size;
		background: var(--bg-elev);
		border: 1px solid var(--border-strong);
		border-radius: var(--composer-radius, var(--radius));
		box-shadow: var(--shadow-overlay);
		z-index: var(--z-popover);
		text-align: left;
	}
	form {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: 12px;
		padding: 12px var(--composer-line, 16px);
	}
	.head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		flex-wrap: wrap;
		gap: 8px;
	}
	.heading {
		display: flex;
		align-items: baseline;
		flex-wrap: wrap;
		gap: 0 8px;
	}
	.zone {
		font-size: var(--fs-xs);
		line-height: 16px;
		color: var(--text-dim);
	}
	h2 {
		margin: 0;
		font-size: var(--fs-lg);
		font-weight: 600;
		line-height: 24px;
	}
	.msg { resize: none; }
	.quicks {
		display: grid;
		grid-template-columns: repeat(4, minmax(0, 1fr));
		gap: 8px;
	}
	.quick {
		min-height: 36px;
		padding: 0 4px;
		border: 1px solid transparent;
		border-radius: var(--radius-control);
		background: var(--bg-active);
		font-size: var(--fs-xs);
		line-height: 16px;
	}
	.quick[aria-pressed="true"] {
		border-color: var(--text-dim);
		background: var(--accent-soft);
		color: var(--text);
		font-weight: 600;
	}
	.row {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 8px;
	}
	.row .field { min-width: 0; }
	.once { grid-template-columns: minmax(148px, 1fr) minmax(0, 1fr); }
	.time {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 4px;
		white-space: nowrap;
	}
	.time :global(svg) { width: 14px; height: 14px; color: var(--text-dim); }
	.time.open { border-color: var(--text-dim); color: var(--text); }
	.clock {
		display: grid;
		justify-items: center;
		gap: 8px;
	}
	.digits {
		display: flex;
		align-items: center;
		justify-content: space-between;
		width: 100%;
	}
	.hm {
		display: flex;
		align-items: center;
		font-size: var(--fs-2xl, 24px);
		font-weight: 600;
		line-height: 36px;
	}
	input[type="number"] {
		appearance: textfield;
		-moz-appearance: textfield;
		border: 0;
		background: none;
		padding: 0;
		font-variant-numeric: tabular-nums;
	}
	input[type="number"]::-webkit-inner-spin-button { appearance: none; }
	.hm input {
		width: 44px;
		height: 36px;
		border-radius: var(--radius-control);
		color: var(--text-dim);
		font-weight: 600;
		text-align: center;
	}
	.hm input.on {
		background: var(--accent-soft);
		color: var(--text);
	}
	.dial {
		width: 176px;
		height: 176px;
		cursor: pointer;
		touch-action: none;
		user-select: none;
		-webkit-user-select: none;
	}
	.face {
		fill: var(--bg);
		stroke: var(--border);
	}
	.dial line {
		stroke: var(--accent);
		stroke-width: 2;
	}
	.tip { fill: var(--accent); }
	.dial .between { fill: var(--accent-soft); stroke: var(--accent); stroke-width: 2; }
	.dial text {
		fill: var(--text);
		font-size: 15px;
		text-anchor: middle;
		dominant-baseline: central;
	}
	.dial text.on {
		fill: var(--accent-fg);
		font-weight: 600;
	}
	.step {
		display: flex;
		align-items: center;
		height: var(--control-h);
		border: 1px solid var(--border-strong);
		border-radius: var(--radius-control);
	}
	.step button {
		flex: none;
		align-self: stretch;
		width: 40px;
		font-size: var(--fs-lg);
		color: var(--text-dim);
	}
	.step label {
		flex: 1;
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 4px;
		min-width: 0;
		font-size: var(--fs-sm);
		color: var(--text-dim);
	}
	.step input {
		width: 32px;
		height: 32px;
		color: var(--text);
		font-size: var(--fs-lg);
		font-weight: 600;
		text-align: right;
	}
	/* stays in reach when a low window makes the sheet scroll */
	.go {
		position: sticky;
		bottom: 0;
		background: var(--bg-elev);
		z-index: 1;
		display: grid;
	}
	.go :global(.btn) {
		min-width: 0;
		height: auto;
		min-height: var(--control-h);
		white-space: normal;
		overflow-wrap: anywhere;
	}
	.note {
		margin: 0;
		font-size: var(--fs-xs);
		line-height: 16px;
		color: var(--text-dim);
		text-align: center;
		overflow-wrap: anywhere;
	}
	.note.bad { color: var(--danger); }
	@media (pointer: coarse) {
		.sheet :global(.seg.toolbar > button) { height: 38px; }
		.quick { min-height: 40px; }
	}
	@container (max-width: 340px) {
		.heading { flex-direction: column; }
		.step button { width: 32px; }
		.step label { font-size: var(--fs-xs); }
	}
	@container (max-width: 380px) or (560px <= width <= 720px) {
		.row .field { padding-inline: 8px; }
	}
	/* Two columns leave less than a phone's width for the date and time here. */
	@container (560px <= width <= 600px) {
		.clocked .once { grid-template-columns: 1fr; }
	}
	/* phone: the clock takes the quick choices' place, its numbers beside the dial, so it fits above a centred new chat */
	@container (max-width: 559px) {
		.clocked { gap: 8px; }
		.clocked .quicks { display: none; }
		.clocked .clock {
			grid-template-columns: minmax(0, 1fr) auto;
			align-items: center;
		}
		.clocked .digits {
			flex-direction: column;
			justify-content: center;
			gap: 12px;
		}
		.clocked .dial {
			width: 148px;
			height: 148px;
		}
	}
	@container (max-width: 300px) {
		.clocked .dial { width: 136px; height: 136px; }
		.row .time { gap: 0; padding-inline: 4px; }
	}
	/* wide: the clock opens beside the fields instead of pushing them up */
	@container (min-width: 560px) {
		.clocked {
			grid-template-columns: repeat(2, minmax(0, 1fr));
			column-gap: 16px;
			align-content: start;
		}
		.clocked > * { grid-column: 1; }
		.clocked > .head,
		.clocked > .msg { grid-column: 1 / -1; }
		.clocked .quicks { grid-template-columns: repeat(2, minmax(0, 1fr)); }
		.clocked > .clock {
			grid-column: 2;
			grid-row: 2 / span 4;
		}
		.clocked > .msg ~ .clock { grid-row: 3 / span 4; }
	}
</style>
