<script lang="ts">
	import Icon from "../ui/Icon.svelte";
	import Spinner from "../ui/Spinner.svelte";
	import { FAILURE_TEXT, failureTone } from "../../lib/voice";
	import { t } from "../../lib/i18n";
	import { app } from "../../lib/store.svelte";
	import { pressMic, voice } from "../../lib/voice.svelte";
	import { composerBinding } from "../../lib/composer/input-keys";
	import { keyCount, shortcutTitle } from "../../lib/keys";
	import { hintOnce } from "../../lib/touch-hints";

	/**
	 * Keep the mic in place when unavailable, without recording handlers or a setup badge.
	 * While recording, the whole input becomes the recording surface (`VoiceRecording`); other panes keep an idle mic and cannot stop it.
	 *
	 * Press: recording starts as the button goes down. A tap keeps it going until the next tap; a longer press records
	 * while held and stops when let go (the same "both" behaviour as the shortcut, `PressToTalk`). The lift is read on the
	 * window (`pressMic`), since the button is replaced by the recording row the moment recording starts.
	 */
	/** The composer this button belongs to; "" on the new-chat screen, where the transcript goes to the open pane. */
	let { paneId, nativeDraft }: { paneId: string; nativeDraft: boolean } = $props();
	const voiceKey = $derived.by(() => {
		const combo = app.prefs.bindings.voiceInput;
		return app.prefs.voiceKeyInInputs && keyCount(combo) === 1 ? combo : composerBinding(combo, nativeDraft);
	});

	const ownsMic = $derived(voice.paneId === paneId);
	const inUseElsewhere = $derived(!ownsMic && (voice.busy || voice.transcribing));
	const recording = $derived(ownsMic && voice.recording);
	const pending = $derived(ownsMic && (voice.transcribing || (voice.busy && !recording)));
	const label = $derived(pending ? (voice.transcribing ? t("변환 중") : t("마이크 여는 중…")) : recording ? t("녹음 정지") : t("음성으로 입력"));
	const failure = $derived(!voice.busy && !voice.transcribing && ownsMic && voice.failure && failureTone(voice.failure) !== "info" ? voice.failure : null);
	const hint = $derived.by(() => {
		if (inUseElsewhere || pending || recording) return label;
		const start = shortcutTitle(t("음성으로 입력 (짧게 누르면 시작/정지, 길게 누르면 누르는 동안)"), voiceKey);
		return failure ? `${t(FAILURE_TEXT[failure])} — ${start}` : start;
	});

	function down(e: PointerEvent) {
		if (inUseElsewhere || voice.transcribing) return;
		if (e.button !== 0 && e.pointerType === "mouse") return;
		// no focus ring, text selection or touch emulation from the press: the press is followed on the window
		e.preventDefault();
		pressMic(e, paneId);
		// the hold-to-talk half is invisible on a phone (it lived in the tooltip): say it once, at the first press
		if (e.pointerType === "touch") hintOnce("mic-hold", t("길게 누르고 있으면 누르는 동안만 녹음합니다"));
	}

</script>

<div class="voice">
	{#if voice.ready}
		<button
			type="button"
			class="mic tap"
			class:rec={recording}
			class:pending
			class:failed={failure && failureTone(failure) === "error"}
			class:warning={failure && failureTone(failure) === "warn"}
			disabled={inUseElsewhere || voice.transcribing}
			aria-label={failure ? `${label}. ${t(FAILURE_TEXT[failure])}` : label}
			aria-pressed={recording}
			aria-busy={pending}
			data-tip={hint}
			onpointerdown={down}
			oncontextmenu={(e) => e.preventDefault()}
			onkeydown={(e) => {
				if (e.key !== "Enter" && e.key !== " ") return;
				e.preventDefault();
				if (!e.repeat) void (recording ? voice.stop() : voice.start(paneId));
			}}
		>
			{#if pending}
				<Spinner size={16} />
			{:else}
				<Icon name={recording ? "stop" : "mic"} />
				{#if failure}<span class="marker"><Icon name="alert-circle" /></span>{/if}
			{/if}
		</button>
	{:else}
		<button type="button" class="mic inactive" disabled aria-label={t("음성으로 입력")} data-tip={voice.blockedReason ?? t("음성 입력이 꺼져 있습니다.")}>
			<Icon name="mic" />
		</button>
	{/if}
</div>

<style>
	.voice {
		display: flex;
		flex: none;
	}
	.mic {
		position: relative;
		display: grid;
		place-items: center;
		width: 38px;
		height: 38px;
		border-radius: 50%;
		color: var(--text-dim);
		background: transparent;
		/* the tint follows the pointer at once, like the send circle beside it */
		transition: background-color var(--motion-feedback) var(--ease-std), color var(--motion-feedback) var(--ease-std);
		/* A long press is push-to-talk, not a callout or text selection. */
		-webkit-touch-callout: none;
		user-select: none;
		touch-action: manipulation;
	}
	.mic > :global(svg) {
		width: 20px;
		height: 20px;
	}
	/* Match the send control even in a narrow split pane. */
	@container (max-width: 340px) {
		.mic {
			width: 32px;
			height: 32px;
		}
		.mic > :global(svg) {
			width: 16px;
			height: 16px;
		}
	}
	.mic.inactive {
		color: var(--text-faint);
		opacity: 0.65;
	}
	.mic.rec {
		color: var(--danger);
		background: var(--danger-soft);
	}
	.rec :global(svg) {
		fill: currentColor;
	}
	.mic.pending {
		color: var(--text);
		background: var(--bg-active);
	}
	.mic.warning {
		color: var(--warn);
	}
	.mic.failed {
		color: var(--danger);
	}
	.marker {
		position: absolute;
		top: 0;
		right: 0;
		display: grid;
		place-items: center;
		width: 14px;
		height: 14px;
		border-radius: 50%;
		background: var(--bg-elev);
		font-size: var(--fs-xs);
	}
	@media (hover: hover) {
		.mic:hover:not(:disabled) {
			background: var(--bg-hover);
		}
	}
	.mic:is(:active, :global([data-touch-press])):not(:disabled) {
		background: var(--bg-press);
	}
</style>
