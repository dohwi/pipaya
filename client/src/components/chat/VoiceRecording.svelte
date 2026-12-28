<script lang="ts">
	import Icon from "../ui/Icon.svelte";
	import Spinner from "../ui/Spinner.svelte";
	import { t } from "../../lib/i18n";
	import { voice } from "../../lib/voice.svelte";
	import { formatTime } from "../../lib/voice";
	import { app } from "../../lib/store.svelte";

	/**
	 * The composer's toolbar row while it records or transcribes. It takes the place of the attach / model / send row and
	 * has the same height (4 + 38 + 8), so the box keeps the size it has when idle and the draft above it (read-only
	 * meanwhile) never moves: starting or stopping a recording changes one row, not the chat or the box.
	 *
	 * Recording:    [x cancel] ● Recording 0:04  [wave fills the rest]  [✓ finish]
	 * Transcribing: [x cancel] ◌ Transcribing 0:03
	 */
	let canvas = $state<HTMLCanvasElement | null>(null);
	const cancelLabel = $derived(voice.recording ? t("녹음 취소") : t("변환 취소"));
	const status = $derived(voice.transcribing ? t("변환 중") : voice.realtime ? t("실시간 받아쓰기") : t("녹음 중"));
	const BAR = 3; // px: bar width
	const PITCH = 7; // px between bar centres: a 3px bar and a 4px gap, so the bars read one by one, not as a stripe
	const SAMPLE_MS = 60; // one bar per 60ms: the wave crosses a 300px row in about 6s
	const reduced = $derived(app.prefs.isReducedMotion);

	function stop() {
		voice.stop();
	}
	function cancel() {
		voice.cancel();
	}
	function cancelTranscribe() {
		voice.cancelTranscribe();
	}

	/** Seconds since the transcription began: it can take a while on a long recording, so the wait has a clock. */
	let waited = $state(0);
	$effect(() => {
		if (!voice.transcribing) return;
		const update = () => (waited = performance.now() - voice.transcribeStartedAt);
		update();
		const timer = setInterval(update, 500);
		return () => clearInterval(timer);
	});

	// The wave is a level history: every SAMPLE_MS the microphone's loudness (RMS) joins on the right and the older ones
	// flow left, so it reads as "what you just said". Quiet is a line of dots, speech lifts the bars; the oldest fade out.
	// Under reduced motion the bars step instead of sliding.
	$effect(() => {
		if (!voice.recording || !canvas) return;
		const stream = voice.analyserStream();
		if (!stream) return;
		const context = new AudioContext();
		const node = context.createAnalyser();
		node.fftSize = 512;
		context.createMediaStreamSource(stream).connect(node);
		const data = new Uint8Array(node.fftSize);
		const history: number[] = [];
		let cur = 0;
		let frame: number;
		let last = performance.now();
		const draw = (now: number) => {
			const el = canvas;
			if (!el) return;
			frame = requestAnimationFrame(draw);
			const sample = reduced ? 250 : SAMPLE_MS;
			if (reduced && now - last < sample && history.length) return;
			const ratio = window.devicePixelRatio || 1;
			const w = el.clientWidth, h = el.clientHeight;
			const width = Math.round(w * ratio), height = Math.round(h * ratio);
			if (el.width !== width || el.height !== height) { el.width = width; el.height = height; }
			const g = el.getContext("2d");
			if (!g) return;
			node.getByteTimeDomainData(data);
			let sum = 0;
			for (const v of data) sum += ((v - 128) / 128) ** 2;
			// RMS, lifted (a laptop or phone microphone is quiet) and capped; fast attack, slower release
			const target = Math.min(1, Math.pow(Math.sqrt(sum / data.length) * 6, 0.7));
			cur += (target - cur) * (target > cur ? 0.6 : 0.2);
			const keep = Math.ceil(w / PITCH) + 2;
			// A background tab can resume minutes later. Never replay more than one visible width.
			if (now - last > keep * sample) last = now - keep * sample;
			while (now - last >= sample) { history.push(cur); last += sample; }
			while (history.length < keep) history.unshift(0);
			if (history.length > keep) history.splice(0, history.length - keep);
			const slide = reduced ? 0 : 1 - Math.min(1, (now - last) / sample); // 1 = the newest bar still to the right
			g.setTransform(ratio, 0, 0, ratio, 0, 0);
			g.clearRect(0, 0, w, h);
			g.strokeStyle = getComputedStyle(el).color;
			g.lineWidth = BAR;
			g.lineCap = "round"; // round caps turn the 3px bars into pills (and silence into dots)
			const reach = h / 2 - 2;
			for (let i = 0; i < history.length; i++) {
				const x = w - PITCH / 2 - (history.length - 1 - i) * PITCH + slide * PITCH;
				if (x < -BAR || x > w + BAR) continue;
				// Quiet samples form a faint baseline; on short waves only the oldest third fades.
				const level = history[i]!;
				const fade = Math.min(1, Math.max(0.2, x / Math.min(48, w / 3)));
				g.globalAlpha = fade * (0.25 + Math.min(0.75, level * 2));
				const half = 0.5 + level * (reach - 0.5);
				g.beginPath();
				g.moveTo(x, h / 2 - half);
				g.lineTo(x, h / 2 + half);
				g.stroke();
			}
			g.globalAlpha = 1;
		};
		frame = requestAnimationFrame(draw);
		return () => {
			cancelAnimationFrame(frame);
			void context.close();
		};
	});
</script>

<div class="rec-row" data-part="composer.recording" role="group" aria-label={t("음성 녹음")}>
	<button type="button" class="cancel tap" onclick={voice.recording ? cancel : cancelTranscribe} data-tip={cancelLabel} aria-label={cancelLabel}>
		<Icon name="x" />
		<span>{t("취소")}</span>
	</button>
	<span class="mark" aria-hidden="true">
		{#if voice.recording}<span class="dot"></span>{:else}<Spinner size={14} />{/if}
	</span>
	<span class="meta">
		<span class="label" class:waiting={voice.transcribing} role="status" data-tip={status}>{status}</span>
		<span class="time" role="timer" aria-label={voice.recording ? t("녹음 중 {time}", { time: formatTime(voice.elapsed) }) : undefined}>
			{formatTime(voice.recording ? voice.elapsed : waited)}
		</span>
	</span>
	{#if voice.recording}
		<canvas bind:this={canvas} class="wave" aria-hidden="true"></canvas>
		<button type="button" class="done tap" onclick={stop} data-tip={t("녹음 끝내기")} aria-label={t("녹음 끝내기")}>
			<Icon name="check" />
		</button>
	{/if}
</div>

<style>
	/* Match Composer's toolbar, including the text-line inset in narrow panes. */
	.rec-row {
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 4px 8px 8px calc(var(--composer-line) - 9px);
		min-width: 0;
		font-size: var(--fs-sm);
		line-height: 20px;
	}
	.mark {
		display: grid;
		place-items: center;
		width: 16px;
		flex: none;
		color: var(--info);
	}
	.dot {
		width: 8px;
		height: 8px;
		border-radius: 50%;
		background: var(--danger);
	}
	.meta {
		display: flex;
		align-items: baseline;
		gap: 8px;
		min-width: 0;
		white-space: nowrap;
	}
	.label {
		overflow: hidden;
		text-overflow: ellipsis;
		font-weight: 600;
		color: var(--text);
	}
	.waiting {
		color: var(--info);
	}
	.time {
		flex: none;
		font-variant-numeric: tabular-nums;
		color: var(--text-dim);
	}
	/* Give the clock and actions priority over the canvas's intrinsic width and long translations. */
	.wave {
		flex: 1;
		min-width: 32px;
		height: 28px;
		margin-inline: 4px;
		color: var(--info);
	}
	.cancel,
	.done {
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 4px;
		min-width: 38px;
		height: 38px;
		flex: none;
		border-radius: var(--radius-pill);
	}
	.cancel {
		padding: 0 8px;
		color: var(--text-dim);
	}
	.cancel :global(svg) {
		width: 18px;
		height: 18px;
	}
	.done {
		background: var(--ok);
		color: var(--ok-fg);
	}
	.done :global(svg) {
		width: 20px;
		height: 20px;
		stroke-width: 2.5;
	}
	@media (hover: hover) {
		.cancel:hover {
			background: var(--danger-soft);
			color: var(--danger);
		}
		.done:hover {
			background: color-mix(in srgb, var(--ok) 88%, var(--text));
		}
	}
	.cancel:is(:active, :global([data-touch-press])) {
		background: var(--danger-soft);
		color: var(--danger);
	}
	.done:is(:active, :global([data-touch-press])) {
		background: color-mix(in srgb, var(--ok) 76%, var(--text));
	}
	@container (max-width: 480px) {
		.rec-row {
			gap: 4px;
			padding: 4px 4px 4px calc(var(--composer-line) - 9px);
		}
	}
	@container (max-width: 360px) {
		.cancel span {
			display: none;
		}
	}
</style>
