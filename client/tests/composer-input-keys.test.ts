import { describe, expect, test } from "bun:test";
import { typedAfter } from "../src/lib/composer/draft-base";
import { Ime } from "../src/lib/composer/ime";
import { DEFAULT_BINDINGS, actionFor, ariaShortcut, bindingsForSuggestions, bindingsFrom, hasLongerBinding, nextChord, shortcutTitle, shownBinding } from "../src/lib/keys";
import { composerBinding, edgeNavKey, enterPlan, favoriteMoveKey, followUpKeypad, followUpOwnsEnter, hangulCommit, historyKey, lastPromptOf, menuAria, sentPrompts, shouldDeferEnter } from "../src/lib/composer/input-keys";

const plan = (o: Partial<Parameters<typeof enterPlan>[0]> = {}) => enterPlan({ running: false, combo: "Enter", queueCombo: "Alt+Enter", shift: false, isCommand: false, ...o });

describe("enterPlan", () => {
	test("idle Enter sends, running Enter steers", () => {
		expect(plan()).toBe("send");
		expect(plan({ running: true })).toBe("steer");
	});
	test("the queue shortcut queues only mid-run", () => {
		expect(plan({ running: true, combo: "Alt+Enter" })).toBe("queue");
		expect(plan({ running: false, combo: "Alt+Enter" })).toBe("send");
		expect(plan({ running: true, combo: "Alt+Enter", queueCombo: undefined })).toBe("steer");
	});
	test("Shift+Enter is a newline, even for a command", () => {
		expect(plan({ shift: true })).toBe("newline");
		expect(plan({ shift: true, isCommand: true })).toBe("newline");
	});
	test("known commands run locally, mid-run too; non-commands send or steer", () => {
		expect(plan({ isCommand: true, running: false })).toBe("command");
		expect(plan({ isCommand: true, running: true })).toBe("command");
		expect(plan({ isCommand: false, running: false })).toBe("send");
		expect(plan({ isCommand: false, running: true })).toBe("steer");
	});
	test("the schedule shortcut works idle and mid-run, in both send-key modes, and is deferred mid-composition", () => {
		const key = { combo: "Mod+Shift+Enter", scheduleCombo: "Mod+Shift+Enter", shift: true };
		expect(plan(key)).toBe("schedule");
		expect(plan({ ...key, running: true })).toBe("schedule");
		expect(plan({ ...key, sendKey: "mod-enter" })).toBe("schedule");
		expect(plan({ ...key, scheduleCombo: "" })).toBe("newline");
		expect(shouldDeferEnter({ running: false, queueCombo: undefined, ...key })).toBe(true);
	});
	test("the queue shortcut wins over a command while running", () => {
		expect(plan({ running: true, combo: "Alt+Enter", isCommand: true })).toBe("queue");
	});
	test("runningEnter='queue' swaps primary and alternate mid-run actions", () => {
		expect(plan({ running: true, runningEnter: "queue" })).toBe("queue");
		expect(plan({ running: true, combo: "Alt+Enter", runningEnter: "queue" })).toBe("steer");
		expect(plan({ running: false, runningEnter: "queue" })).toBe("send");
		expect(plan({ running: true, isCommand: true, runningEnter: "queue" })).toBe("command");
		expect(plan({ running: true, shift: true, runningEnter: "queue" })).toBe("newline");
	});
	test("sendKey='mod-enter' inserts newline on plain Enter and sends/steers/queues on Mod+Enter", () => {
		expect(plan({ sendKey: "mod-enter", combo: "Enter" })).toBe("newline");
		expect(plan({ sendKey: "mod-enter", combo: "Enter", running: true })).toBe("newline");
		expect(plan({ sendKey: "mod-enter", combo: "Enter", isCommand: true })).toBe("newline");
		expect(plan({ sendKey: "mod-enter", combo: "Shift+Enter", shift: true })).toBe("newline");
		expect(plan({ sendKey: "mod-enter", combo: "Mod+Enter" })).toBe("send");
		expect(plan({ sendKey: "mod-enter", combo: "Mod+Enter", isCommand: true })).toBe("command");
		expect(plan({ sendKey: "mod-enter", combo: "Mod+Enter", running: true })).toBe("steer");
		expect(plan({ sendKey: "mod-enter", combo: "Mod+Enter", running: true, runningEnter: "queue" })).toBe("queue");
		expect(plan({ sendKey: "mod-enter", combo: "Alt+Enter", running: true })).toBe("queue");
		expect(plan({ sendKey: "mod-enter", combo: "Alt+Enter", running: true, runningEnter: "queue" })).toBe("steer");
		expect(plan({ sendKey: "mod-enter", combo: "Alt+Enter", running: false })).toBe("newline");
		// If queueCombo collides with Mod+Enter, Mod+Enter stays the primary send/running action.
		expect(plan({ sendKey: "mod-enter", combo: "Mod+Enter", queueCombo: "Mod+Enter", running: true })).toBe("steer");
	});
});

describe("shouldDeferEnter", () => {
	test("defers non-shift Enter in enter mode, and only Mod+Enter or active queueCombo in mod-enter mode", () => {
		expect(shouldDeferEnter({ running: false, combo: "Enter", queueCombo: "Alt+Enter", shift: false, sendKey: "enter" })).toBe(true);
		expect(shouldDeferEnter({ running: false, combo: "Shift+Enter", queueCombo: "Alt+Enter", shift: true, sendKey: "enter" })).toBe(false);
		expect(shouldDeferEnter({ running: false, combo: "Enter", queueCombo: "Alt+Enter", shift: false, sendKey: "mod-enter" })).toBe(false);
		expect(shouldDeferEnter({ running: false, combo: "Mod+Enter", queueCombo: "Alt+Enter", shift: false, sendKey: "mod-enter" })).toBe(true);
		expect(shouldDeferEnter({ running: true, combo: "Alt+Enter", queueCombo: "Alt+Enter", shift: false, sendKey: "mod-enter" })).toBe(true);
		expect(shouldDeferEnter({ running: false, combo: "Alt+Enter", queueCombo: "Alt+Enter", shift: false, sendKey: "mod-enter" })).toBe(false);
	});
});

describe("hangulCommit", () => {
	test("Hangul commits send, kana and kanji keep their two presses", () => {
		expect(hangulCommit("녕")).toBe(true);
		expect(hangulCommit("ㅎ")).toBe(true);
		expect(hangulCommit("ᄀ")).toBe(true);
		expect(hangulCommit("かな")).toBe(false);
		expect(hangulCommit("你好")).toBe(false);
		expect(hangulCommit("")).toBe(false);
		expect(hangulCommit(null)).toBe(false);
		expect(hangulCommit(undefined)).toBe(false);
	});
});

describe("Ime", () => {
	test("an Enter during composition acts once the committed syllable has landed", () => {
		const ime = new Ime();
		ime.start();
		expect(ime.composing).toBe(true);
		ime.deferEnter("Enter");
		expect(ime.waiting).toBe(true);
		// the composition ended, but the input carrying the syllable is still to come (Chromium, WebKit)
		expect(ime.end("녕")).toBeNull();
		expect(ime.composing).toBe(false);
		expect(ime.inserted()).toBe("Enter");
		expect(ime.inserted()).toBeNull();
		expect(ime.end("녕")).toBeNull();
	});
	test("a timer ends Hangul composition only when it releases a pending Enter", () => {
		const ime = new Ime();
		ime.start();
		ime.update("ㅇ");
		ime.deferEnter("Alt+Enter");
		expect(ime.release()).toBe("Alt+Enter");
		expect(ime.composing).toBe(false);
		expect(ime.end("ㅇ")).toBeNull();
		ime.start();
		expect(ime.release()).toBeNull();
		expect(ime.composing).toBe(true);
	});
	test("an Enter that confirms a conversion is used up by it", () => {
		const ime = new Ime();
		ime.start();
		ime.deferEnter("Enter");
		expect(ime.end("日本")).toBeNull();
		expect(ime.waiting).toBe(false);
		expect(ime.inserted()).toBeNull();
		expect(ime.end("녕")).toBeNull();
	});
	test("a conversion Enter reported after compositionend, or before it by the timer, never sends", () => {
		const ime = new Ime();
		ime.start();
		ime.update("日本");
		ime.end("日本");
		ime.deferEnter("Enter"); // WebKit: the keydown comes last
		expect(ime.waiting).toBe(false);
		ime.start();
		ime.update("日本");
		ime.deferEnter("Enter");
		expect(ime.release()).toBeNull(); // the timer came before compositionend
		expect(ime.end("日本")).toBeNull();
		expect(ime.waiting).toBe(false);
		ime.start();
		ime.update("한");
		ime.end("한");
		ime.deferEnter("Enter"); // Hangul in the same order still sends
		expect(ime.release()).toBe("Enter");
	});
	test("no deferred Enter, or nothing committed, acts on nothing", () => {
		const ime = new Ime();
		ime.start();
		expect(ime.end("녕")).toBeNull();
		expect(ime.inserted()).toBeNull();
		ime.start();
		ime.deferEnter("Enter");
		expect(ime.end("")).toBe("Enter");
		expect(ime.inserted()).toBeNull();
	});
	test("cancel drops a deferred Enter", () => {
		const ime = new Ime();
		ime.start();
		ime.deferEnter("Enter");
		ime.end("녕");
		ime.cancel();
		expect(ime.waiting).toBe(false);
		expect(ime.inserted()).toBeNull();
	});
});

describe("historyKey", () => {
	const key = (o: object = {}) => ({ key: "ArrowUp", shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, isComposing: false, ...o });
	test("plain arrows with a collapsed selection", () => {
		expect(historyKey(key(), false, true)).toBe(true);
		expect(historyKey(key({ key: "ArrowDown" }), false, true)).toBe(true);
	});
	test("modifiers, IME, a selection or another key are not history", () => {
		for (const o of [{ shiftKey: true }, { altKey: true }, { ctrlKey: true }, { metaKey: true }, { isComposing: true }, { key: "Enter" }]) expect(historyKey(key(o), false, true)).toBe(false);
		expect(historyKey(key(), true, true)).toBe(false);
		expect(historyKey(key(), false, false)).toBe(false);
	});
});

describe("edgeNavKey", () => {
	const key = (o: object = {}) => ({ key: "End", shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, isComposing: false, ...o });

	test("Home/End map to visual line edges on both platforms (with optional Shift)", () => {
		expect(edgeNavKey(key({ key: "Home" }), false, false)).toEqual({ target: "line-start", extend: false });
		expect(edgeNavKey(key({ key: "End" }), false, false)).toEqual({ target: "line-end", extend: false });
		expect(edgeNavKey(key({ key: "Home", shiftKey: true }), false, false)).toEqual({ target: "line-start", extend: true });
		expect(edgeNavKey(key({ key: "End", shiftKey: true }), false, true)).toEqual({ target: "line-end", extend: true });
	});

	test("Ctrl+Home/End map to document edges only on non-Mac", () => {
		expect(edgeNavKey(key({ key: "Home", ctrlKey: true }), false, false)).toEqual({ target: "doc-start", extend: false });
		expect(edgeNavKey(key({ key: "End", ctrlKey: true, shiftKey: true }), false, false)).toEqual({ target: "doc-end", extend: true });
		expect(edgeNavKey(key({ key: "Home", ctrlKey: true }), false, true)).toBeNull();
		expect(edgeNavKey(key({ key: "End", ctrlKey: true }), false, true)).toBeNull();
	});

	test("Meta+Arrow maps to line/document edges only on Mac", () => {
		expect(edgeNavKey(key({ key: "ArrowLeft", metaKey: true }), false, true)).toEqual({ target: "line-start", extend: false });
		expect(edgeNavKey(key({ key: "ArrowRight", metaKey: true, shiftKey: true }), false, true)).toEqual({ target: "line-end", extend: true });
		expect(edgeNavKey(key({ key: "ArrowUp", metaKey: true }), false, true)).toEqual({ target: "doc-start", extend: false });
		expect(edgeNavKey(key({ key: "ArrowDown", metaKey: true, shiftKey: true }), false, true)).toEqual({ target: "doc-end", extend: true });
		expect(edgeNavKey(key({ key: "ArrowRight", metaKey: true }), false, false)).toBeNull();
	});

	test("ignores IME, Alt combos, Meta+Home/End, and non-edge keys", () => {
		expect(edgeNavKey(key(), true, false)).toBeNull();
		expect(edgeNavKey(key({ isComposing: true }), false, false)).toBeNull();
		expect(edgeNavKey(key({ altKey: true }), false, false)).toBeNull();
		expect(edgeNavKey(key({ metaKey: true }), false, true)).toBeNull();
		expect(edgeNavKey(key({ key: "ArrowRight", metaKey: true, ctrlKey: true }), false, true)).toBeNull();
		expect(edgeNavKey(key({ key: "ArrowRight", ctrlKey: true }), false, false)).toBeNull();
		expect(edgeNavKey(key({ key: "a" }), false, false)).toBeNull();
	});
});

describe("prompts", () => {
	const items = [{ kind: "user", text: "a" }, { kind: "assistant" }, { kind: "user", text: "a" }, { kind: "user", text: "  " }, { kind: "user", text: "b\n c" }];
	test("sentPrompts drops blanks and consecutive repeats", () => {
		expect(sentPrompts(items)).toEqual(["a", "b\n c"]);
		expect(sentPrompts(undefined)).toEqual([]);
	});
	test("lastPromptOf is the newest user text on one line", () => {
		expect(lastPromptOf(items)).toBe("b c");
		expect(lastPromptOf([...items, { kind: "assistant" }].slice(0, 3))).toBe("a");
		expect(lastPromptOf([{ kind: "user", text: " x \n y " }])).toBe("x y");
		expect(lastPromptOf(undefined)).toBe("");
	});
	test("a message asked again on another account is not a new prompt of the person's", () => {
		const again = [{ kind: "user", text: "q" }, { kind: "assistant" }, { kind: "user", text: "q", switched: { from: "A", to: "B", reason: "limit" } }];
		expect(sentPrompts(again)).toEqual(["q"]);
		expect(lastPromptOf([{ kind: "user", text: "first" }, { kind: "user", text: "again", switched: {} }])).toBe("first");
	});
});

describe("menuAria", () => {
	const id = (i: number) => `o${i}`;
	test("a closed menu sets nothing", () => expect(menuAria(false, "l", id, 0, 3)).toEqual({}));
	test("open: the field is a combobox pointing at the list and the highlighted option", () => {
		expect(menuAria(true, "l", id, 2, 3)).toEqual({ role: "combobox", "aria-autocomplete": "list", "aria-controls": "l", "aria-expanded": "true", "aria-activedescendant": "o2" });
	});
	test("open with no rows: no active descendant", () => {
		expect(menuAria(true, "l", id, 0, 0)["aria-activedescendant"]).toBeUndefined();
	});
});

describe("shouldDeferEnter with Shift+Enter queueCombo", () => {
	test("defers Shift+Enter mid-IME when Shift+Enter is bound as queueCombo while running (matches enterPlan)", () => {
		expect(shouldDeferEnter({ running: true, combo: "Shift+Enter", queueCombo: "Shift+Enter", shift: true, sendKey: "enter" })).toBe(true);
		expect(shouldDeferEnter({ running: true, combo: "Shift+Enter", queueCombo: "Shift+Enter", shift: true, sendKey: "mod-enter" })).toBe(true);
		// When idle or unbound, Shift+Enter only inserts a newline and must NOT be deferred.
		expect(shouldDeferEnter({ running: false, combo: "Shift+Enter", queueCombo: "Shift+Enter", shift: true, sendKey: "enter" })).toBe(false);
		expect(shouldDeferEnter({ running: true, combo: "Shift+Enter", queueCombo: "Alt+Enter", shift: true, sendKey: "enter" })).toBe(false);
	});
});

describe("typedAfter", () => {
	test("keeps only what was typed after the message left", () => {
		expect(typedAfter("sent text", "sent text")).toBe("");
		expect(typedAfter("sent textnext line", "sent text")).toBe("next line");
		expect(typedAfter("sent text\nsecond", "sent text")).toBe("\nsecond");
	});
	test("the final value wins for replacements, mid-string edits, deletions and undo", () => {
		expect(typedAfter("sent", "sent text")).toBe("sent");
		expect(typedAfter("", "sent text")).toBe("");
		expect(typedAfter("other", "sent text")).toBe("other");
		expect(typedAfter("sXent text", "sent text")).toBe("sXent text");
		expect(typedAfter("anything", "")).toBe("anything");
		expect(typedAfter("sent textX", "sent text")).toBe("X");
		expect(typedAfter("sent text", "sent text")).toBe("");
	});
});

describe("suggestion bindings", () => {
	const key = { code: "Numpad2", key: "2", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false };
	test("only rows in the active list own shortcuts, not the terminal or a covered chat", () => {
		const b = bindingsForSuggestions(DEFAULT_BINDINGS, 3);
		expect(actionFor("Mod+1", b)).toBe("followUpSend1");
		expect(actionFor("Mod+Shift+3", b)).toBe("followUpFill3");
		expect(actionFor("Mod+4", b)).toBeUndefined();
		expect(actionFor("Mod+Shift+5", bindingsForSuggestions(DEFAULT_BINDINGS, 5))).toBe("followUpFill5");
		expect(actionFor("Mod+1", bindingsForSuggestions(b, 0))).toBeUndefined();
	});
	test("rebinding, clearing and an existing user's conflicting binding all survive scoping", () => {
		const prefs = bindingsFrom({ followUpSend1: "Alt+7", followUpFill2: "", settings: "Mod+3", followUpFill3: "Alt+8+K" });
		const b = bindingsForSuggestions(prefs, 3);
		expect(actionFor("Mod+1", b)).toBeUndefined();
		expect(actionFor("Alt+7", b)).toBe("followUpSend1");
		expect(actionFor("Mod+Shift+2", b)).toBeUndefined();
		expect(actionFor("Mod+3", b)).toBe("settings");
		expect(b.followUpSend3).toBe("");
		expect(hasLongerBinding("Alt+8", bindingsForSuggestions(prefs, 2))).toBe(false);
		expect(hasLongerBinding("Alt+8", b)).toBe(true);
		expect(nextChord({ keys: ["8"], mod: false, alt: true, shift: false }, { ...key, code: "KeyK", ctrlKey: false }, b))
			.toEqual({ kind: "run", id: "followUpFill3" });
	});
	test("a reassigned Enter chord bypasses draft submission only for a visible suggestion", () => {
		const b = bindingsFrom({ followUpFill3: "Mod+Enter" });
		expect(followUpOwnsEnter("Mod+Enter", b)).toBe(true);
		expect(followUpOwnsEnter("Mod+Enter", bindingsForSuggestions(b, 2))).toBe(false);
		expect(followUpOwnsEnter("Enter", b)).toBe(false);
		expect(followUpOwnsEnter("Alt+Enter", b)).toBe(false);
	});
	test("keypad aliases follow the assigned digit, not the row number or Num Lock navigation", () => {
		expect(followUpKeypad(key, DEFAULT_BINDINGS)).toBe("followUpSend2");
		expect(followUpKeypad({ ...key, key: "ArrowDown", shiftKey: true }, DEFAULT_BINDINGS)).toBeUndefined();
		expect(followUpKeypad(key, bindingsForSuggestions(DEFAULT_BINDINGS, 1))).toBeUndefined();
		expect(followUpKeypad(key, bindingsFrom({ followUpSend2: "" }))).toBeUndefined();
		expect(followUpKeypad(key, bindingsFrom({ settings: "Mod+2" }))).toBeUndefined();
		expect(followUpKeypad(key, bindingsFrom({ followUpFill1: "Mod+2" }))).toBe("followUpFill1");
	});
});

describe("shortcut hints", () => {
	test("labels keep the action name but omit cleared keys and non-ARIA chords", () => {
		expect(shortcutTitle("Send", "")).toBe("Send");
		expect(shortcutTitle("Send", "F8")).toBe("Send (F8)");
		expect(ariaShortcut("")).toBeUndefined();
		expect(ariaShortcut("Mod+K+L")).toBeUndefined();
		expect(ariaShortcut("Mod+Shift+2", true)).toBe("Meta+Shift+2");
		expect(ariaShortcut("Mod+Shift+2", false)).toBe("Control+Shift+2");
		expect(ariaShortcut("Mod+Period", false)).toBe("Control+.");
		expect(ariaShortcut("Alt+ArrowUp")).toBe("Alt+ArrowUp");
	});
	test("slash favorites yield either arrow independently, including a shortcut prefix", () => {
		expect(favoriteMoveKey("Up", { prevRow: "Alt+ArrowUp" })).toBe("");
		expect(favoriteMoveKey("Down", { prevRow: "Alt+ArrowUp" })).toBe("Alt+ArrowDown");
		expect(favoriteMoveKey("Down", { settings: "Alt+ArrowDown+S" })).toBe("");
	});
	test("send hints follow the primary send preference and text editing rules", () => {
		expect(shownBinding("steer", DEFAULT_BINDINGS, "mod-enter")).toBe("Mod+Enter");
		expect(shownBinding("steer", DEFAULT_BINDINGS, "enter")).toBe("Enter");
		expect(composerBinding("Shift+Enter", false, true)).toBe("Shift+Enter");
		expect(composerBinding("F8", false)).toBe("F8");
		expect(composerBinding("A", false)).toBe("");
		expect(composerBinding("Mod+ArrowLeft", true)).toBe("");
		expect(composerBinding("Mod+ArrowLeft", false)).toBe("Mod+ArrowLeft");
	});
});
