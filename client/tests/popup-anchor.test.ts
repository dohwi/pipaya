import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { composerPopup, placePopup, popupEdge } from "../src/lib/composer/popup-anchor";
import { renderEditorDom } from "../src/lib/composer/editor-dom";
import { tokenizeComposer } from "../src/lib/composer-text";

/** A one-line box (40px tall) low on the screen, with room above. */
const oneLine = { boxTop: 600, boxBottom: 640, anchorTop: 612, anchorBottom: 636, clipTop: 0, clipBottom: 800, anchor: "caret", want: 300 } as const;

/** A tall box: its top is far above the caret, which is the last line of the input. */
const tall = { boxTop: 200, boxBottom: 640, anchorTop: 600, anchorBottom: 624, clipTop: 0, clipBottom: 800, anchor: "caret", want: 300 } as const;

describe("popupEdge", () => {
	test("a one-line input hangs from the box", () => {
		expect(popupEdge(600, 612, "caret")).toBe(600);
		expect(popupEdge(600, 656, "caret")).toBe(600); // the caret's reach
	});
	test("a grown input hangs from the anchor", () => {
		expect(popupEdge(200, 600, "caret")).toBe(600);
		expect(popupEdge(600, 657, "caret")).toBe(657);
	});
	test("the new-chat screen's empty input keeps toolbar popups above the box", () => {
		expect(popupEdge(600, 669, "bar")).toBe(600); // the toolbar under a 68px minimum
		expect(popupEdge(600, 673, "bar")).toBe(600); // the attach button inside it
		expect(popupEdge(600, 685, "bar")).toBe(685); // three lines: the toolbar itself
	});
});

describe("placePopup", () => {
	test("a one-line input keeps the old place", () => {
		const spot = placePopup(oneLine);
		expect(spot.side).toBe("above");
		expect(spot.top).toBeUndefined();
		// the padding box is 38px, so 100% + 9px is 47px: over the 1px border, 8px clear of the box
		expect(spot.bottom).toBe(47);
		expect(spot.maxHeight).toBe(584); // 600 - 8 - 8
	});

	test("the new-chat screen's empty input opens its toolbar popups 8px above the box", () => {
		const spot = placePopup({ ...oneLine, boxBottom: 720, anchorTop: 669, anchorBottom: 719, anchor: "bar", want: 150 });
		expect(spot.side).toBe("above");
		expect(spot.bottom).toBe(127); // the box is 120px: 100% + 9px of its 118px padding box
	});

	test("a tall input anchors to the caret line and covers the input above it", () => {
		const spot = placePopup(tall);
		expect(spot.side).toBe("above");
		expect(spot.bottom).toBe(47); // the box's top is still the edge while the caret starts one line under it
		expect(spot.maxHeight).toBe(584); // 600 - 8 - 8
	});

	test("a caret far below the box's top hangs the popup off the caret", () => {
		const spot = placePopup({ ...tall, anchorTop: 400, anchorBottom: 424 });
		expect(spot.side).toBe("above");
		expect(spot.bottom).toBe(247); // 640 - 400 + 7: 8px above the caret line, covering the input below it
		expect(spot.maxHeight).toBe(384); // 400 - 8 - 8
	});

	test("a bar anchor on a tall input opens over the toolbar", () => {
		const spot = placePopup({ ...tall, anchorTop: 590, anchorBottom: 634, anchor: "bar" });
		expect(spot.side).toBe("above");
		expect(spot.bottom).toBe(57);
		expect(spot.maxHeight).toBe(574);
	});

	test("little room above opens it below the anchor instead", () => {
		const spot = placePopup({ ...tall, boxTop: 80, anchorTop: 150, anchorBottom: 174 });
		expect(spot.side).toBe("below");
		expect(spot.bottom).toBeUndefined();
		expect(spot.top).toBe(101); // 174 + 8 - 80 - 1
		expect(spot.maxHeight).toBe(610); // 800 - 8 - (174 + 8)
	});

	test("a one-line input too low to show its menu stays above", () => {
		const spot = placePopup({ ...oneLine, boxTop: 760, boxBottom: 800, anchorTop: 772, anchorBottom: 796 });
		expect(spot.side).toBe("above");
		expect(spot.maxHeight).toBe(744); // 760 - 8 - 8
	});

	test("maxHeight never drops below 96", () => {
		// The caret sits 40px under the box's top, so the popup hangs from the caret: 36px of room above it (under the
		// clip) is too little, and the 96px floor keeps it readable — below only when there is more room there.
		const tight = placePopup({ boxTop: 260, boxBottom: 400, anchorTop: 300, anchorBottom: 324, clipTop: 244, clipBottom: 380, anchor: "caret", want: 300 });
		expect(tight.side).toBe("below"); // 256px below the caret against 36px above it
		expect(tight.top).toBe(71); // 324 + 8 - 260 - 1
		expect(tight.maxHeight).toBe(96); // 380 - 8 - 332 is 40: the floor wins and it scrolls

		// A one-line input squeezed between the header and the screen keeps today's place and shares the 96px floor.
		const low = placePopup({ boxTop: 100, boxBottom: 140, anchorTop: 112, anchorBottom: 136, clipTop: 60, clipBottom: 160, anchor: "caret", want: 0 });
		expect(low.side).toBe("above");
		expect(low.bottom).toBe(47);
		expect(low.maxHeight).toBe(96); // 100 - 8 - 68 is 24: the floor wins and it scrolls
	});

	test("an unmeasured want asks for a menu's worth", () => {
		const spot = placePopup({ ...tall, boxTop: 136, anchorTop: 160, anchorBottom: 184, want: 0 });
		expect(spot.side).toBe("below");
		expect(placePopup({ ...tall, boxTop: 136, anchorTop: 160, anchorBottom: 184, want: 100 }).side).toBe("above");
	});

	test("a UI zoom keeps the place and the room in CSS px", () => {
		// 1.25× zoom: 300 layout px are 375 CSS px, and the room shrinks with them.
		const spot = placePopup({ ...tall, anchorTop: 400, anchorBottom: 424, clipTop: 0, clipBottom: 1000 });
		expect(spot.bottom).toBe(247);
		expect(spot.maxHeight).toBe(384);
	});
});

describe("composerPopup", () => {
	let win: Window;
	let box: HTMLElement;
	let menu: HTMLElement;

	const rect = (top: number, height: number, left = 0, width = 300): DOMRect =>
		({ top, bottom: top + height, left, right: left + width, width, height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;

	const globals = ["window", "document", "getComputedStyle", "Element", "HTMLElement", "Node", "Text", "Range", "Selection"] as const;
	let kept: Record<string, unknown> = {};

	beforeEach(() => {
		win = new Window();
		const g = globalThis as Record<string, unknown>;
		kept = Object.fromEntries(globals.map((n) => [n, g[n]]));
		for (const n of globals) g[n] = n === "window" ? win : (win as unknown as Record<string, unknown>)[n];
		const doc = win.document as unknown as Document;
		box = doc.createElement("div");
		box.dataset.part = "composer.box";
		box.style.width = "300px";
		const editor = doc.createElement("div");
		editor.setAttribute("data-composer", "");
		const bar = doc.createElement("div");
		bar.dataset.part = "composer.bar";
		menu = doc.createElement("div");
		doc.body.append(box);
		box.append(editor, bar, menu);
		Object.defineProperty(box, "offsetWidth", { value: 300, configurable: true });
		Object.defineProperty(menu, "offsetParent", { get: () => box, configurable: true });
		Object.defineProperty(win, "innerHeight", { value: 800, configurable: true });
	});

	afterEach(() => {
		const g = globalThis as Record<string, unknown>;
		for (const n of globals) g[n] = kept[n];
		win.close();
	});

	test("hangs a bar-anchored popup off the toolbar, in the box's own px", () => {
		box.getBoundingClientRect = () => rect(200, 200);
		// a grown box with the toolbar at its bottom: the caret line is 150px under the box's top, so the popup hangs off it
		box.querySelector<HTMLElement>('[data-part="composer.bar"]')!.getBoundingClientRect = () => rect(370, 30);
		const action = composerPopup(menu, { anchor: "bar", want: 150 });
		try {
			expect(menu.style.getPropertyValue("--popup-room")).toBe("354px"); // 370 - 8 - 8
			expect(menu.style.maxHeight).toBe("min(var(--popup-room, 100vh), var(--popup-cap, 100vh))");
			expect(menu.style.bottom).toBe("37px"); // 400 - 370 + 7
			expect(menu.style.top).toBe("auto");
		} finally {
			action.destroy();
		}
	});

	test("a popup below the toolbar clears the home indicator at UI zoom", () => {
		win.document.body.style.overflowY = "visible";
		win.document.documentElement.style.overflowY = "visible";
		Object.defineProperty(win, "visualViewport", { value: null, configurable: true });
		box.style.setProperty("--sab", "34px");
		box.getBoundingClientRect = () => rect(60, 120, 0, 375);
		box.querySelector<HTMLElement>('[data-part="composer.bar"]')!.getBoundingClientRect = () => rect(140, 40);
		const action = composerPopup(menu, { anchor: "bar", want: 150 });
		try {
			expect(menu.style.getPropertyValue("--popup-room")).toBe("446px"); // (800 - 180) / 1.25 - 34 - 16
		} finally {
			action.destroy();
		}
	});

	test("a UI zoom keeps the same place, since the offsets stay in the box's layout px", () => {
		// 1.5× zoom: the box measures 450 CSS px for its 300 layout px, and the toolbar sits 1.5× as far down.
		box.getBoundingClientRect = () => rect(300, 300, 0, 450);
		box.querySelector<HTMLElement>('[data-part="composer.bar"]')!.getBoundingClientRect = () => rect(555, 45);
		const action = composerPopup(menu, { anchor: "bar", want: 150 });
		try {
			// the same 354px of room as at 100%, and the same place: 400 - 370 + 7 in layout px
			expect(menu.style.getPropertyValue("--popup-room")).toBe("354px");
			expect(menu.style.bottom).toBe("37px");
		} finally {
			action.destroy();
		}
	});

	test("a caret-anchored popup hangs off the caret's own line, not the grown editor", () => {
		const raw = "one\ntwo\nthree";
		const editor = box.querySelector<HTMLElement>("[data-composer]")!;
		renderEditorDom(editor, tokenizeComposer(raw, { commands: [], skills: [], mentions: [], images: 0, paths: [] }));
		editor.style.paddingTop = "12px";
		editor.style.paddingBottom = "4px";
		editor.style.lineHeight = "24px";
		box.getBoundingClientRect = () => rect(200, 200);
		editor.getBoundingClientRect = () => rect(201, 120);
		Object.defineProperty(editor, "clientHeight", { value: 118, configurable: true });
		// the caret sits on the last line: a text node reports its own box
		const last = editor.childNodes[4] as Text;
		const probe = win.document.createRange();
		probe.setStart(last, last.length);
		probe.collapse(true);
		win.document.getSelection()!.removeAllRanges();
		win.document.getSelection()!.addRange(probe);
		const action = composerPopup(menu, { anchor: "caret", want: 300 });
		try {
			// 8px above the caret's line (top 249, the editor's line box) — over the input, not above its top
			expect(Number.parseFloat(menu.style.bottom)).toBeGreaterThan(8);
		} finally {
			action.destroy();
		}
	});
});


test("fractional composer origins keep both popup edges on whole layout pixels", () => {
	const above = placePopup({ ...oneLine, boxTop: 600.5, boxBottom: 640.5 });
	expect(above.bottom).toBe(47.5);
	const below = placePopup({ ...oneLine, boxTop: 10.5, boxBottom: 50.5, anchorTop: 22.5, anchorBottom: 46.5 });
	expect(below.top).toBe(43.5);
});
