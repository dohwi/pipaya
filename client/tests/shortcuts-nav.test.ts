import { describe, expect, test } from "bun:test";
import { pair, pane, paneToward, panesOf, setRatio, splitAt, swap, type Layout } from "../src/lib/layout";
import { adjacentPane, dirPaneCount, needsLook, sessionOrder, sidebarDirs, stepFrom, tabOf } from "../src/lib/nav";
import { registerRenamePlace, renameNow } from "../src/lib/rename-places";
import { ACTIONS, DEFAULT_BINDINGS, MAX_KEYS, RENAME_KEY, actionFor, bindingsOutsidePane, fixedActionFor, buildCombo, chordNext, chordOptions, hasLongerBinding, isNativeTextEditCombo, nextChord, emptyRecording, escapeShouldStop, escapeShouldUnzoom, renameShouldFallThrough, tabComboYieldsFocus, yieldsToNativeTextEdit, OVERLAY_SELECTOR, keyCount, recordKey, recordingCombo, recordingIsEmpty, recordingLabel, undoRecording, type Recording, type TextEditTarget } from "../src/lib/keys";
import type { Group, Session } from "../src/lib/types";
import { hFadeEdges, wheelToHorizontal } from "../src/lib/h-scroll";
import { readFileSync } from "node:fs";

const sess = (id: string, cwd: string, updatedAt: number) => ({ id, cwd, updatedAt }) as Session;
const grp = (id: string, layout: Layout) => ({ id, layout }) as Group;

describe("paneToward", () => {
	// a | b
	const row = pair("a", "b");

	test("moves across a vertical divider", () => {
		expect(paneToward(row, "a", "right")).toBe("b");
		expect(paneToward(row, "b", "left")).toBe("a");
	});

	test("is null at the edge of the group", () => {
		expect(paneToward(row, "a", "left")).toBeNull();
		expect(paneToward(row, "b", "right")).toBeNull();
		expect(paneToward(row, "a", "top")).toBeNull();
		expect(paneToward(row, "a", "bottom")).toBeNull();
	});

	test("an unknown pane has no neighbour", () => {
		expect(paneToward(row, "zzz", "right")).toBeNull();
	});

	// a | b
	//     c      (c is under b)
	const l = splitAt(row, "b", "c", "bottom");

	test("goes up and down inside a column", () => {
		expect(paneToward(l, "b", "bottom")).toBe("c");
		expect(paneToward(l, "c", "top")).toBe("b");
	});

	test("a tall pane reaches the neighbour it faces", () => {
		expect(paneToward(l, "a", "right")).toBe("b"); // a spans both rows; b is the nearer-aligned one (top half centre)
		expect(paneToward(l, "c", "left")).toBe("a");
		expect(paneToward(l, "b", "left")).toBe("a");
	});

	test("does not jump to a pane that is not beside it", () => {
		// a | b over c: nothing is above a, and c is not to the right of a pane that does not overlap it vertically
		const stacked = splitAt(pane("a"), "a", "b", "bottom");
		expect(paneToward(stacked, "a", "right")).toBeNull();
		expect(paneToward(stacked, "a", "bottom")).toBe("b");
	});
});

describe("sessionOrder / stepFrom", () => {
	const sess = (id: string, cwd: string, createdAt: number) => ({ id, cwd, createdAt, updatedAt: 100 - createdAt }) as Session;
	const sessions = [sess("x", "/p/one", 5), sess("y", "/p/two", 9), sess("z", "/p/one", 7), sess("g1", "/p/three", 1), sess("g2", "/p/three", 2)];
	const groups = [grp("G", pair("g1", "g2"))];

	test("directories in the order they were opened; a group is a tab of the directory its panes work in", () => {
		// opened first: /p/three (1), then /p/one (5), then /p/two (9, newest, at the bottom)
		expect(sessionOrder(sessions, groups)).toEqual(["g1", "g2", "x", "z", "y"]);
	});

	test("hand-set directory and tab orders are followed", () => {
		const two = [...sessions, sess("h1", "/p/four", 3), sess("h2", "/p/four", 4)];
		const gs = [grp("G", pair("g1", "g2")), grp("H", pair("h1", "h2"))];
		expect(sessionOrder(two, gs)).toEqual(["g1", "g2", "h1", "h2", "x", "z", "y"]);
		// placed directories come before the ones not placed yet; tabs follow their hand-set order inside a directory
		expect(sessionOrder(two, gs, ["/p/one", "/p/two"], ["z", "x"])).toEqual(["z", "x", "y", "g1", "g2", "h1", "h2"]);
	});

	test("a pinned folder stays listed with no tabs, in its place", () => {
		const ss = [sess("a", "/p/one", 1), sess("b", "/p/two", 2)];
		const paths = (o: Parameters<typeof sidebarDirs>[3]) => sidebarDirs(ss, [], [], o).map((d) => d.path);
		expect(paths({ keep: ["/p/empty"] })).toEqual(["/p/one", "/p/two", "/p/empty"]);
		expect(paths({ keep: ["/p/empty"], dirOrder: ["/p/empty", "/p/one"] })).toEqual(["/p/empty", "/p/one", "/p/two"]);
		expect(sidebarDirs(ss, [], [], { keep: ["/p/one"] }).find((d) => d.path === "/p/one")!.tabs).toHaveLength(1);
		expect(sidebarDirs([], [], [], { keep: ["/p/empty"] })).toEqual([{ path: "/p/empty", tabs: [] }]);
	});

	test("a group stays in the folder it was first listed under while a pane still works there", () => {
		const ss = [sess("a", "/p/one", 1), sess("b", "/p/two", 2), sess("c", "/p/two", 3)];
		const g = [grp("G", pair("a", "b"))];
		const dirsOf = (gd?: Record<string, string>) => sidebarDirs(ss, g, [], { groupDir: gd }).map((d) => [d.path, d.tabs.map((t) => t.id)]);
		expect(dirsOf()).toEqual([["/p/one", ["G"]], ["/p/two", ["c"]]]);
		// by tie the first pane (/p/one) wins; pinned to /p/two it stays there
		expect(sidebarDirs(ss, g, [], { groupDir: { G: "/p/two" } }).map((d) => d.path)).toEqual(["/p/two"]);
		// the pinned folder is gone from the group: falls back to the majority
		expect(sidebarDirs(ss, g, [], { groupDir: { G: "/p/gone" } }).map((d) => d.path)).toEqual(["/p/one", "/p/two"]);
	});

	test("a pane whose session is gone is skipped", () => {
		expect(sessionOrder(sessions.filter((s) => s.id !== "g2"), groups)).toEqual(["g1", "x", "z", "y"]);
	});

	test("steps forward and back, wrapping at both ends", () => {
		const order = ["a", "b", "c"];
		expect(stepFrom(order, "a", 1)).toBe("b");
		expect(stepFrom(order, "c", 1)).toBe("a");
		expect(stepFrom(order, "a", -1)).toBe("c");
		expect(stepFrom(order, "b", -1)).toBe("a");
	});

	test("from a new chat, forward starts at the first and back at the last", () => {
		expect(stepFrom(["a", "b", "c"], null, 1)).toBe("a");
		expect(stepFrom(["a", "b", "c"], null, -1)).toBe("c");
		expect(stepFrom(["a", "b", "c"], "gone", 1)).toBe("a");
	});

	test("nothing to step to in an empty list", () => {
		expect(stepFrom([], null, 1)).toBeNull();
	});
});

describe("shortcut catalogue", () => {
	test("ids are unique", () => {
		const ids = ACTIONS.map((a) => a.id);
		expect(new Set(ids).size).toBe(ids.length);
	});

	test("every action has a label and a default entry", () => {
		for (const a of ACTIONS) {
			expect(a.label.length).toBeGreaterThan(0);
			expect(a.id in DEFAULT_BINDINGS).toBe(true);
		}
	});

	test("default combos do not collide", () => {
		const bound = ACTIONS.map((a) => a.default).filter(Boolean);
		expect(new Set(bound).size).toBe(bound.length);
	});

	test("default combos stay within the key limit", () => {
		for (const a of ACTIONS) expect(keyCount(a.default)).toBeLessThanOrEqual(MAX_KEYS);
	});

	test("modifiers do not count against the three-key limit", () => {
		const all = { mod: true, alt: true, shift: true };
		expect(buildCombo(all, ["K"])).toBe("Mod+Alt+Shift+K");
		expect(keyCount(buildCombo(all, ["L", "J", "K"]))).toBe(3);
		expect(buildCombo({ mod: true, alt: false, shift: false }, ["L", "J", "K"])).toBe("Mod+L+J+K"); // order pressed is kept
		expect(keyCount(buildCombo(all, ["A", "B", "C", "D"]))).toBe(4); // one too many: rejected by the recorder and the handler
	});

	test("a new chat and starting over are two actions", () => {
		const by = Object.fromEntries(ACTIONS.map((a) => [a.id, a]));
		expect(by.newChat.default).toBe("Mod+N");
		expect(by.clearChat.default).toBe("");
		expect(by.clearChat.fixed).toBeUndefined(); // rebindable like the rest
		expect(by.newChat.group).toBe("general");
		expect(by.clearChat.group).toBe("general");
	});

	test("closing and reopening a closed chat pair up in general", () => {
		const by = Object.fromEntries(ACTIONS.map((a) => [a.id, a]));
		expect(by.closeSession.default).toBe("Mod+D");
		expect(by.reopenSession.default).toBe("Mod+Shift+T");
		expect(by.reopenSession.fixed).toBeUndefined();
		expect(by.reopenSession.group).toBe("general");
	});

	test("stopping the agent is fixed to Esc", () => {
		const stop = ACTIONS.find((a) => a.id === "stop")!;
		expect(stop.default).toBe("Escape");
		expect(stop.fixed).toBe(true);
		expect(ACTIONS.filter((a) => a.id !== "stop" && a.default === "Escape")).toEqual([]);
		expect(ACTIONS.filter((a) => a.fixed).map((a) => a.id)).toEqual(["renameTab", "stop", "steer"]);
	});

	test("renaming is fixed to F2, shown in Settings, and no other action can take it", () => {
		const rename = ACTIONS.find((a) => a.id === "renameTab")!;
		expect(rename.default).toBe(RENAME_KEY);
		expect(rename.fixed).toBe(true);
		expect(ACTIONS.filter((a) => a.id !== "renameTab" && a.default === RENAME_KEY)).toEqual([]);
		expect(fixedActionFor("F2")).toBe("renameTab");
		expect(fixedActionFor("Escape")).toBe("stop");
		expect(fixedActionFor("Mod+B")).toBeUndefined();
		expect(fixedActionFor("")).toBeUndefined();
	});

	test("default shortcuts are unique, and none takes a key text fields or the OS use", () => {
		const bound = ACTIONS.map((a) => a.default).filter(Boolean);
		expect(new Set(bound).size).toBe(bound.length);
		// Alt+arrows move by word / paragraph in a macOS text field; Mod+Alt+arrows switch workspaces in GNOME
		for (const combo of bound) expect(combo).not.toMatch(/^(Mod\+)?Alt\+Arrow/);
		// a prefix key must not also be its own single-key shortcut elsewhere by accident (Ctrl+B waits for its next key)
		for (const combo of bound) if (combo.startsWith("Mod+B+")) expect(combo.split("+").length).toBe(3);
	});

	test("split chords share the layout prefix", () => {
		expect(DEFAULT_BINDINGS.splitRight).toBe("Mod+B+V");
		expect(DEFAULT_BINDINGS.splitDown).toBe("Mod+B+H");
		expect(DEFAULT_BINDINGS.splitTerminalRight).toBe("Mod+B+T");
		expect(DEFAULT_BINDINGS.splitTerminal).toBe("");
		expect(DEFAULT_BINDINGS.arrangePanes).toBe("Mod+B+Space");
		// layout selection is merged into arrangePanes rather than a separate shortcut
		expect(ACTIONS.some((a) => (a.id as string) === "chooseLayout")).toBe(false);
	});

	test("history navigation binds Mod+[ and Mod+] without colliding with tab/workspace/row stepping", () => {
		expect(DEFAULT_BINDINGS.navBack).toBe("Mod+BracketLeft");
		expect(DEFAULT_BINDINGS.navForward).toBe("Mod+BracketRight");
	});

	test("fold-all shortcuts sit right after toggleSidebar on Mod+B chords and show in the waiting strip", () => {
		const ids = ACTIONS.map((a) => a.id);
		expect(ids.indexOf("collapseAllSidebar")).toBe(ids.indexOf("toggleSidebar") + 1);
		expect(ids.indexOf("expandAllSidebar")).toBe(ids.indexOf("toggleSidebar") + 2);
		expect(DEFAULT_BINDINGS.collapseAllSidebar).toBe("Mod+B+BracketLeft");
		expect(DEFAULT_BINDINGS.expandAllSidebar).toBe("Mod+B+BracketRight");
		expect(ACTIONS.find((a) => a.id === "collapseAllSidebar")!.group).toBe("general");
		expect(ACTIONS.find((a) => a.id === "expandAllSidebar")!.group).toBe("general");
		const opts = chordOptions({ mod: true, alt: false, shift: false, keys: ["B"] }, DEFAULT_BINDINGS);
		expect(opts).toContainEqual({ id: "collapseAllSidebar", rest: "[" });
		expect(opts).toContainEqual({ id: "expandAllSidebar", rest: "]" });
		expect(actionFor("Mod+B+BracketLeft", DEFAULT_BINDINGS)).toBe("collapseAllSidebar");
	});

	test("the current tab pin shortcut appears after Mod+B and can be rebound", () => {
		const prefix = { mod: true, alt: false, shift: false, keys: ["B"] };
		expect(chordOptions(prefix, DEFAULT_BINDINGS)).toContainEqual({ id: "toggleTabPin", rest: "P" });
		expect(actionFor("Mod+B+P", DEFAULT_BINDINGS)).toBe("toggleTabPin");
		const moved = { ...DEFAULT_BINDINGS, toggleTabPin: "Alt+P" };
		expect(actionFor("Mod+B+P", moved)).toBeUndefined();
		expect(actionFor("Alt+P", moved)).toBe("toggleTabPin");
	});

	test("the waiting strip folds the four Ctrl+B arrows into one option, and keeps every other one", () => {
		const prefix = { mod: true, alt: false, shift: false, keys: ["B"] };
		const opts = chordOptions(prefix, DEFAULT_BINDINGS);
		expect(opts.filter((o) => o.id === "focusArrows")).toEqual([{ id: "focusArrows", rest: "← ↑ → ↓" }]);
		expect(opts.some((o) => o.id === "focusLeft")).toBe(false);
		expect(opts.length).toBe(chordNext(prefix, DEFAULT_BINDINGS).length - 3);
		expect(opts.length).toBeGreaterThan(0); // ChordStrip lists every option and scrolls sideways when they overflow
		// one arrow moved elsewhere: nothing is folded, each move is listed on its own
		const moved = { ...DEFAULT_BINDINGS, focusUp: "Mod+B+K" };
		expect(chordOptions(prefix, moved).some((o) => o.id === "focusArrows")).toBe(false);
	});

	test("effort and speed shortcuts have distinct default keys", () => {
		expect(actionFor("Shift+Tab", DEFAULT_BINDINGS)).toBe("cycleThinking");
		expect(ACTIONS.find((a) => a.id === "cycleThinking")!.hint).toContain("Minimal → … → Max");
		expect(actionFor("Mod+Shift+Slash", DEFAULT_BINDINGS)).toBe("cycleSpeed");
		for (const id of ["cycleThinking", "cycleSpeed"] as const) {
			expect(ACTIONS.filter((a) => a.default === DEFAULT_BINDINGS[id])).toHaveLength(1);
			expect(ACTIONS.find((a) => a.id === id)!.group).toBe("model");
		}
	});

	test("Shift+Tab cycles the thinking level from the composer only; elsewhere it moves focus back", () => {
		const composer = { tagName: "DIV", isContentEditable: true, dataset: { composer: "" } };
		expect(tabComboYieldsFocus("Shift+Tab", composer)).toBe(false);
		expect(tabComboYieldsFocus("Shift+Tab", { tagName: "TEXTAREA", dataset: { composer: "" } })).toBe(false);
		expect(tabComboYieldsFocus("Shift+Tab", { tagName: "BODY" })).toBe(false);
		expect(tabComboYieldsFocus("Shift+Tab", null)).toBe(false);
		expect(tabComboYieldsFocus("Shift+Tab", { tagName: "BUTTON" })).toBe(true); // a sidebar row
		expect(tabComboYieldsFocus("Shift+Tab", { tagName: "INPUT" })).toBe(true); // find bar, rename field
		expect(tabComboYieldsFocus("Tab", { tagName: "A" })).toBe(true);
		expect(tabComboYieldsFocus("Mod+Shift+Tab", { tagName: "BUTTON" })).toBe(false); // a real chord stays global
		expect(tabComboYieldsFocus("Mod+B+B", { tagName: "BUTTON" })).toBe(false);
	});

	test("steering is fixed to Enter; queueing is rebindable (Alt+Enter by default)", () => {
		const steer = ACTIONS.find((a) => a.id === "steer")!;
		expect(steer.default).toBe("Enter");
		expect(steer.fixed).toBe(true);
		const queue = ACTIONS.find((a) => a.id === "queueMessage")!;
		expect(queue.default).toBe("Alt+Enter");
		expect(queue.fixed).toBeUndefined();
	});

	test("file focus keeps global shortcuts but not conversation actions or their chord prefixes", () => {
		const all = { ...DEFAULT_BINDINGS, retry: "Mod+Y+R", clearChat: "Alt+R", focusInput: "Mod+L" };
		const file = bindingsOutsidePane(all, "file");
		for (const id of ["stop", "renameTab", "queueMessage", "cycleThinking", "clearChat", "followUpSend1", "findInChat", "scrollTop", "splitRight", "zoomPane"] as const) {
			expect(file[id]).toBe("");
		}
		expect(hasLongerBinding("Mod+Y", file)).toBe(false);
		expect(hasLongerBinding("Mod+Y", all)).toBe(true);
		expect(actionFor("Mod+D", file)).toBe("closeSession");
		expect(actionFor("Mod+D", bindingsOutsidePane(all, "tree"))).toBeUndefined();
		for (const scope of ["split", "tree"] as const) {
			const visible = bindingsOutsidePane(all, scope);
			expect(actionFor("Mod+L", visible)).toBe("focusInput");
			expect(actionFor("F6", visible)).toBe("cyclePane");
			expect(actionFor("Mod+B+ArrowLeft", visible)).toBe("focusLeft");
			expect(visible.swapPaneNext).toBe("");
		}
		expect(file.focusInput).toBe("");
		expect(file.cyclePane).toBe("");
		expect(actionFor("Mod+B+F", file)).toBe("toggleFiles");
		expect(actionFor("Mod+B+1", file)).toBe("tab1");
		expect(actionFor("Mod+Comma", file)).toBe("settings");
	});

	test("find keeps its toggle but menus, rename and search cannot submit or close a chat", () => {
		const all = { ...DEFAULT_BINDINGS, queueMessage: "Mod+Y+Q" };
		for (const scope of ["find", "control", "covered"] as const) {
			const keys = bindingsOutsidePane(all, scope);
			expect(hasLongerBinding("Mod+Y", keys)).toBe(false);
			expect(actionFor("Mod+Shift+Enter", keys)).toBeUndefined();
			expect(actionFor("Mod+D", keys)).toBeUndefined();
			expect(actionFor("Mod+F", keys)).toBe(scope === "find" ? "findInChat" : undefined);
			expect(actionFor("Mod+Comma", keys)).toBe("settings");
		}
	});

	test("Esc stops the agent only when nothing else is using it", () => {
		const composer = { tagName: "DIV", isContentEditable: true, dataset: { composer: "" } };
		const base = { busy: true, overlayOpen: false, target: composer };
		expect(escapeShouldStop(base)).toBe(true);
		expect(escapeShouldStop({ ...base, target: { tagName: "TEXTAREA", dataset: { composer: "" } } })).toBe(true);
		expect(escapeShouldStop({ ...base, target: { tagName: "BODY" } })).toBe(true);
		expect(escapeShouldStop({ ...base, target: null })).toBe(true);
		expect(escapeShouldStop({ ...base, busy: false })).toBe(false); // nothing running
		expect(escapeShouldStop({ ...base, overlayOpen: true })).toBe(false); // Esc closes the dialog instead
		expect(escapeShouldStop({ ...base, target: { tagName: "INPUT" } })).toBe(false); // rename field, search box
		expect(escapeShouldStop({ ...base, target: { tagName: "TEXTAREA", dataset: {} } })).toBe(false);
		expect(escapeShouldStop({ ...base, target: { tagName: "DIV", isContentEditable: true } })).toBe(false);
	});

	test("F2 renames the open conversation when a click left focus on the body (macOS webviews do not focus a button)", () => {
		const base = { key: "F2", defaultPrevented: false, repeat: false, mod: false, target: { tagName: "BODY" }, inTerminal: false, overlayOpen: false, recording: false, renaming: false };
		expect(renameShouldFallThrough(base)).toBe(true);
		expect(renameShouldFallThrough({ ...base, target: null })).toBe(true);
		expect(renameShouldFallThrough({ ...base, key: "F3" })).toBe(false);
		expect(renameShouldFallThrough({ ...base, defaultPrevented: true })).toBe(false); // a row took it
		expect(renameShouldFallThrough({ ...base, repeat: true })).toBe(false);
		expect(renameShouldFallThrough({ ...base, mod: true })).toBe(false); // Shift+F2 and friends are not rename
		expect(renameShouldFallThrough({ ...base, inTerminal: true })).toBe(false); // the shell gets F2
		expect(renameShouldFallThrough({ ...base, overlayOpen: true })).toBe(false); // a dialog or menu is open
		expect(renameShouldFallThrough({ ...base, recording: true })).toBe(false); // recording a shortcut in Settings
		expect(renameShouldFallThrough({ ...base, renaming: true })).toBe(false); // already renaming
		expect(renameShouldFallThrough({ ...base, target: { tagName: "INPUT" } })).toBe(false);
		expect(renameShouldFallThrough({ ...base, target: { tagName: "TEXTAREA" } })).toBe(false);
		expect(renameShouldFallThrough({ ...base, target: { tagName: "TEXTAREA", dataset: { composer: "" } } })).toBe(true); // the composer takes focus on a switch
		expect(renameShouldFallThrough({ ...base, target: { tagName: "DIV", isContentEditable: true, dataset: { composer: "" } } })).toBe(true);
		expect(renameShouldFallThrough({ ...base, target: { tagName: "SELECT" } })).toBe(false);
		expect(renameShouldFallThrough({ ...base, target: { tagName: "DIV", isContentEditable: true } })).toBe(false);
	});

	test("Esc shrinks the zoomed pane only when nothing else uses it", () => {
		expect(escapeShouldUnzoom({ overlayOpen: false, target: { tagName: "BODY" } })).toBe(true);
		expect(escapeShouldUnzoom({ overlayOpen: false, target: { tagName: "TEXTAREA", dataset: { composer: "" } } })).toBe(true); // the input box
		expect(escapeShouldUnzoom({ overlayOpen: false, target: { tagName: "DIV", isContentEditable: true, dataset: { composer: "" } } })).toBe(true);
		expect(escapeShouldUnzoom({ overlayOpen: false, target: { tagName: "DIV", isContentEditable: true } })).toBe(false);
		expect(escapeShouldUnzoom({ overlayOpen: true, target: { tagName: "BODY" } })).toBe(false); // a menu closes first
		expect(escapeShouldUnzoom({ overlayOpen: false, target: { tagName: "INPUT" } })).toBe(false); // a rename field cancels
	});
	test("an open context menu counts as an overlay: its Esc closes it, not the zoomed pane or the agent", () => {
		expect(OVERLAY_SELECTOR).toContain('[role="menu"]');
		expect(OVERLAY_SELECTOR).toContain('[role="dialog"]');
	});
});

describe("settings navigation", () => {
	test("roving keys follow the axis of the list", async () => {
		const { axisKey } = await import("../src/lib/roving");
		// a vertical list: up/down move, left/right do nothing
		expect(axisKey("ArrowDown", "y")).toBe("ArrowRight");
		expect(axisKey("ArrowUp", "y")).toBe("ArrowLeft");
		expect(axisKey("ArrowRight", "y")).toBe("");
		// a row: unchanged
		expect(axisKey("ArrowRight", "x")).toBe("ArrowRight");
		expect(axisKey("ArrowDown", "x")).toBe("ArrowDown");
		// both (a column that becomes a row on a phone)
		expect(axisKey("ArrowDown", "both")).toBe("ArrowRight");
		expect(axisKey("ArrowLeft", "both")).toBe("ArrowLeft");
		expect(axisKey("Home", "y")).toBe("Home");
	});

	test("settings pieces compile", async () => {
		const { compile } = await import("svelte/compiler");
		for (const f of ["settings/Settings", "server/ServerForm", "ui/Switch", "ui/Accordion", "extensions/Extensions", "settings/Shortcuts"]) {
			const source = await Bun.file(`src/components/${f}.svelte`).text();
			expect(() => compile(source, { filename: `${f}.svelte`, generate: "client" }), f).not.toThrow();
		}
	});
});

describe("recording a shortcut key by key", () => {
	const ev = (code: string, mods: Partial<{ ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean }> = {}) => ({ code, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...mods });
	const press = (r: Recording, ...events: ReturnType<typeof ev>[]) => events.reduce((acc, e) => recordKey(acc, e).next, r);

	test("keys pile up in the order they were pressed, even when released in between", () => {
		const r = press(emptyRecording(), ev("KeyJ"), ev("KeyK"), ev("KeyL"));
		expect(r.keys).toEqual(["J", "K", "L"]);
		expect(recordingLabel(r)).toBe("J+K+L");
		expect(recordingCombo(r)).toBe("J+K+L");
		expect(recordingCombo(press(emptyRecording(), ev("KeyL"), ev("KeyJ")))).toBe("L+J"); // saved in the order pressed
	});
	test("modifiers are kept on the way and shown first", () => {
		const r = press(emptyRecording(), ev("ControlLeft", { ctrlKey: true }), ev("ShiftLeft", { ctrlKey: true, shiftKey: true }), ev("KeyK", { ctrlKey: true, shiftKey: true }));
		expect(recordingCombo(r)).toBe("Mod+Shift+K");
		expect(r.keys).toEqual(["K"]);
	});
	test("a modifier let go before the next key still counts (it was part of what the user built)", () => {
		const r = press(emptyRecording(), ev("AltLeft", { altKey: true }), ev("KeyA"));
		expect(recordingCombo(r)).toBe("Alt+A");
	});
	test("a fourth plain key is refused and leaves the recording as it was", () => {
		const three = press(emptyRecording(), ev("KeyA"), ev("KeyB"), ev("KeyC"));
		const out = recordKey(three, ev("KeyD"));
		expect(out.rejected).toBe(true);
		expect(out.next).toBe(three);
		expect(recordKey(three, ev("KeyB")).rejected).toBe(true); // a repeat is a fourth press too
	});
	test("the same key twice is recorded twice: Ctrl+B+B", () => {
		const r = press({ ...emptyRecording(), mod: true }, ev("KeyB"), ev("KeyB"));
		expect(r.keys).toEqual(["B", "B"]);
		expect(recordingCombo(r)).toBe("Mod+B+B");
	});
	test("digits and numpad keys use the same names as the app's handler", () => {
		expect(press(emptyRecording(), ev("Digit1"), ev("Period")).keys).toEqual(["1", "Period"]);
	});
	test("Backspace removes the last key, then the modifiers", () => {
		let r = press(emptyRecording(), ev("ControlLeft", { ctrlKey: true }), ev("KeyA", { ctrlKey: true }), ev("KeyB", { ctrlKey: true }));
		r = undoRecording(r);
		expect(recordingCombo(r)).toBe("Mod+A");
		r = undoRecording(undoRecording(r));
		expect(recordingIsEmpty(r)).toBe(true);
	});
	test("modifiers alone make no shortcut", () => {
		const r = press(emptyRecording(), ev("ControlLeft", { ctrlKey: true }));
		expect(r.keys).toEqual([]);
		expect(recordingIsEmpty(r)).toBe(false);
	});
});

describe("shortcut combinations", () => {
	test("two plain keys, with or without a modifier, make distinct saved combos", () => {
		const none = { mod: false, alt: false, shift: false };
		expect(buildCombo(none, ["B", "A"])).toBe("B+A");
		expect(buildCombo({ ...none, mod: true }, ["B", "A"])).toBe("Mod+B+A");
		expect(buildCombo({ ...none, mod: true, shift: true }, ["C", "A", "B"])).toBe("Mod+Shift+C+A+B");
	});

	const none = { mod: false, alt: false, shift: false };
	const key = (code: string, o: Partial<typeof none> = {}) => ({ code, ctrlKey: !!o.mod, metaKey: false, altKey: !!o.alt, shiftKey: !!o.shift });
	const bound = { toggleSidebar: "Mod+B", newChat: "Mod+B+C", retry: "Mod+B+D", workdir: "Alt+N" };
	const prefix = { ...none, mod: true, keys: ["B"] };

	test("Ctrl+B then C completes Mod+B+C, with no time limit and without Ctrl still held", () => {
		expect(nextChord(prefix, key("KeyC"), bound)).toEqual({ kind: "run", id: "newChat" });
	});
	test("a key that leads nowhere ends the chord and runs nothing", () => {
		expect(nextChord(prefix, key("KeyX"), bound)).toEqual({ kind: "none", combo: "Mod+B+X" });
	});
	test("Ctrl+B then B completes Mod+B+B, and the plain Mod+B waits for it", () => {
		const twice = { toggleSidebar: "Mod+B", newChat: "Mod+B+B" };
		expect(hasLongerBinding("Mod+B", twice)).toBe(true);
		expect(hasLongerBinding("Mod+B+B", twice)).toBe(false);
		expect(nextChord(prefix, key("KeyB"), twice)).toEqual({ kind: "run", id: "newChat" });
		expect(chordNext(prefix, twice).map((n) => n.rest)).toEqual(["B"]);
	});
	test("Ctrl+B waits when only Ctrl+B+B and Ctrl+B+C are bound, and Ctrl+B itself is unbound", () => {
		const longOnly = { newChat: "Mod+B+B", retry: "Mod+B+C" };
		expect(actionFor("Mod+B", longOnly)).toBeUndefined();
		expect(hasLongerBinding("Mod+B", longOnly)).toBe(true);
		expect(nextChord(prefix, key("KeyB"), longOnly)).toEqual({ kind: "run", id: "newChat" });
		expect(nextChord(prefix, key("KeyC"), longOnly)).toEqual({ kind: "run", id: "retry" });
		expect(chordNext(prefix, longOnly).map((n) => n.rest).sort()).toEqual(["B", "C"]);
	});
	test("B+B is not B+C: a repeated key only matches a binding that has it twice", () => {
		expect(hasLongerBinding("Mod+B", { a: "Mod+B+C" })).toBe(true);
		expect(hasLongerBinding("Mod+B+B", { a: "Mod+B+C" })).toBe(false);
		expect(nextChord(prefix, key("KeyB"), { toggleSidebar: "Mod+B", newChat: "Mod+B+C" })).toEqual({ kind: "none", combo: "Mod+B+B" });
	});
	test("a chord can keep waiting while a longer one is still possible", () => {
		const longer = { toggleSidebar: "Mod+B", newChat: "Mod+B+C", retry: "Mod+B+C+D" };
		expect(nextChord(prefix, key("KeyC"), longer)).toEqual({ kind: "wait", prefix: { ...prefix, keys: ["B", "C"] } });
	});
	test("lists what can follow a waiting chord", () => {
		expect(chordNext(prefix, bound).map((n) => n.rest).sort()).toEqual(["C", "D"]);
		expect(chordNext({ ...none, alt: true, keys: ["N"] }, bound)).toEqual([]);
	});
	test("a shortcut that starts a longer one is told apart, so it can wait for the next key", () => {
		const b = { a: "Mod+B", b: "Mod+B+C", c: "Alt+B+C", d: "" };
		expect(hasLongerBinding("Mod+B", b)).toBe(true);
		expect(hasLongerBinding("Mod+B+C", b)).toBe(false);
		expect(hasLongerBinding("Alt+B", b)).toBe(true);
		expect(hasLongerBinding("Shift+B", b)).toBe(false); // other modifiers: not a prefix
		expect(hasLongerBinding("Mod+C", b)).toBe(false); // C is only the second key of Mod+B+C: Ctrl+C alone starts nothing
	});
	test("Ctrl+V alone does not start Ctrl+B+V; only the first key is a prefix", () => {
		const b = { toggleSidebar: "Mod+B", newChat: "Mod+B+V" };
		expect(hasLongerBinding("Mod+V", b)).toBe(false);
		expect(hasLongerBinding("Mod+B", b)).toBe(true);
		expect(nextChord(prefix, key("KeyV"), b)).toEqual({ kind: "run", id: "newChat" });
	});
	test("keys held together match in any order, chords only in the order pressed", () => {
		const b = { newChat: "J+K+L", retry: "Mod+B+V" };
		expect(actionFor("L+J+K", b, true)).toBe("newChat");
		expect(actionFor("Mod+V+B", b, false)).toBeUndefined();
		expect(actionFor("Mod+B+V", b)).toBe("retry");
	});
});

describe("needsLook", () => {
	const order = ["a", "b", "c", "d"];
	const none = { awaiting: {}, failed: {}, unread: {} };
	test("a question beats a failure, a failure beats an unseen finish, whatever the order", () => {
		expect(needsLook(order, { awaiting: { d: 1 }, failed: { c: true }, unread: { b: true } }, null)).toBe("d");
		expect(needsLook(order, { ...none, failed: { c: true }, unread: { b: true } }, null)).toBe("c");
		expect(needsLook(order, { ...none, unread: { b: true, d: true } }, null)).toBe("b");
	});
	test("skips the open session and returns null when nothing needs a look", () => {
		expect(needsLook(order, { ...none, awaiting: { a: 2 } }, "a")).toBeNull();
		expect(needsLook(order, none, null)).toBeNull();
		expect(needsLook(order, { ...none, awaiting: { a: 0 }, unread: { c: true } }, "b")).toBe("c");
	});
});

describe("hand-ordered tabs", () => {
	const all = [sess("a", "/p", 3), sess("b", "/p", 2), sess("c", "/p", 1)];
	test("a placed order wins inside a directory, and prev/next follows it", () => {
		expect(sessionOrder(all, [], [], [], [])).toEqual(["a", "b", "c"]);
		expect(sessionOrder(all, [], [], ["c", "a", "b"])).toEqual(["c", "a", "b"]);
	});
	test("tabs not placed yet come after the placed ones, like a new editor tab", () => {
		expect(sessionOrder(all, [], [], ["c", "b"])).toEqual(["c", "b", "a"]);
	});
});

describe("sidebarDirs / tabOf", () => {
	const sessions = [sess("a", "/w", 1), sess("b", "/w", 2), sess("c", "/x", 3), sess("d", "/w", 4)];
	test("a group lands in the directory most of its panes work in", () => {
		const dirs = sidebarDirs(sessions, [grp("G", pair("c", "b"))]);
		// two dirs: /w holds a, d and the group (b in /w, c in /x: a tie goes to the first pane, c -> /x)
		expect(dirs.find((d) => d.path === "/x")!.tabs.map((t) => t.id)).toEqual(["G"]);
		const three = sidebarDirs(sessions, [grp("G", splitAt(pair("c", "b"), "b", "d", "right"))]);
		// same age: groups first
		expect(three.find((d) => d.path === "/w")!.tabs.map((t) => t.id)).toEqual(["G", "a"]);
	});
	test("tabOf finds the tab of a pane or of a group id", () => {
		const dirs = sidebarDirs(sessions, [grp("G", pair("a", "b"))]);
		expect(tabOf(dirs, "b")?.tab.id).toBe("G");
		expect(tabOf(dirs, "G")?.dir.path).toBe("/w");
		expect(tabOf(dirs, "d")?.tab.kind).toBe("session");
		expect(tabOf(dirs, "zz")).toBeNull();
	});
	test("search keeps a group with a matching member, showing only that member", () => {
		const dirs = sidebarDirs(sessions, [grp("G", pair("a", "b"))], [], { match: (s) => s.id === "b" });
		const g = dirs[0]!.tabs[0]!;
		expect(g.kind === "group" && g.members.map((m) => m.id)).toEqual(["b"]);
	});
	test("dirPaneCount counts each group member alongside standalone tabs", () => {
		const three = splitAt(pair("a", "b"), "b", "d", "right");
		const dirs = sidebarDirs([sess("a", "/w", 1), sess("b", "/w", 2), sess("d", "/w", 3), sess("e", "/w", 4)], [grp("G", three)]);
		expect(dirs).toHaveLength(1);
		expect(dirs[0]!.tabs).toHaveLength(2);
		expect(dirPaneCount(dirs[0]!)).toBe(4);
		expect(dirPaneCount({ path: "/empty", tabs: [] })).toBe(0);
	});
});

describe("F2 renames the open thing", () => {
	test("the sidebar row wins while it shows; the header title takes it when the sidebar has nothing", () => {
		const made: string[] = [];
		const offTitle = registerRenamePlace({ order: 1, open: () => ({ id: "s1", title: "one" }), start: (id, title) => made.push(`title:${id}:${title}`) });
		const offEmptyRow = registerRenamePlace({ order: 0, open: () => null, start: (id, title) => made.push(`row:${id}:${title}`) });
		let now = renameNow();
		expect(now?.target).toEqual({ id: "s1", title: "one" });
		now?.place.start(now.target.id, now.target.title);
		expect(made).toEqual(["title:s1:one"]);
		offEmptyRow();
		const offRow = registerRenamePlace({ order: 0, open: () => ({ id: "g1", title: "grp" }), start: (id, title) => made.push(`row:${id}:${title}`) });
		now = renameNow();
		expect(now?.target).toEqual({ id: "g1", title: "grp" });
		offRow();
		offTitle();
		expect(renameNow()).toBeUndefined();
	});

	test("a click picks the place it landed in, and an empty one falls back to the order", () => {
		const place = (order: number, zone: string | undefined, title: string) => ({
			order,
			zone,
			open: () => (title ? { id: `id${order}`, title } : null),
			start: () => {},
		});
		const click = (zone: string) => ({ closest: (sel: string) => (sel === zone ? {} : null) }) as unknown as Element;
		const offRow = registerRenamePlace(place(0, '[data-part="sidebar"]', "row"));
		const offStrip = registerRenamePlace(place(1, '[data-part="tabbar"]', "tab"));
		const offPane = registerRenamePlace(place(3, '[data-pane="s1"]', "")); // a pane with nothing to rename
		expect(renameNow(click('[data-part="tabbar"]'))?.target.title).toBe("tab");
		expect(renameNow(click('[data-pane="s1"]'))?.target.title).toBe("row"); // an empty place lets the order decide
		expect(renameNow(click("[data-part=dialog]"))?.target.title).toBe("row");
		expect(renameNow()?.target.title).toBe("row");
		offPane();
		offStrip();
		offRow();
		expect(renameNow()).toBeUndefined();
	});
});

describe("isNativeTextEditCombo / yieldsToNativeTextEdit", () => {
	test("identifies OS-specific text-editing shortcuts and excludes chords, Mod+Alt, and non-edit keys", () => {
		// macOS
		for (const c of [
			"Mod+ArrowLeft", "Mod+ArrowRight", "Mod+ArrowUp", "Mod+ArrowDown",
			"Mod+Shift+ArrowLeft", "Mod+Shift+ArrowRight", "Mod+Shift+ArrowUp", "Mod+Shift+ArrowDown",
			"Alt+ArrowLeft", "Alt+ArrowRight", "Alt+ArrowUp", "Alt+ArrowDown",
			"Alt+Shift+ArrowLeft", "Alt+Shift+ArrowRight",
			"Mod+Backspace", "Mod+Delete", "Alt+Backspace", "Alt+Delete",
		]) {
			expect(isNativeTextEditCombo(c, true)).toBe(true);
		}
		for (const c of [
			"", "ArrowLeft", "Shift+ArrowLeft", "Mod+Alt+ArrowLeft", "Mod+B+ArrowLeft",
			"Mod+K", "Mod+BracketLeft", "Mod+Shift+BracketRight", "Mod+Shift+Backspace", "Mod+Home",
		]) {
			expect(isNativeTextEditCombo(c, true)).toBe(false);
		}

		// Windows / Linux
		for (const c of [
			"Mod+ArrowLeft", "Mod+ArrowRight", "Mod+ArrowUp", "Mod+ArrowDown",
			"Mod+Shift+ArrowLeft", "Mod+Shift+ArrowRight",
			"Mod+Home", "Mod+End", "Mod+Shift+Home", "Mod+Shift+End",
			"Mod+Backspace", "Mod+Delete",
		]) {
			expect(isNativeTextEditCombo(c, false)).toBe(true);
		}
		for (const c of [
			"", "Alt+ArrowLeft", "Alt+ArrowRight", "Alt+Backspace", "Mod+Alt+ArrowLeft",
			"Mod+B+ArrowLeft", "Mod+K", "Mod+Shift+Backspace",
		]) {
			expect(isNativeTextEditCombo(c, false)).toBe(false);
		}
	});

	test("respects enabled toggle, target kind, emptiness, zero-width spaces, and OS physical modifiers", () => {
		const cmdLeft = { ctrlKey: false, metaKey: true, altKey: false, shiftKey: false };
		const ctrlLeft = { ctrlKey: true, metaKey: false, altKey: false, shiftKey: false };
		const bothMods = { ctrlKey: true, metaKey: true, altKey: false, shiftKey: false };
		const emptyInput: TextEditTarget = { tagName: "INPUT", type: "text", value: "" };
		const filledInput: TextEditTarget = { tagName: "INPUT", type: "text", value: "query" };
		const filledSearch: TextEditTarget = { tagName: "INPUT", type: "search", value: "abc" };
		const checkbox: TextEditTarget = { tagName: "INPUT", type: "checkbox", value: "on" };
		const emptyTextarea: TextEditTarget = { tagName: "TEXTAREA", value: "" };
		const filledTextarea: TextEditTarget = { tagName: "TEXTAREA", value: "line" };
		const select: TextEditTarget = { tagName: "SELECT", value: "a" };
		const div: TextEditTarget = { tagName: "DIV", textContent: "hello" };
		const emptyEditable: TextEditTarget = { tagName: "DIV", isContentEditable: true, textContent: "" };
		const filledEditable: TextEditTarget = { tagName: "DIV", isContentEditable: true, textContent: "edit" };
		const emptyComposer: TextEditTarget = { tagName: "DIV", isContentEditable: true, dataset: { composer: "", empty: "", value: "" }, textContent: "" };
		const zwspComposer: TextEditTarget = { tagName: "DIV", isContentEditable: true, dataset: { composer: "", empty: "", value: "" }, textContent: "\u200b" };
		const filledComposer: TextEditTarget = { tagName: "DIV", isContentEditable: true, dataset: { composer: "", value: "hello" }, textContent: "hello" };
		const composingComposer: TextEditTarget = { tagName: "DIV", isContentEditable: true, dataset: { composer: "", empty: "" }, textContent: "ㅎ" };
		const readonlyComposer: TextEditTarget = { tagName: "DIV", isContentEditable: false, dataset: { composer: "", value: "hello" }, textContent: "hello" };
		const childInFilled: TextEditTarget = { tagName: "SPAN", isContentEditable: true, closest: (s) => (s === "[data-composer]" ? filledComposer : null) };
		const childInEmpty: TextEditTarget = { tagName: "SPAN", isContentEditable: true, closest: (s) => (s === "[data-composer]" ? emptyComposer : null) };

		// Toggle off: never yields
		expect(yieldsToNativeTextEdit({ combo: "Mod+ArrowLeft", event: cmdLeft, target: filledComposer, mac: true, enabled: false })).toBe(false);
		expect(yieldsToNativeTextEdit({ combo: "Mod+ArrowLeft", event: cmdLeft, target: filledInput, mac: true, enabled: false })).toBe(false);

		// Toggle on: filled text inputs yield; empty inputs and non-text inputs do not
		expect(yieldsToNativeTextEdit({ combo: "Mod+ArrowLeft", event: cmdLeft, target: filledInput, mac: true, enabled: true })).toBe(true);
		expect(yieldsToNativeTextEdit({ combo: "Mod+ArrowLeft", event: cmdLeft, target: filledSearch, mac: true, enabled: true })).toBe(true);
		expect(yieldsToNativeTextEdit({ combo: "Mod+ArrowLeft", event: cmdLeft, target: filledTextarea, mac: true, enabled: true })).toBe(true);
		expect(yieldsToNativeTextEdit({ combo: "Mod+ArrowLeft", event: cmdLeft, target: filledEditable, mac: true, enabled: true })).toBe(true);
		expect(yieldsToNativeTextEdit({ combo: "Mod+ArrowLeft", event: cmdLeft, target: emptyInput, mac: true, enabled: true })).toBe(false);
		expect(yieldsToNativeTextEdit({ combo: "Mod+ArrowLeft", event: cmdLeft, target: emptyTextarea, mac: true, enabled: true })).toBe(false);
		expect(yieldsToNativeTextEdit({ combo: "Mod+ArrowLeft", event: cmdLeft, target: emptyEditable, mac: true, enabled: true })).toBe(false);
		expect(yieldsToNativeTextEdit({ combo: "Mod+ArrowLeft", event: cmdLeft, target: checkbox, mac: true, enabled: true })).toBe(false);
		expect(yieldsToNativeTextEdit({ combo: "Mod+ArrowLeft", event: cmdLeft, target: select, mac: true, enabled: true })).toBe(false);
		expect(yieldsToNativeTextEdit({ combo: "Mod+ArrowLeft", event: cmdLeft, target: div, mac: true, enabled: true })).toBe(false);
		expect(yieldsToNativeTextEdit({ combo: "Mod+ArrowLeft", event: cmdLeft, target: null, mac: true, enabled: true })).toBe(false);

		// Composer: yields only when editable and non-empty (ignoring zero-width spaces, honoring IME text & child spans)
		expect(yieldsToNativeTextEdit({ combo: "Mod+ArrowLeft", event: cmdLeft, target: emptyComposer, mac: true, enabled: true })).toBe(false);
		expect(yieldsToNativeTextEdit({ combo: "Mod+ArrowLeft", event: cmdLeft, target: zwspComposer, mac: true, enabled: true })).toBe(false);
		expect(yieldsToNativeTextEdit({ combo: "Mod+ArrowLeft", event: cmdLeft, target: childInEmpty, mac: true, enabled: true })).toBe(false);
		expect(yieldsToNativeTextEdit({ combo: "Mod+ArrowLeft", event: cmdLeft, target: filledComposer, mac: true, enabled: true })).toBe(true);
		expect(yieldsToNativeTextEdit({ combo: "Mod+ArrowLeft", event: cmdLeft, target: childInFilled, mac: true, enabled: true })).toBe(true);
		expect(yieldsToNativeTextEdit({ combo: "Mod+ArrowLeft", event: cmdLeft, target: composingComposer, mac: true, enabled: true })).toBe(true);
		expect(yieldsToNativeTextEdit({ combo: "Mod+ArrowLeft", event: cmdLeft, target: readonlyComposer, mac: true, enabled: true })).toBe(false);

		// Physical modifier matching per OS: macOS requires Meta (not Ctrl); Win/Linux requires Ctrl (not Meta/Super)
		expect(yieldsToNativeTextEdit({ combo: "Mod+ArrowLeft", event: ctrlLeft, target: filledComposer, mac: true, enabled: true })).toBe(false);
		expect(yieldsToNativeTextEdit({ combo: "Mod+ArrowLeft", event: bothMods, target: filledComposer, mac: true, enabled: true })).toBe(false);
		expect(yieldsToNativeTextEdit({ combo: "Mod+ArrowLeft", event: ctrlLeft, target: filledComposer, mac: false, enabled: true })).toBe(true);
		expect(yieldsToNativeTextEdit({ combo: "Mod+ArrowLeft", event: cmdLeft, target: filledComposer, mac: false, enabled: true })).toBe(false);
		expect(yieldsToNativeTextEdit({ combo: "Mod+ArrowLeft", event: bothMods, target: filledComposer, mac: false, enabled: true })).toBe(false);
	});
});

describe("chord strip scrolling", () => {
	test("fade edges: boundaries 0, 1, max", () => {
		expect(hFadeEdges(0, 300, 100)).toEqual({ start: false, end: true });
		expect(hFadeEdges(1, 300, 100)).toEqual({ start: false, end: true });
		expect(hFadeEdges(2, 300, 100)).toEqual({ start: true, end: true });
		expect(hFadeEdges(198, 300, 100)).toEqual({ start: true, end: true });
		expect(hFadeEdges(199, 300, 100)).toEqual({ start: true, end: false });
		expect(hFadeEdges(200, 300, 100)).toEqual({ start: true, end: false });
	});

	test("no fades when nothing overflows or the strip is hidden", () => {
		expect(hFadeEdges(0, 100, 100)).toEqual({ start: false, end: false });
		expect(hFadeEdges(0, 101, 100)).toEqual({ start: false, end: false });
		expect(hFadeEdges(5, 50, 0)).toEqual({ start: false, end: false });
	});

	test("wheel turns sideways only for vertical-dominant, non-zoom wheel over an overflowing strip", () => {
		expect(wheelToHorizontal({ ctrlKey: false, deltaX: 0, deltaY: 40 }, 300, 100)).toBe(true);
		expect(wheelToHorizontal({ ctrlKey: false, deltaX: 0, deltaY: -40 }, 300, 100)).toBe(true);
		expect(wheelToHorizontal({ ctrlKey: false, deltaX: 40, deltaY: 0 }, 300, 100)).toBe(false);
		expect(wheelToHorizontal({ ctrlKey: false, deltaX: 10, deltaY: 10 }, 300, 100)).toBe(false);
		expect(wheelToHorizontal({ ctrlKey: true, deltaX: 0, deltaY: 40 }, 300, 100)).toBe(false);
		expect(wheelToHorizontal({ ctrlKey: false, deltaX: 0, deltaY: 40 }, 100, 100)).toBe(false);
		expect(wheelToHorizontal({ ctrlKey: false, deltaX: 0, deltaY: 0 }, 300, 100)).toBe(false);
	});

	test("holdChord disarms the timer without clearing chord.prefix, and strip/App wire it", () => {
		const src = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
		const actions = src("../src/lib/actions.ts");
		expect(actions).toContain("export function holdChord()");
		expect(actions).toMatch(/export function holdChord\(\)[\s\S]*?disarmPrefixAction\(\)/);
		const strip = src("../src/components/shell/ChordStrip.svelte");
		expect(strip).toContain('data-part="chord-strip"');
		expect(strip).toContain("onpointerdown={holdChord}");
		expect(strip).toContain("onwheel={onWheel}");
		expect(strip).toMatch(/function onWheel[\s\S]*?holdChord\(\)/);
		expect(src("../src/App.svelte")).toContain('closest(\'[data-part="chord-strip"]\')');
	});
});

describe("split pane shortcuts", () => {
	test("F6 cycles, Mod swaps and Shift reverses either action", () => {
		expect(actionFor("F6", DEFAULT_BINDINGS)).toBe("cyclePane");
		expect(actionFor("Shift+F6", DEFAULT_BINDINGS)).toBe("cyclePaneBack");
		expect(actionFor("Mod+F6", DEFAULT_BINDINGS)).toBe("swapPaneNext");
		expect(actionFor("Mod+Shift+F6", DEFAULT_BINDINGS)).toBe("swapPanePrev");
	});

	const layout = setRatio(splitAt(pair("a", "b"), "b", "c", "bottom"), [], 0.6);
	const all = () => true;
	test("1+2 wraps in both directions, skipping unavailable panes", () => {
		expect(adjacentPane(layout, "c", 1, all)).toBe("a");
		expect(adjacentPane(layout, "a", -1, all)).toBe("c");
		expect(adjacentPane(layout, "a", 1, (id) => id !== "b")).toBe("c");
		expect(adjacentPane(layout, "a", 1, (id) => id === "a")).toBeNull();
		expect(adjacentPane(layout, "missing", -1, all)).toBeNull();
	});

	test("successive swaps move the same pane without changing split ratios", () => {
		const move = (l: Layout, step: 1 | -1) => swap(l, "a", adjacentPane(l, "a", step, all)!);
		const first = move(layout, 1);
		expect(panesOf(first)).toEqual(["b", "a", "c"]);
		expect(panesOf(move(first, 1))).toEqual(["b", "c", "a"]);
		expect(move(first, -1)).toEqual(layout);
	});
});
