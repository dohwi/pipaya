import { actionFor, buildCombo, hasLongerBinding, isBareCombo, isFollowUp, isNativeTextEditCombo, keyName, type FollowUpId } from "../keys";
import type { RunningEnterMode, SendKeyMode } from "../ux-prefs";

/**
 * Pure decisions the composer's textarea makes about keys and its own history. No runes, no DOM: the component reads
 * the event and the state, asks here, and acts on the answer.
 */

/** Hangul syllables, jamo and compatibility jamo: where Enter only ends the last syllable. */
const HANGUL = /[\u1100-\u11ff\u3130-\u318f\uac00-\ud7af]/;

/**
 * A composition that ended with `data`, after an Enter pressed mid-composition: should that Enter now send?
 * Hangul only: in Japanese / Chinese Enter confirms a conversion and a second Enter sends, so those keep two presses.
 */
export const hangulCommit = (data: string | null | undefined): boolean => HANGUL.test(data ?? "");

/** Up / Down may walk the prompt history: plain key, no IME in progress, nothing selected. The caret line is checked by the caller (it needs the DOM). */
export function historyKey(e: { key: string; shiftKey: boolean; altKey: boolean; ctrlKey: boolean; metaKey: boolean; isComposing: boolean }, composing: boolean, selectionCollapsed: boolean): e is typeof e & { key: "ArrowUp" | "ArrowDown" } {
	if (e.shiftKey || e.altKey || e.ctrlKey || e.metaKey || composing || e.isComposing || !selectionCollapsed) return false;
	return e.key === "ArrowUp" || e.key === "ArrowDown";
}

export type EdgeNavTarget = "line-start" | "line-end" | "doc-start" | "doc-end";

export interface EdgeNavAction {
	target: EdgeNavTarget;
	extend: boolean;
}

/**
 * Line- and document-edge navigation shortcuts (`Home`/`End`, `Ctrl+Home`/`End`, and macOS `⌘←`/`⌘→`/`⌘↑`/`⌘↓`).
 * Chromium and WebKit mishandle native line-boundary movement around `contenteditable="false"` inline-flex token chips
 * (e.g. `End` getting stuck before a leading `@mention` chip, or `Home` jumping to the previous line after a chip).
 */
export function edgeNavKey(
	e: { key: string; shiftKey: boolean; altKey: boolean; ctrlKey: boolean; metaKey: boolean; isComposing: boolean; keyCode?: number },
	composing: boolean,
	mac: boolean,
): EdgeNavAction | null {
	if (composing || e.isComposing || e.keyCode === 229 || e.altKey) return null;
	if ((e.key === "Home" || e.key === "End") && !e.metaKey) {
		if (e.ctrlKey) {
			if (mac) return null;
			return { target: e.key === "Home" ? "doc-start" : "doc-end", extend: e.shiftKey };
		}
		return { target: e.key === "Home" ? "line-start" : "line-end", extend: e.shiftKey };
	}
	if (mac && e.metaKey && !e.ctrlKey) {
		if (e.key === "ArrowLeft") return { target: "line-start", extend: e.shiftKey };
		if (e.key === "ArrowRight") return { target: "line-end", extend: e.shiftKey };
		if (e.key === "ArrowUp") return { target: "doc-start", extend: e.shiftKey };
		if (e.key === "ArrowDown") return { target: "doc-end", extend: e.shiftKey };
	}
	return null;
}

/** Label only shortcuts the focused editor can use. Queue Enter combinations are handled locally before typing. */
export function composerBinding(combo: string, nativeDraft: boolean, localEnter = false): string {
	if (localEnter && combo === "Shift+Enter") return combo;
	return isBareCombo(combo) || (nativeDraft && isNativeTextEditCombo(combo)) ? "" : combo;
}

/** A reassigned follow-up must never send the draft instead. Unmodified Enter stays with the composer. */
export function followUpOwnsEnter(combo: string, bindings: Record<string, string>): boolean {
	if (combo === "Enter" || isBareCombo(combo)) return false;
	const id = actionFor(combo, bindings);
	return !!id && isFollowUp(id);
}

/** What an Enter press (already known not to be mid-composition and not on a touch device) does. */
export type EnterPlan = "schedule" | "queue" | "newline" | "command" | "steer" | "send";

/**
 * Decide what an Enter press in the composer should do given the user's send-key and mid-run preferences:
 *  - `sendKey === "enter"` (default): `Enter` sends (or steers/queues while running per `runningEnter`), `Shift+Enter`
 *    inserts a newline, and `queueCombo` (e.g. `Alt+Enter`) performs the opposite mid-run action (queue vs steer).
 *  - `sendKey === "mod-enter"`: `Ctrl/⌘+Enter` (`Mod+Enter`) sends (or steers/queues while running), plain `Enter` and
 *    `Shift+Enter` insert a newline, and a distinct `queueCombo` performs the opposite mid-run action. `Mod+Enter`
 *    stays the primary send even when `scheduleCombo` or `queueCombo` was bound to the same keys.
 *  - A known slash command runs locally even mid-run (`/stop`, ...); unrecognized `/...` inputs send as text.
 */
export function enterPlan(s: {
	running: boolean;
	combo: string;
	queueCombo: string | undefined;
	/** The "schedule this message" shortcut: works idle and mid-run, in both send-key modes. */
	scheduleCombo?: string;
	shift: boolean;
	isCommand: boolean;
	sendKey?: SendKeyMode;
	runningEnter?: RunningEnterMode;
}): EnterPlan {
	const sendKey = s.sendKey ?? "enter";
	const runningEnter = s.runningEnter ?? "steer";
	const primaryRun: EnterPlan = runningEnter === "queue" ? "queue" : "steer";
	const altRun: EnterPlan = runningEnter === "queue" ? "steer" : "queue";

	const schedule = !!s.scheduleCombo && s.combo !== "Enter" && s.combo === s.scheduleCombo;

	if (sendKey === "mod-enter") {
		// Mod+Enter is the primary send: a schedule (or queue) shortcut set to the same keys never takes it.
		if (s.combo === "Mod+Enter") {
			if (s.isCommand) return "command";
			return s.running ? primaryRun : "send";
		}
		if (s.running && s.queueCombo && s.combo === s.queueCombo) return altRun;
		if (schedule) return "schedule";
		return "newline";
	}

	if (schedule) return "schedule";
	if (s.running && s.queueCombo && s.combo !== "Enter" && s.combo === s.queueCombo) return altRun;
	if (s.shift) return "newline";
	if (s.isCommand) return "command";
	return s.running ? primaryRun : "send";
}

/**
 * Whether an Enter pressed mid-IME composition should be deferred to run right after Hangul commits.
 * Matches `enterPlan`: never defers combinations that only insert a newline (e.g. unbound Shift+Enter,
 * or plain Enter in `mod-enter` mode), while still deferring Shift+Enter when bound as `queueCombo` mid-run.
 */
export function shouldDeferEnter(s: {
	running: boolean;
	combo: string;
	queueCombo: string | undefined;
	scheduleCombo?: string;
	shift: boolean;
	sendKey?: SendKeyMode;
}): boolean {
	return enterPlan({
		running: s.running,
		combo: s.combo,
		queueCombo: s.queueCombo,
		scheduleCombo: s.scheduleCombo,
		shift: s.shift,
		isCommand: false,
		sendKey: s.sendKey,
	}) !== "newline";
}

type Item = { kind: string; text?: string; goal?: boolean; switched?: unknown };

/** The prompts already sent in a conversation, oldest first, consecutive repeats and blanks dropped (what Up walks back through). */
export function sentPrompts(items: readonly Item[] | undefined): string[] {
	const out: string[] = [];
	for (const it of items ?? []) if (it.kind === "user" && !it.goal && !it.switched && it.text?.trim() && out[out.length - 1] !== it.text) out.push(it.text);
	return out;
}

/** The most recent prompt of a conversation on one line, "" when there is none. */
export function lastPromptOf(items: readonly Item[] | undefined): string {
	if (!items) return "";
	for (let i = items.length - 1; i >= 0; i--) {
		const it = items[i]!;
		// a turn the goal sent by itself is not something the person typed: skip it
		if (it.kind === "user" && !it.goal && !it.switched) return (it.text ?? "").replace(/\s+/g, " ").trim();
	}
	return "";
}

type KeyEvent = { key: string; code: string; altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean };

/**
 * Whether an Arrow key press belongs to the app rather than to the open `/` `#` `@` menu's highlight: a Ctrl/⌘/Alt
 * arrow some shortcut is bound to (or that starts a multi-key one), e.g. a rebindable Alt+ArrowUp / Ctrl+Alt+ArrowUp
 * moving the focus between panes. The menu lets it through, so navigating with keys never snags on a draft that
 * happens to start with `/`. A modified arrow nobody bound stays the menu's own (Alt+ArrowUp / Down reorder a star).
 */
export function menuYieldsArrow(e: KeyEvent, bindings: Record<string, string>): boolean {
	if (e.shiftKey || !(e.altKey || e.ctrlKey || e.metaKey)) return false;
	const name = keyName(/^Arrow/.test(e.code) ? e.code : e.key);
	if (name !== "ArrowUp" && name !== "ArrowDown" && name !== "ArrowLeft" && name !== "ArrowRight") return false;
	const combo = buildCombo({ mod: e.ctrlKey || e.metaKey, alt: e.altKey, shift: e.shiftKey }, [name]);
	return !!actionFor(combo, bindings) || hasLongerBinding(combo, bindings);
}

/** A slash menu only owns the reorder keys left free by the app (including chord prefixes). */
export function favoriteMoveKey(direction: "Up" | "Down", bindings?: Record<string, string>) {
	const key = `Arrow${direction}`;
	if (bindings && menuYieldsArrow({ key, code: key, altKey: true, ctrlKey: false, metaKey: false, shiftKey: false }, bindings)) return "";
	return `Alt+${key}`;
}

/**
 * What `pipaya:edit-last-prompt` puts into the input: the newest prompt of the conversation, or null when the draft is
 * not empty (typed text is never replaced) or nothing was sent yet.
 */
export function recallLastPrompt(prompts: readonly string[], draft: string): string | null {
	if (draft !== "") return null;
	return prompts[prompts.length - 1] ?? null;
}

/**
 * ARIA for the textarea while the `/` `#` `@` menu is its popup: focus stays in the field, the highlight moves, so the
 * field points at the list and at the highlighted option. Closed menu: no attributes at all.
 */
export function menuAria(open: boolean, listId: string, optionId: (i: number) => string, index: number, count: number): Record<string, string> {
	if (!open) return {};
	return { role: "combobox", "aria-autocomplete": "list", "aria-controls": listId, "aria-expanded": "true", ...(count ? { "aria-activedescendant": optionId(index) } : {}) };
}

/** Preserve the number-pad alias for a bound digit, but not when Num Lock turns the key into navigation. */
export function followUpKeypad(e: KeyEvent, bindings: Record<string, string>): FollowUpId | undefined {
	if (!/^Numpad[0-9]$/.test(e.code) || e.key !== e.code.slice(-1)) return;
	const combo = buildCombo({ mod: e.ctrlKey || e.metaKey, alt: e.altKey, shift: e.shiftKey }, [e.key]);
	const id = actionFor(combo, bindings);
	return id && isFollowUp(id) ? id : undefined;
}
