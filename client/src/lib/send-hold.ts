/**
 * Long-press state machine for the composer's send button: idle it opens the schedule sheet, mid-run the send chooser.
 *
 * Tap fires `onPrimary`. Holding for `STEER_HOLD_MS` either opens the chooser or sheet (`holdToQueue = false`)
 * or queues directly (`holdToQueue = true`), and suppresses the trailing click event on lift.
 */
export const STEER_HOLD_MS = 380;

export function parseHoldToQueue(raw: unknown): boolean {
	return raw === true;
}

/** Idle mouse users schedule via contextmenu. The running chooser still accepts a left-button hold. */
export function isHoldPointer(e: { button?: number; pointerType?: string }, mode: "idle" | "running"): boolean {
	return e.button === 0 && (mode === "running" || e.pointerType === "touch" || e.pointerType === "pen");
}

export interface SendHoldOptions {
	/** Whether a long-press is currently permitted (something to open, online, not sending). */
	canHold: () => boolean;
	/** True = long-press queues directly; false = long-press opens the menu or sheet. */
	holdToQueue: () => boolean;
	onOpenMenu: () => void;
	onDirectQueue: () => void;
	onPrimary: () => void;
	vibrate?: () => void;
	holdMs?: number;
	setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
	clearTimer?: (id: ReturnType<typeof setTimeout> | undefined) => void;
}

export interface SendHoldController {
	/** Start waiting for a long-press (call on pointerdown). */
	start(): void;
	/** Cancel any pending hold timer without clearing an already-fired `suppressClick` flag (pointerup/leave/cancel). */
	cancel(): void;
	/** Cancel any pending hold timer and clear `suppressClick` (mode/input/disabled change or unmount). */
	reset(): void;
	/** Discard a drag or cancelled gesture, including a captured click on release. */
	discard(): void;
	/** Handle button click: swallows the trailing click after a long-press, otherwise runs `onPrimary`. Returns true if the primary action ran. */
	handleClick(preventDefault?: () => void): boolean;
	/** Visible for tests. */
	readonly pending: boolean;
}

export function createSendHoldController(opts: SendHoldOptions): SendHoldController {
	const holdMs = opts.holdMs ?? STEER_HOLD_MS;
	const schedule = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
	const unschedule = opts.clearTimer ?? ((id) => clearTimeout(id));
	let timer: ReturnType<typeof setTimeout> | undefined;
	let suppressClick = false;

	function cancel() {
		if (timer !== undefined) {
			unschedule(timer);
			timer = undefined;
		}
	}

	function reset() {
		cancel();
		suppressClick = false;
	}

	function start() {
		suppressClick = false;
		cancel();
		if (!opts.canHold()) return;
		timer = schedule(() => {
			timer = undefined;
			if (!opts.canHold()) return;
			suppressClick = true;
			opts.vibrate?.();
			if (opts.holdToQueue()) {
				opts.onDirectQueue();
			} else {
				opts.onOpenMenu();
			}
		}, holdMs);
	}

	function handleClick(preventDefault?: () => void): boolean {
		if (suppressClick) {
			suppressClick = false;
			preventDefault?.();
			return false;
		}
		opts.onPrimary();
		return true;
	}

	return {
		start,
		cancel,
		reset,
		discard() {
			cancel();
			suppressClick = true;
		},
		handleClick,
		get pending() {
			return timer !== undefined;
		},
	};
}
