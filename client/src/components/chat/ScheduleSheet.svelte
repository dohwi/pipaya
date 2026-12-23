<script lang="ts">
	import { onMount } from "svelte";
	import Button from "../ui/Button.svelte";
	import Segmented from "../ui/Segmented.svelte";
	import { modalLayer } from "../../lib/dialog";
	import { fmt } from "../../lib/format";
	import { localeTag, t } from "../../lib/i18n";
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

	const date = $derived(new Date(at));
	const pm = $derived(date.getHours() >= 12);
	const pad = (n: number) => String(n).padStart(2, "0");
	const quick = $derived(kind === "once" ? quickTimes(now) : quickEvery());
	const chosen = $derived(kind === "once" ? at : every);
	const wrongTime = $derived(kind === "once" ? (at <= now ? t("지난 시각은 고를 수 없습니다.") : null) : everyMinutesProblem(every));
	const problem = $derived(blocked ?? wrongTime);
	const empty = $derived(ask && !message.trim());
	const action = $derived(wrongTime ? t("예약하기") : kind === "once" ? t("{when}에 예약", { when: whenLabel(at, now) }) : t("{every} 반복", { every: cadence({ kind, everyMs: every * 60_000 }) }));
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

	/* ---------- room above the box ---------- */
	let sheet = $state<HTMLElement>();
	let room = $state<number>();
	/** The sheet scrolls inside what is free above the box, so its top never leaves the pane that clips it. */
	function measure() {
		const box = sheet?.offsetParent as HTMLElement | null;
		if (!box) return;
		const r = box.getBoundingClientRect();
		// the page header and tab strip lie over the pane, so clear them as well as whatever clips the pane
		let top = 0;
		for (const bar of document.querySelectorAll('[data-part="header"], [data-part="tabbar"]')) {
			const b = bar.getBoundingClientRect();
			if (b.height && b.bottom <= r.top && b.left < r.right && b.right > r.left) top = Math.max(top, b.bottom);
		}
		for (let el = box.parentElement; el; el = el.parentElement) if (getComputedStyle(el).overflowY !== "visible") top = Math.max(top, el.getBoundingClientRect().top);
		room = Math.max(120, Math.floor((r.top - top) / (r.width / box.offsetWidth || 1)) - 16);
	}
	onMount(() => {
		measure();
		const box = sheet?.offsetParent;
		const seen = new ResizeObserver(measure);
		if (box) seen.observe(box);
		if (box?.parentElement?.parentElement) seen.observe(box.parentElement.parentElement);
		addEventListener("resize", measure);
		const outside = (e: PointerEvent) => {
			if (!busy && e.target instanceof Node && !sheet?.contains(e.target)) onclose(message);
		};
		addEventListener("pointerdown", outside, true);
		const tick = setInterval(() => (now = Date.now()), 10_000);
		return () => {
			seen.disconnect();
			removeEventListener("resize", measure);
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
	style:max-height={room ? `${room}px` : undefined}
	use:modalLayer={{ onclose: () => onclose(message), dismissible: !busy }}
	in:surfaceIn={{ y: 8 }}
	out:surfaceOut={{ y: 8 }}
>
	<form class:clocked={clock && kind === "once"} onsubmit={submit}>
		<div class="head">
			<h2>{t("예약 전송")}</h2>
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
			<div class="row">
				<input class="field" type="date" aria-label={t("날짜")} value={toLocalInput(at).slice(0, 10)} min={toLocalInput(now).slice(0, 10)}
					onchange={(e) => { const next = withDate(at, e.currentTarget.value); if (next === null) settle(e, toLocalInput(at).slice(0, 10)); else { at = next; failed = null; } }} />
				<button type="button" class="field time" class:open={clock} aria-expanded={clock} onclick={() => { clock = !clock; hand = "hour"; }}>
					{fmt(localeTag(), { hour: "numeric", minute: "2-digit" }).format(at)}
				</button>
			</div>
			{#if clock}
				<div class="clock">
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
						<circle class="tip" cx={tip.x} cy={tip.y} r="18" />
						{#each { length: 12 } as _, i (i)}
							{@const m = mark(i)}
							<text x={m.x} y={m.y} class:on={hand === "hour" ? date.getHours() % 12 === i : date.getMinutes() === i * 5}>{hand === "hour" ? i || 12 : pad(i * 5)}</text>
						{/each}
					</svg>
				</div>
			{/if}
		{:else}
			<div class="row">
				{#each [{ id: "hours", value: Math.floor(every / 60), by: 60, unit: t("시간"), less: t("1시간 줄이기"), more: t("1시간 늘리기") }, { id: "minutes", value: every % 60, by: 5, unit: t("분"), less: t("5분 줄이기"), more: t("5분 늘리기") }] as s (s.id)}
					<div class="step">
						<button type="button" aria-label={s.less} onclick={() => pickQuick(stepEvery(every, -s.by))}>−</button>
						<label><input type="number" inputmode="numeric" min="0" data-every={s.id} aria-label={s.unit} value={s.value} onfocus={(e) => e.currentTarget.select()} onchange={typeEvery} />{s.unit}</label>
						<button type="button" aria-label={s.more} onclick={() => pickQuick(stepEvery(every, s.by))}>+</button>
					</div>
				{/each}
			</div>
		{/if}
		<div class="go"><Button type="submit" variant="primary" {busy} disabled={!!problem || empty}>{action}</Button></div>
		<p class="note" class:bad={!!(failed ?? problem)} role="status">{failed ?? problem ?? note}</p>
	</form>
</div>

<style>
	/* the composer's menus share this frame: its edges, corners and text line, 8px clear of the box */
	.sheet {
		position: absolute;
		inset-inline: -1px;
		bottom: calc(100% + 9px);
		overflow-y: auto;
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
		gap: 12px;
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
		border-color: var(--accent);
		font-weight: 600;
	}
	.row {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		gap: 8px;
	}
	.row .field { min-width: 0; }
	.time { text-align: left; }
	.time.open { border-color: var(--accent); }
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
		background: var(--bg-active);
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
		bottom: 12px;
		z-index: 1;
		display: grid;
	}
	.note {
		margin: 0;
		font-size: var(--fs-xs);
		line-height: 16px;
		color: var(--text-dim);
		text-align: center;
	}
	.note.bad { color: var(--danger); }
	/* phone: the clock takes the quick choices' place, its numbers beside the dial, so it fits above a centred new chat */
	@container (max-width: 559px) {
		.clocked { gap: 8px; }
		.clocked .quicks,
		.clocked .note:not(.bad) { display: none; }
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
