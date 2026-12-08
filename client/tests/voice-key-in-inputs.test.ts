import { describe, expect, test } from "bun:test";
import { isVoiceKeyEvent } from "../src/lib/keys";

const ev = (code: string, m: { ctrl?: boolean; meta?: boolean; alt?: boolean; shift?: boolean } = {}) => ({
	code,
	ctrlKey: !!m.ctrl,
	metaKey: !!m.meta,
	altKey: !!m.alt,
	shiftKey: !!m.shift,
});

describe("isVoiceKeyEvent", () => {
	test("never matches while voice input has no shortcut", () => {
		expect(isVoiceKeyEvent(ev("KeyV"), { voiceInput: "" })).toBe(false);
		expect(isVoiceKeyEvent(ev("KeyV"), {})).toBe(false);
	});

	test("matches the bound combo with its exact modifiers, Ctrl or ⌘ for Mod", () => {
		const b = { voiceInput: "Mod+Shift+Space" };
		expect(isVoiceKeyEvent(ev("Space", { ctrl: true, shift: true }), b)).toBe(true);
		expect(isVoiceKeyEvent(ev("Space", { meta: true, shift: true }), b)).toBe(true);
		expect(isVoiceKeyEvent(ev("Space", { ctrl: true }), b)).toBe(false);
		expect(isVoiceKeyEvent(ev("Space"), b)).toBe(false);
	});

	test("matches a bare key or an F-key binding", () => {
		expect(isVoiceKeyEvent(ev("F9"), { voiceInput: "F9" })).toBe(true);
		expect(isVoiceKeyEvent(ev("Backquote"), { voiceInput: "Backquote" })).toBe(true);
		expect(isVoiceKeyEvent(ev("Backquote", { shift: true }), { voiceInput: "Backquote" })).toBe(false);
	});

	test("does not take another action's key", () => {
		expect(isVoiceKeyEvent(ev("KeyN", { ctrl: true }), { voiceInput: "F9", newChat: "Mod+N" })).toBe(false);
	});
});
