<script lang="ts">
	import { MediaQuery } from "svelte/reactivity";
	import { composerPopup } from "../../lib/composer/popup-anchor";
	import { t } from "../../lib/i18n";
	import { typingOnTouch } from "../../lib/focus";
	import { backSteps } from "../../lib/back-steps.svelte";
	import { createSendHoldController, isHoldPointer } from "../../lib/send-hold";
	import { chipIn, chipOut, surfaceIn, surfaceOut } from "../../lib/motion";
	import Badge from "../ui/Badge.svelte";
	import Icon from "../ui/Icon.svelte";
	import Spinner from "../ui/Spinner.svelte";

	/**
	 * The right end of the composer bar. Idle: send. While the agent works: queue (after the run), steer (into it) and
	 * stop. While compacting: a status and cancel. Switching between them crossfades instead of jumping.
	 *
	 * `folded`: idle with nothing to send and a microphone beside it. The send circle then folds to nothing so the
	 * microphone sits in its place, and unfolds (pushing the microphone left) once there is text or an attachment.
	 */
	let {
		compacting,
		running,
		stopping = false,
		canSend,
		hasInput,
		sending,
		online,
		onsend,
		onqueue,
		queueFirst = false,
		acpChat = false,
		queueKey = "",
		steerKey,
		sendKey,
		onsteer,
		onstop,
		folded = false,
		merged = false,
		holdToQueue = false,
		isCommand = false,
		onschedule,
	}: {
		compacting: boolean;
		running: boolean;
		/** A stop was asked for and the run has not ended yet. */
		stopping?: boolean;
		canSend: boolean;
		hasInput: boolean;
		sending: boolean;
		online: boolean;
		onsend: () => void;
		onqueue: () => void;
		/** The queue shortcut as shown to the user ("" = unbound). */
		queueKey?: string;
		queueFirst?: boolean;
		acpChat?: boolean;
		/** The steer shortcut as shown to the user ("" = unbound). */
		steerKey: string;
		/** The idle send shortcut as shown to the user ("" = hidden). */
		sendKey: string;
		onsteer: () => void;
		onstop: () => void;
		folded?: boolean;
		/** Touch: hold the running send button to queue directly instead of opening the steer/queue chooser. */
		holdToQueue?: boolean;
		merged?: boolean;
		/** The draft is a slash command: the send button runs it. */
		isCommand?: boolean;
		/** Opens the schedule sheet (right-click or touch-hold the idle button, or the chooser's row mid-run); absent = this chat cannot schedule. */
		onschedule?: () => void;
	} = $props();

	const mode = $derived(compacting ? "compacting" : running ? "running" : "idle");
	const fold = $derived(folded && mode === "idle");

	// Never turn a hold into an interrupt when the user chose queue as the primary action.
	const directQueue = $derived(!queueFirst && (merged || holdToQueue));
	const hintId = $props.id();
	const coarse = new MediaQuery("(pointer: coarse)");
	const queuesOnHold = $derived(directQueue && (merged || coarse.current));
	const holdHint = $derived(queuesOnHold ? t("길게 눌러 바로 대기열에 넣기") : t("길게 눌러 전송 메뉴 열기"));
	const sendTitle = $derived(sendKey ? t("보내기 ({key})", { key: sendKey }) : t("보내기"));
	const commandTitle = $derived(sendKey ? t("명령 실행 ({key})", { key: sendKey }) : t("명령 실행"));
	const queueTitle = $derived(queueKey ? t("현재 작업이 모두 끝난 뒤 실행 ({key})", { key: queueKey }) : t("현재 작업이 모두 끝난 뒤 실행"));
	const steerTitle = $derived(acpChat
		? t("끼워 넣으면 CLI가 현재 답변을 중단할 수 있습니다") + (steerKey ? ` (${steerKey})` : "")
		: steerKey ? t("진행 중인 작업에 바로 끼워 넣기: 실행 중인 도구가 끝나면 다음 모델 호출 전에 전달됩니다 ({key})", { key: steerKey }) : t("진행 중인 작업에 바로 끼워 넣기: 실행 중인 도구가 끝나면 다음 모델 호출 전에 전달됩니다"));
	let menu = $state(false);
	let menuEl = $state<HTMLDivElement | null>(null);
	let primaryBtn = $state<HTMLButtonElement | null>(null);
	const hold = createSendHoldController({
		canHold: () => online && !sending && (mode === "running" ? hasInput : mode === "idle" && !!onschedule),
		holdToQueue: () => mode === "running" && queuesOnHold,
		vibrate: () => navigator.vibrate?.(10),
		onOpenMenu: () => {
			if (mode === "idle") onschedule?.();
			else menu = true;
		},
		onDirectQueue: () => {
			menu = false;
			onqueue();
		},
		onPrimary: () => mode === "idle" ? canSend && onsend() : queueFirst ? onqueue() : onsteer(),
	});

	let lastPointer = "";
	function pressStart(e: PointerEvent) {
		lastPointer = e.pointerType;
		if (mode === "compacting") return;
		if (isHoldPointer(e, mode)) hold.start();
		else if (e.button === 0) hold.reset();
	}
	function checkDrag(e: PointerEvent) {
		// Touch uses implicit pointer capture: leaving the button need not fire pointerleave.
		if (!hold.pending) return;
		const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
		if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) hold.discard();
	}
	function runningKey(e: KeyboardEvent) {
		if (!merged || e.key !== "ArrowDown") return;
		e.preventDefault();
		e.stopPropagation();
		menu = true;
	}
	function scheduleContext(e: MouseEvent) {
		if (mode !== "idle" || !online || sending || !onschedule) return;
		e.preventDefault();
		// Touch and pen can also emit contextmenu; their hold timer owns the gesture.
		const pointer = (e as PointerEvent).pointerType || lastPointer;
		if (pointer !== "touch" && pointer !== "pen") onschedule();
	}
	function pressEnd() {
		hold.cancel();
	}
	function primaryClick(e: MouseEvent) {
		// Keyboard and assistive clicks have no preceding pointerdown to reset a cancelled gesture.
		if (e.detail === 0 && !(e as PointerEvent).pointerType) hold.reset();
		hold.handleClick(() => e.preventDefault());
	}
	function closeMenu(returnFocus = false) {
		menu = false;
		if (returnFocus && !typingOnTouch()) primaryBtn?.focus();
	}
	backSteps(() => (menu ? 1 : 0), () => closeMenu());
	function pick(fn: () => void) {
		menu = false;
		fn();
	}
	function menuKey(e: KeyboardEvent) {
		if (e.key === "Escape") {
			e.preventDefault();
			e.stopPropagation();
			closeMenu(true);
			return;
		}
		const items = [...(menuEl?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
		if (!items.length) return;
		const at = items.indexOf(document.activeElement as HTMLElement);
		const next =
			e.key === "ArrowDown" ? (at + 1) % items.length
			: e.key === "ArrowUp" ? (at - 1 + items.length) % items.length
			: e.key === "Home" ? 0
			: e.key === "End" ? items.length - 1
			: -1;
		if (next < 0) return;
		e.preventDefault();
		items[next]!.focus();
	}
	$effect(() => {
		if (!menu) return;
		const first = menuEl?.querySelector<HTMLElement>('[role="menuitem"]');
		if (first && !typingOnTouch()) first.focus(); // moving the focus would close the on-screen keyboard
		const close = (e: PointerEvent) => {
			if (e.button <= 2 && !menuEl?.contains(e.target as Node)) closeMenu(); // the mouse Back button takes the menu's own step
		};
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				e.preventDefault();
				e.stopPropagation();
				closeMenu(true);
			}
		};
		const onFocus = (e: FocusEvent) => {
			if (!menuEl?.contains(e.target as Node)) closeMenu();
		};
		addEventListener("focusin", onFocus);
		const id = setTimeout(() => addEventListener("pointerdown", close), 0);
		addEventListener("keydown", onKey, true);
		return () => {
			clearTimeout(id);
			removeEventListener("focusin", onFocus);
			removeEventListener("pointerdown", close);
			removeEventListener("keydown", onKey, true);
		};
	});
	$effect(() => {
		if (!online || sending || (mode === "running" ? isCommand || !hasInput : mode !== "idle")) {
			hold.cancel();
			menu = false;
		} else if (mode !== "running") {
			menu = false;
		}
	});
	$effect(() => () => hold.reset());
</script>

<div class="sc" class:folded={fold}>
	{#key mode}
		<div class="set" in:chipIn out:chipOut>
			{#if mode === "compacting"}
				<span class="compacting" role="status" aria-label={t("압축 중")}><span class="dots" aria-hidden="true"><i></i><i></i><i></i></span> <span class="status-label">{t("압축 중")}</span></span>
				<button class="send tap" class:on={canSend} onclick={onsend} disabled={!canSend} aria-label={t("보내기")} data-tip={sendTitle}>
					{#if sending}<Spinner />{:else}<Icon name="send" />{/if}
				</button>
				<button class="send stop tap" onclick={onstop} disabled={!online} aria-label={t("압축 취소")} data-tip={t("컨텍스트 압축 취소")}><Icon name="stop" /></button>
			{:else if mode === "running"}
				<div class="stack" class:merged>
					{#if isCommand}
						<button class="send tap" class:on={canSend} onclick={onsend} disabled={!canSend} aria-label={t("명령 실행")} data-tip={commandTitle}><Icon name="send" /></button>
					{:else if hasInput}
					<button class="mode secondary tap" class:bolt={queueFirst} onclick={queueFirst ? onsteer : onqueue} disabled={!online || sending}
						aria-label={queueFirst ? t("끼워 넣기") : t("대기열")} data-tip={queueFirst ? steerTitle : queueTitle}>
						<Icon name={queueFirst ? "bolt" : "list"} />
					</button>
					<div class="steerwrap">
						<span id={hintId} hidden>{holdHint}</span>
						{#if menu}
							<!-- The menu container only routes arrow/Esc keys to its menuitem buttons. -->
							<!-- svelte-ignore a11y_no_static_element_interactions -->
							<div class="menu" role="menu" tabindex="-1" bind:this={menuEl} use:composerPopup={{ anchor: "bar", want: 0 }} onkeydown={menuKey} in:surfaceIn={{ y: 8 }} out:surfaceOut={{ y: 8 }}>
								<button class="opt" role="menuitem" onpointerdown={(e) => e.stopPropagation()} onclick={() => pick(onsteer)}>
									<span class="ico bolt"><Icon name="bolt" /></span>
									<span class="copy">
										<span class="lbl">{t("끼워 넣기")}{#if !queueFirst}<Badge size="sm" tone="accent">{t("기본")}</Badge>{/if}</span>
										<span class="desc">{acpChat ? t("현재 답변이 중단될 수 있음") : t("지금 답변 중에 전달")}</span>
									</span>
								</button>
								<button class="opt" role="menuitem" onpointerdown={(e) => e.stopPropagation()} onclick={() => pick(onqueue)}>
									<span class="ico"><Icon name="list" /></span>
									<span class="copy">
										<span class="lbl">{t("대기열")}{#if queueFirst}<Badge size="sm" tone="accent">{t("기본")}</Badge>{/if}</span>
										<span class="desc">{t("작업이 끝난 뒤 실행")}</span>
									</span>
								</button>
								{#if onschedule}
									<button class="opt" role="menuitem" onpointerdown={(e) => e.stopPropagation()} onclick={() => pick(onschedule)}>
										<span class="ico"><Icon name="clock" /></span>
										<span class="copy">
											<span class="lbl">{t("예약하기")}</span>
											<span class="desc">{t("정한 시각에 실행")}</span>
										</span>
									</button>
								{/if}
							</div>
						{/if}
						<button
							bind:this={primaryBtn}
							class="mode primary tap" class:bolt={!queueFirst}
							disabled={!online || sending}
							aria-haspopup={merged || !queuesOnHold ? "menu" : undefined}
							aria-describedby={hintId}
							aria-expanded={merged || !queuesOnHold ? menu : undefined}
							onkeydown={runningKey}
							onpointermove={checkDrag}
							onpointerdown={pressStart}
							onpointerup={pressEnd}
							onpointerleave={() => { if (hold.pending) hold.discard(); }}
							onpointercancel={hold.discard}
							oncontextmenu={(e) => {
								if (merged || coarse.current) e.preventDefault();
								if (merged && e.button === 2 && lastPointer === "mouse") menu = true;
							}}
							onclick={primaryClick}
							aria-label={queueFirst ? t("대기열") : t("끼워 넣기")}
							data-tip={`${queueFirst ? queueTitle : steerTitle}\n${holdHint}`}
						>
							<Icon name={queueFirst ? "list" : "bolt"} />
							{#if merged}<span class="hold-mark" aria-hidden="true"><Icon name={queueFirst ? "chevron-down" : "list"} /></span>{/if}
						</button>
					</div>
					{/if}
					<button class="send stop tap" onclick={onstop} aria-busy={stopping || undefined} aria-label={t("중지")} data-tip={t("작업 중지")}>{#if stopping}<Spinner />{:else}<Icon name="stop" />{/if}</button>
				</div>
			{:else}
				<div class="slot" class:folded={fold} inert={fold}>
					<!-- not `disabled` while empty: secondary actions still open the schedule sheet -->
					<button class="send tap" class:on={canSend} disabled={!canSend && !(onschedule && online && !sending)} aria-disabled={!canSend || undefined}
						onpointerdown={pressStart} onpointerup={pressEnd} onpointerleave={pressEnd} onpointercancel={pressEnd}
						oncontextmenu={scheduleContext} onclick={primaryClick}
						aria-label={isCommand ? t("명령 실행") : t("보내기")} data-tip={isCommand ? commandTitle : sendTitle}>
						{#if sending}<Spinner />{:else}<Icon name="send" />{/if}
					</button>
				</div>
			{/if}
		</div>
	{/key}
</div>

<style>
	/* the outgoing set and the incoming one share the cell, so the bar does not jump while they crossfade */
	.sc {
		display: grid;
		justify-items: end;
		align-items: center;
		flex: none;
	}
	.set {
		grid-area: 1 / 1;
		display: flex;
		align-items: center;
		gap: 4px;
	}
	/* Idle send circle in a box that folds to zero width (see `folded`); the circle keeps its size and only fades.
	   The 4px padding, cancelled by the margin, keeps the clip off the focus ring (2px outline + 2px offset). */
	.slot {
		--slot-w: 38px; /* the send circle */
		display: flex;
		justify-content: flex-end;
		box-sizing: content-box;
		width: var(--slot-w);
		padding: 4px;
		margin: -4px; /* cancels the ring padding above: the box takes exactly the circle's place */
		overflow: hidden;
		transition:
			width var(--motion-fast) var(--ease-std),
			padding var(--motion-fast) var(--ease-std),
			margin var(--motion-fast) var(--ease-std),
			opacity var(--motion-fast) var(--ease-std);
	}
	.slot.folded {
		width: 0;
		padding-inline: 0;
		margin-inline: 0;
		opacity: 0;
	}
	/* folded, the cell is 0 wide; pulling it over the bar's 4px gap lands the microphone exactly where the circle was */
	.sc {
		transition: margin var(--motion-fast) var(--ease-std);
	}
	.sc.folded {
		margin-left: -4px; /* the bar's gap */
	}
	@media (prefers-reduced-motion: reduce) {
		.slot,
		.sc {
			transition: none;
		}
	}
	.send {
		display: grid;
		place-items: center;
		width: 38px;
		height: 38px;
		border-radius: 50%;
		background: var(--bg-active);
		color: var(--text-faint);
		transition:
			background-color var(--motion-feedback) var(--ease-std),
			color var(--motion-feedback) var(--ease-std),
			scale var(--motion-feedback) var(--ease);
		flex: none;
		-webkit-touch-callout: none;
		user-select: none;
	}
	.send.on {
		background: var(--accent);
		color: var(--accent-fg);
	}
	.send:is(:active, :global([data-touch-press])):not(:disabled, [aria-disabled="true"]) {
		scale: var(--press-scale, 0.96);
	}
	.send.stop {
		background: var(--text);
		color: var(--bg);
	}
	@media (hover: hover) {
		.send:is(.on, .stop):enabled:hover {
			background: var(--accent-hover);
		}
	}
	.send:is(.on, .stop):enabled:is(:active, :global([data-touch-press])) {
		background: color-mix(in srgb, var(--accent) 78%, var(--accent-fg));
	}
	.send :global(svg) {
		width: 19px;
		height: 19px;
		stroke-width: 2.1;
	}
	.send.stop :global(svg) {
		fill: currentColor;
		stroke-width: 1;
	}
	.compacting {
		display: inline-flex;
		align-items: center;
		gap: 8px;
		padding: 0 8px;
		font-size: var(--fs-xs);
		line-height: 16px;
		color: var(--text-dim);
	}
	/* same yellow as the composer's compaction glow */
	.compacting .dots {
		color: var(--warn);
	}
	/* icon-only controls: secondary (neutral), primary (accent), stop (danger). stop always stands apart */
	.stack {
		display: flex;
		align-items: center;
		gap: 4px;
	}
	.stack .mode {
		width: 38px;
		height: 38px;
		border: 0;
	}
	.stack .mode.secondary {
		background: var(--bg-active);
		color: var(--text);
	}
	@media (hover: hover) {
		.stack .mode.secondary:hover:not(:disabled) {
			background: var(--border-strong);
		}
	}
	.stack .mode.primary {
		background: var(--accent);
		color: var(--accent-fg);
	}
	@media (hover: hover) {
		.stack:not(.merged) .mode.primary:hover:not(:disabled) {
			background: var(--accent-hover);
		}
	}
	/* disabled: solid pre-mixed colours instead of opacity */
	.stack .mode:disabled {
		color: var(--disabled-fg);
		background: var(--bg-active);
		color: var(--text-faint);
	}
	.stack .send.stop:enabled:is(:active, :global([data-touch-press])) {
		background: color-mix(in srgb, var(--danger) 30%, transparent);
	}
	.stack .send.stop {
		background: var(--danger-soft);
		color: var(--danger);
		box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--danger) 40%, transparent);
	}
	@media (hover: hover) {
		.stack .send.stop:hover:enabled:where(:not(:active, :global([data-touch-press]))) {
			background: color-mix(in srgb, var(--danger) 22%, transparent);
		}
	}
	.mode {
		display: grid;
		place-items: center;
		width: 36px;
		height: 36px;
		padding: 0;
		border: 1px solid var(--border-strong);
		border-radius: 50%;
		background: var(--bg);
		color: var(--text-dim);
		flex: none;
		-webkit-touch-callout: none;
		user-select: none;
		touch-action: manipulation;
		transition:
			background-color var(--motion-feedback) var(--ease-std),
			color var(--motion-feedback) var(--ease-std),
			opacity var(--motion-feedback) var(--ease-std),
			scale var(--motion-feedback) var(--ease);
	}
	@media (hover: hover) {
		.mode:hover:not(:disabled) {
			background: var(--bg-active);
			color: var(--text);
		}
	}
	.mode:is(:active, :global([data-touch-press])):not(:disabled, [aria-disabled="true"]) {
		scale: var(--press-scale, 0.96);
	}
	.mode:disabled {
		color: var(--disabled-fg);
	}
	.mode.primary {
		--row-press: var(--accent-hover);
		background: var(--accent);
		border-color: var(--accent);
		color: var(--accent-fg);
	}
	@media (hover: hover) {
		.mode.primary:hover:not(:disabled) {
			background: var(--accent-hover);
			color: var(--accent-fg);
		}
	}
	.mode :global(svg) {
		width: 18px;
		height: 18px;
		stroke-width: 2;
	}
	/* the bolt bends more than an arrow, so the same stroke reads heavier: thin it a little */
	.stack .mode.bolt :global(svg),
	.opt .ico.bolt :global(svg) {
		stroke-width: 1.5;
	}
	/* Keep the second action in the accessibility tree and restore its full circle on Tab. */
	.merged .secondary:not(:focus-visible) {
		position: absolute;
		width: 1px;
		height: 1px;
		clip-path: inset(50%);
	}
	/* One touch target, two overlapping circles. Keep the primary in front. */
	.stack.merged .mode.primary {
		--diameter: 38px;
		--overlap: 10px;
		width: calc(2 * var(--diameter) - var(--overlap));
		display: flex;
		background: transparent;
		border-radius: var(--diameter);
	}
	.merged .primary > :global(svg) {
		box-sizing: content-box;
		padding: calc((var(--diameter) - 18px) / 2);
		flex: none;
		border-radius: 50%;
		background: var(--accent);
		z-index: 1;
	}
	.merged .primary:disabled > :global(svg) {
		background: var(--bg-active);
	}
	.hold-mark {
		display: grid;
		place-items: center;
		flex: none;
		width: var(--diameter);
		height: var(--diameter);
		margin-left: calc(-1 * var(--overlap)); /* overlap the primary circle */
		border-radius: 50%;
		background: var(--bg-active);
		color: var(--text);
		mask-image: radial-gradient(circle calc(var(--diameter) / 2) at calc(var(--overlap) - var(--diameter) / 2) 50%, transparent calc(100% + 1px), #000 calc(100% + 2px));
		pointer-events: none;
	}
	.stack .mode .hold-mark :global(svg) {
		width: 16px;
		height: 16px;
		stroke-width: 2;
	}
	/* Override the generic aria-expanded row tint so the bolt keeps its contrast. */
	.stack.merged .mode.primary:is(:active, :global([data-touch-press])):not(:disabled, [aria-disabled="true"]) {
		background: transparent;
	}
	.merged .primary:is(:active, :global([data-touch-press])):not(:disabled, [aria-disabled="true"]) .hold-mark {
		background: var(--accent);
		color: var(--accent-fg);
	}
	/* no positioned ancestor here on purpose: the menu anchors to the composer box, like the slash menu */
	.menu {
		position: absolute;
		inset-inline: -1px; /* over the box's own 1px border, so both outlines share one line */
		bottom: calc(100% + 9px); /* 8px clear of that border, until `composerPopup` places it over the input */
		overflow-x: hidden;
		overflow-y: auto; /* three rows fit the room almost anywhere; a tighter screen scrolls them */
		overscroll-behavior: contain;
		background: var(--bg-elev);
		border: 1px solid var(--border-strong);
		border-radius: var(--composer-radius, var(--radius));
		box-shadow: var(--shadow-overlay);
		padding: 4px;
		z-index: var(--z-popover);
	}
	.opt {
		display: flex;
		align-items: center;
		gap: 8px;
		width: 100%;
		min-height: 44px;
		padding: 4px calc(var(--composer-line, 16px) - 4px); /* the menu owns the first 4px */
		border-radius: max(0px, calc(var(--composer-radius, var(--radius)) - 4px));
		line-height: 20px;
		text-align: left;
		transition: background-color var(--motion-feedback) var(--ease-std);
	}
	.opt:focus-visible {
		outline-offset: -2px; /* the row fills the menu, which clips */
	}
	@media (hover: hover) {
		.opt:hover {
			background: var(--bg-hover);
		}
	}
	.opt .ico {
		display: grid;
		place-items: center;
		flex: none;
		color: var(--text-dim);
	}
	.opt .ico :global(svg) {
		width: 18px;
		height: 18px;
		stroke-width: 2;
	}
	.opt .copy {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		column-gap: 12px;
		min-width: 0;
		overflow-wrap: anywhere;
	}
	.opt .lbl {
		display: inline-flex;
		align-items: center;
		gap: 8px;
		font-size: var(--fs-sm);
		font-weight: 600;
		color: var(--text);
	}
	.opt .desc {
		min-width: 0;
		font-size: var(--fs-xs);
		color: var(--text-dim);
	}
	@container (max-width: 420px) {
		.opt .copy {
			flex-direction: column;
			align-items: flex-start;
		}
		.opt .desc {
			line-height: 16px;
		}
	}
	/* Keep the animated status and both actions even with a microphone on a small phone. */
	@container (max-width: 420px) {
		.compacting {
			padding: 0;
		}
		.compacting .status-label {
			display: none;
		}
	}
	@container (max-width: 340px) {
		.slot {
			--slot-w: 32px; /* the narrow send circle below */
		}
		.stack.merged .mode.primary {
			--diameter: 32px;
			--overlap: 8px;
		}
		.send,
		.stack .mode {
			width: 32px;
			height: 32px;
		}
	}
	/* Adjacent 44px hit areas must not share pixels with Stop, even in a 32px stack. */
	@media (pointer: coarse) {
		.stack, .set {
			gap: 8px;
		}
		@container (max-width: 340px) {
			.stack, .set {
				gap: 12px;
			}
		}
	}
</style>
