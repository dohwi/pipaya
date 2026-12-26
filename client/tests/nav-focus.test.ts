import { describe, expect, test } from "bun:test";
import { DEFAULT_BINDINGS } from "../src/lib/keys";
import {
	isAltNavImeBypass,
	isNavAction,
	isStepAction,
	isNavShortcutEvent,
	NavChain,
	shouldEdgeNavYield,
	startsNavChord,
} from "../src/lib/nav-focus";
import { appTakesKey } from "../src/lib/terminal";

const key = (
	code: string,
	mods: { ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean; shiftKey?: boolean } = {},
) => ({
	code,
	ctrlKey: !!mods.ctrlKey,
	metaKey: !!mods.metaKey,
	altKey: !!mods.altKey,
	shiftKey: !!mods.shiftKey,
});

const composerEl = (text: string) => ({
	tagName: "DIV",
	isContentEditable: true,
	textContent: text,
	dataset: { composer: "" },
});

describe("NavChain", () => {
	test("marks active only on explicit nav shortcuts and clears immediately", () => {
		const c = new NavChain();
		expect(c.active).toBe(false);
		c.mark();
		expect(c.active).toBe(true);
		c.clear();
		expect(c.active).toBe(false);
	});
});

test("only tab, row and workspace steps can auto-repeat, not history or destructive actions", () => {
	for (const id of ["prevTab", "nextTab", "prevRow", "nextRow", "prevWorkspace", "nextWorkspace"] as const) {
		expect(isStepAction(id)).toBe(true);
		expect(isNavAction(id)).toBe(true);
	}
	for (const id of ["navBack", "navForward", "lastSession", "nextAttention", "closeSession", "newChat", "voiceInput"] as const) {
		expect(isStepAction(id)).toBe(false);
	}
});

describe("isNavAction & startsNavChord", () => {
	test("identifies navigation actions and rejects non-nav actions", () => {
		expect(isNavAction("prevTab")).toBe(true);
		expect(isNavAction("nextTab")).toBe(true);
		expect(isNavAction("prevWorkspace")).toBe(true);
		expect(isNavAction("nextWorkspace")).toBe(true);
		expect(isNavAction("prevRow")).toBe(true);
		expect(isNavAction("nextRow")).toBe(true);
		expect(isNavAction("navBack")).toBe(true);
		expect(isNavAction("navForward")).toBe(true);
		expect(isNavAction("focusUp")).toBe(true);
		expect(isNavAction("cyclePane")).toBe(true);
		expect(isNavAction("cyclePaneBack")).toBe(true);
		expect(isNavAction("newChat")).toBe(false);
		expect(isNavAction("findChat")).toBe(false);
		expect(isNavAction(undefined)).toBe(false);
		expect(isNavAction(null)).toBe(false);
	});

	test("recognizes Mod+B as starting a nav chord when focusLeft/Right/Up/Down are bound", () => {
		expect(startsNavChord("Mod+B", DEFAULT_BINDINGS)).toBe(true);
		expect(startsNavChord("Mod+K", DEFAULT_BINDINGS)).toBe(false);
		expect(startsNavChord("", DEFAULT_BINDINGS)).toBe(false);
		expect(startsNavChord("Mod+B", { toggleSidebar: "Mod+B+B" })).toBe(false);
	});
});

describe("isNavShortcutEvent", () => {
	const arrowBindings = {
		...DEFAULT_BINDINGS,
		prevTab: "Mod+ArrowLeft",
		nextTab: "Mod+ArrowRight",
		prevWorkspace: "Mod+ArrowUp",
		nextWorkspace: "Mod+ArrowDown",
	};

	test("recognizes bound nav shortcuts including custom arrow bindings and nav chord prefixes", () => {
		expect(isNavShortcutEvent(key("ArrowDown", { metaKey: true }), arrowBindings, { mac: true, typing: true })).toBe(true);
		expect(isNavShortcutEvent(key("ArrowUp", { ctrlKey: true }), arrowBindings, { mac: false, typing: true })).toBe(true);
		expect(isNavShortcutEvent(key("KeyB", { ctrlKey: true }), DEFAULT_BINDINGS, { mac: false, typing: true })).toBe(true);
		expect(isNavShortcutEvent(key("BracketRight", { metaKey: true, shiftKey: true }), DEFAULT_BINDINGS, { mac: true, typing: true })).toBe(true);
	});

	test("rejects non-nav shortcuts and bare keys inside text fields or terminals", () => {
		expect(isNavShortcutEvent(key("KeyK", { metaKey: true }), arrowBindings, { mac: true, typing: true })).toBe(false);
		expect(isNavShortcutEvent(key("KeyA"), arrowBindings, { mac: true, typing: true })).toBe(false);
		const bareBindings = { ...DEFAULT_BINDINGS, nextWorkspace: "J" };
		expect(isNavShortcutEvent(key("KeyJ"), bareBindings, { mac: true, typing: true })).toBe(false);
		expect(isNavShortcutEvent(key("KeyJ"), bareBindings, { mac: true, terminal: true })).toBe(false);
		expect(isNavShortcutEvent(key("KeyJ"), bareBindings, { mac: true, typing: false, terminal: false })).toBe(true);
	});

	test("handles Windows/Linux Alt+ArrowLeft/Right fallback only when unbound and outside terminals", () => {
		expect(isNavShortcutEvent(key("ArrowLeft", { altKey: true }), DEFAULT_BINDINGS, { mac: false, typing: true })).toBe(true);
		expect(isNavShortcutEvent(key("ArrowRight", { altKey: true }), DEFAULT_BINDINGS, { mac: false, typing: true })).toBe(true);
		expect(isNavShortcutEvent(key("ArrowLeft", { altKey: true }), DEFAULT_BINDINGS, { mac: true, typing: true })).toBe(false);
		expect(isNavShortcutEvent(key("ArrowLeft", { altKey: true }), DEFAULT_BINDINGS, { mac: false, terminal: true })).toBe(false);
		const reboundNonNav = { ...DEFAULT_BINDINGS, newChat: "Alt+ArrowLeft" };
		expect(isNavShortcutEvent(key("ArrowLeft", { altKey: true }), reboundNonNav, { mac: false, typing: true })).toBe(false);
	});
});

describe("shouldEdgeNavYield", () => {
	const macArrowBindings = {
		...DEFAULT_BINDINGS,
		prevTab: "Mod+ArrowLeft",
		nextTab: "Mod+ArrowRight",
		prevWorkspace: "Mod+ArrowUp",
		nextWorkspace: "Mod+ArrowDown",
	};

	test("yields while navChaining is active even inside a non-empty composer with nativeInputKeys enabled", () => {
		expect(
			shouldEdgeNavYield(key("ArrowDown", { metaKey: true }), {
				bindings: macArrowBindings,
				target: composerEl("unsent draft text"),
				nativeInputKeys: true,
				navChaining: true,
				mac: true,
			}),
		).toBe(true);
	});

	test("yields when nativeInputKeys is disabled or composer is empty, fixing token-chip hijacking", () => {
		expect(
			shouldEdgeNavYield(key("ArrowLeft", { metaKey: true }), {
				bindings: macArrowBindings,
				target: composerEl("@alice hello"),
				nativeInputKeys: false,
				navChaining: false,
				mac: true,
			}),
		).toBe(true);
		expect(
			shouldEdgeNavYield(key("ArrowLeft", { metaKey: true }), {
				bindings: macArrowBindings,
				target: composerEl("\u200b"),
				nativeInputKeys: true,
				navChaining: false,
				mac: true,
			}),
		).toBe(true);
	});

	test("does not yield when user is actively editing non-empty text with nativeInputKeys enabled", () => {
		expect(
			shouldEdgeNavYield(key("ArrowLeft", { metaKey: true }), {
				bindings: macArrowBindings,
				target: composerEl("@alice hello"),
				nativeInputKeys: true,
				navChaining: false,
				mac: true,
			}),
		).toBe(false);
		// Unbound key stays with editor
		expect(
			shouldEdgeNavYield(key("ArrowLeft", { metaKey: true }), {
				bindings: DEFAULT_BINDINGS,
				target: composerEl("@alice hello"),
				nativeInputKeys: false,
				navChaining: true,
				mac: true,
			}),
		).toBe(false);
	});
});

describe("terminal appTakesKey during navChaining", () => {
	const arrowBindings = {
		...DEFAULT_BINDINGS,
		prevTab: "Mod+ArrowLeft",
		nextTab: "Mod+ArrowRight",
		prevWorkspace: "Mod+ArrowUp",
		nextWorkspace: "Mod+ArrowDown",
	};

	test("lets bound modifier navigation shortcuts pass through auto-focused terminals while navChaining is active", () => {
		expect(appTakesKey(key("ArrowDown", { metaKey: true }), arrowBindings, false, true, true, false)).toBe(false);
		expect(appTakesKey(key("ArrowRight", { ctrlKey: true }), arrowBindings, false, true, false, false)).toBe(false);
		expect(appTakesKey(key("BracketLeft", { metaKey: true }), DEFAULT_BINDINGS, false, true, true, false)).toBe(false);

		expect(appTakesKey(key("ArrowDown", { metaKey: true }), arrowBindings, false, true, true, true)).toBe(true);
		expect(appTakesKey(key("ArrowRight", { ctrlKey: true }), arrowBindings, false, true, false, true)).toBe(true);
		expect(appTakesKey(key("BracketLeft", { metaKey: true }), DEFAULT_BINDINGS, false, true, true, true)).toBe(true);
		expect(appTakesKey(key("KeyB", { ctrlKey: true }), DEFAULT_BINDINGS, false, true, false, true)).toBe(true);
	});

	test("never steals plain typing or non-nav keys from a terminal even while navChaining is active", () => {
		expect(appTakesKey(key("KeyA"), { ...arrowBindings, nextWorkspace: "A" }, false, true, true, true)).toBe(false);
		expect(appTakesKey(key("KeyC", { ctrlKey: true }), arrowBindings, false, true, false, true)).toBe(false);
		expect(appTakesKey(key("KeyN", { metaKey: true }), arrowBindings, false, true, true, true)).toBe(false);
	});
});

describe("isAltNavImeBypass", () => {
	test("bypasses stale Korean IME isComposing for non-printable Alt nav keys and excludes Bracket on macOS", () => {
		expect(isAltNavImeBypass(key("ArrowUp", { altKey: true }), false)).toBe(true);
		expect(isAltNavImeBypass(key("ArrowDown", { altKey: true }), true)).toBe(true);
		expect(isAltNavImeBypass(key("BracketLeft", { altKey: true }), false)).toBe(true);
		expect(isAltNavImeBypass(key("BracketLeft", { altKey: true }), true)).toBe(false);
		expect(isAltNavImeBypass(key("Home", { altKey: true }), true)).toBe(true);
		expect(isAltNavImeBypass(key("F6", { altKey: true }), true)).toBe(true);
		expect(isAltNavImeBypass(key("KeyA", { altKey: true }), false)).toBe(false);
		expect(isAltNavImeBypass(key("Digit1", { altKey: true }), false)).toBe(false);
		expect(isAltNavImeBypass(key("ArrowUp"), false)).toBe(false);
		expect(isAltNavImeBypass(key("ArrowUp", { altKey: true, ctrlKey: true }), false)).toBe(false);
	});
});
