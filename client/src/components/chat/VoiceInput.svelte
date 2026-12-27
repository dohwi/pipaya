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
	 * The composer's microphone button. Shown whenever voice input is on (`voice.visible`), and opens settings when it cannot
	 * record (`voice.ready` false): a setup that is incomplete or whose last test failed keeps the button in place with
	 * the reason as its tooltip and a tap that opens Settings > Voice. Hiding it left the user with no microphone and no
	 * way to learn why.
	 *
	 * While recording, the whole input becomes the recording surface (`VoiceRecording`); the button in another pane's composer stops it.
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

	const opening = $derived(voice.busy && !voice.recording);
	const pending = $derived(opening || voice.transcribing);
	const label = $derived(voice.transcribing ? t("변환 중") : opening ? t("마이크 여는 중…") : voice.recording ? t("녹음 정지") : t("음성으로 입력"));
	const failure = $derived(!voice.busy && !voice.transcribing && voice.paneId === paneId && voice.failure && failureTone(voice.failure) !== "info" ? voice.failure : null);
	const hint = $derived.by(() => {
		if (pending || voice.recording) return label;
		const start = shortcutTitle(t("음성으로 입력 (짧게 누르면 시작/정지, 길게 누르면 누르는 동안)"), voiceKey);
		return failure ? `${t(FAILURE_TEXT[failure])} — ${start}` : start;
	});

	function down(e: PointerEvent) {
		if (e.button !== 0 && e.pointerType === "mouse") return;
		// no focus ring, text selection or touch emulation from the press: the press is followed on the window
		e.preventDefault();
		pressMic(e, paneId);
		// the hold-to-talk half is invisible on a phone (it lived in the tooltip): say it once, at the first press
		if (e.pointerType === "touch") hintOnce("mic-hold", t("길게 누르고 있으면 누르는 동안만 녹음합니다"));
	}

</script>

{#if voice.visible}
	<div class="voice">
		{#if voice.ready}
			<button
				type="button"
				class="mic tap"
				class:rec={voice.recording}
				class:pending
				class:failed={failure && failureTone(failure) === "error"}
				class:warning={failure && failureTone(failure) === "warn"}
				disabled={voice.transcribing}
				aria-label={failure ? `${label}. ${t(FAILURE_TEXT[failure])}` : label}
				aria-pressed={voice.recording}
				aria-busy={pending}
				data-tip={hint}
				onpointerdown={down}
				oncontextmenu={(e) => e.preventDefault()}
				onkeydown={(e) => {
					if (e.key !== "Enter" && e.key !== " ") return;
					e.preventDefault();
					if (!e.repeat) void (voice.recording ? voice.stop() : voice.start(paneId));
				}}
			>
				{#if pending}
					<Spinner size={16} />
				{:else}
					<Icon name={voice.recording ? "stop" : "mic"} />
					{#if failure}<span class="marker"><Icon name="alert-circle" /></span>{/if}
				{/if}
			</button>
		{:else}
			<!-- This is an actionable shortcut to Settings, not a disabled record button. -->
			<button
				type="button"
				class="mic tap blocked"
				aria-label={`${t("설정에서 고치기")}. ${voice.blockedReason ?? t("음성 입력을 사용할 수 없습니다")}`}
				data-tip={`${voice.blockedReason ?? t("음성 입력을 사용할 수 없습니다")} — ${t("설정에서 고치기")}`}
				onclick={() => app.openSettings("voice")}
			>
				<Icon name="mic" />
				<span class="marker"><Icon name="settings" /></span>
			</button>
		{/if}
	</div>
{/if}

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
	}
	/* a long press is push-to-talk: no callout, text selection or double-tap zoom on the way */
	.mic:not(.blocked) {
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
	.mic.rec {
		color: var(--danger);
		background: var(--danger-soft);
	}
	.rec :global(svg) {
		fill: currentColor;
	}
	.mic.pending {
		color: var(--info);
		background: var(--info-soft);
	}
	.mic.blocked,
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
	.mic:active:not(:disabled) {
		background: var(--bg-active);
	}
</style>
