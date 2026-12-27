import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { tokenizeComposer, type ComposerPart } from "../src/lib/composer-text";
import { caretLineRect, deleteRange, domMatchesParts, getEditorSelection, moveEditorEdge, needsManagedDelete, readEditorText, renderEditorDom, scrollCaretIntoView, setEditorSelection, stripDeleteFiller, tokenBoundaryOffset } from "../src/lib/composer/editor-dom";

let win: Window;
let root: HTMLDivElement;

const known = {
	commands: ["prompt:daily", "snip:fix"],
	skills: [{ name: "orchestrate" }],
	mentions: ["미나", "D1", "D2"],
	images: 2,
	paths: ["LICENSE", "src/a.ts"],
};

beforeEach(() => {
	win = new Window();
	root = win.document.createElement("div") as unknown as HTMLDivElement;
	root.contentEditable = "true";
	win.document.body.appendChild(root as unknown as Node);
});

afterEach(() => {
	win.close();
});

describe("composer editor-dom", () => {
	test("renders empty state cleanly without leftover nodes", () => {
		renderEditorDom(root, []);
		expect(root.childNodes.length).toBe(0);
		expect(readEditorText(root)).toBe("");
		expect(domMatchesParts(root, [])).toBe(true);
	});

	test("a command with its picked argument is one chip and round-trips raw text", () => {
		const raw = "/model big-model-2 ";
		const parts = tokenizeComposer(raw, { ...known, slashCommands: ["model"], slashArgs: ["big-model-2"] });
		renderEditorDom(root, parts);
		expect(readEditorText(root)).toBe(raw);
		const chips = [...root.querySelectorAll<HTMLElement>("[data-token]")];
		expect(chips.map((c) => [c.className, c.dataset.token, c.textContent])).toEqual([["tok command", "/model big-model-2", "/model big-model-2"]]);
	});

	test("renders all token kinds with matching classes, icons, and labels, and round-trips raw text", () => {
		const raw = "#image1 #src/a.ts:12 #LICENSE @미나랑 /skill:orchestrate /prompt:daily";
		const parts = tokenizeComposer(raw, known);
		renderEditorDom(root, parts);

		expect(readEditorText(root)).toBe(raw);
		expect(domMatchesParts(root, parts)).toBe(true);

		const chips = [...root.querySelectorAll<HTMLElement>("[data-token]")];
		expect(chips.map((c) => c.dataset.token)).toEqual(["#image1", "#src/a.ts:12", "#LICENSE", "@미나", "/skill:orchestrate", "/prompt:daily"]);
		expect(chips.every((c) => c.contentEditable === "false")).toBe(true);

		// image chip drops # and carries an icon
		expect(chips[0]!.className).toBe("tok image");
		expect(chips[0]!.querySelector("svg.ic")).not.toBeNull();
		expect(chips[0]!.querySelector(".tlabel")?.textContent).toBe("image1");

		// file chip splits dir/base and carries an icon
		expect(chips[1]!.className).toBe("tok file");
		expect(chips[1]!.querySelector("svg.ic")).not.toBeNull();
		expect(chips[1]!.querySelector(".dir")?.textContent).toBe("src/");
		expect(chips[1]!.querySelector(".base")?.textContent).toBe("a.ts:12");

		// extensionless file chip drops # and falls back to .tlabel
		expect(chips[2]!.className).toBe("tok file");
		expect(chips[2]!.querySelector(".tlabel")?.textContent).toBe("LICENSE");

		// Session logos mount in the slot without changing the raw mention.
		expect(chips[3]!.querySelector(".model-logo")).not.toBeNull();
		expect(chips[3]!.className).toBe("tok mention");
		expect(chips[3]!.querySelector("svg.ic")).toBeNull();
		expect(chips[3]!.textContent).toBe("@미나");

		// skill & prompt chips share .skill class with their respective icons
		expect(chips[4]!.className).toBe("tok skill");
		expect(chips[4]!.querySelector("svg.ic")).not.toBeNull();
		expect(chips[5]!.className).toBe("tok skill");
		expect(chips[5]!.querySelector("svg.ic")).not.toBeNull();
	});

	test("renders slash command chips and round-trips raw text", () => {
		const k = { ...known, slashCommands: ["goal", "rm"] };
		for (const raw of ["/GOAL", "/rm", "  /goal pause"]) {
			const parts = tokenizeComposer(raw, k);
			renderEditorDom(root, parts);
			expect(readEditorText(root)).toBe(raw);
			expect(domMatchesParts(root, parts)).toBe(true);
			const chip = root.querySelector<HTMLElement>("[data-token]")!;
			expect(chip.className).toBe("tok command");
			expect(chip.dataset.token).toBe(raw.trim().split(" ")[0]!);
			expect(chip.dataset.kind).toBe("command");
			expect(chip.querySelector("svg.ic")).not.toBeNull();
			expect(chip.querySelector(".tlabel")?.textContent).toBe(chip.dataset.token!);
		}
	});

	test("selection, boundaries and edge moves around a command chip", () => {
		const raw = "  /goal pause";
		renderEditorDom(root, tokenizeComposer(raw, { ...known, slashCommands: ["goal"] }));
		for (const pos of [0, 2, 7, 8, raw.length]) {
			setEditorSelection(root, pos, pos);
			expect(getEditorSelection(root)).toEqual({ start: pos, end: pos });
		}
		const chip = root.querySelector<HTMLElement>("[data-token]")!;
		expect(tokenBoundaryOffset(root, chip, "before")).toBe(2);
		expect(tokenBoundaryOffset(root, chip, "after")).toBe(7);
		setEditorSelection(root, 2, 2);
		expect(moveEditorEdge(root, "line-end", false)).toEqual({ handled: true, affinity: null });
		expect(getEditorSelection(root)).toEqual({ start: raw.length, end: raw.length });
		expect(moveEditorEdge(root, "line-start", false).handled).toBe(true);
		expect(getEditorSelection(root)!.start).toBeLessThanOrEqual(2);
	});

	test("handles multiline text and trailing newline sentinel without leaking extra newlines", () => {
		const raw = "#image1\n두 번째 줄\n";
		const parts = tokenizeComposer(raw, known);
		renderEditorDom(root, parts);

		expect(readEditorText(root)).toBe(raw);
		expect(domMatchesParts(root, parts)).toBe(true);
		const brs = root.querySelectorAll("br");
		expect(brs.length).toBe(3); // 2 real \n + 1 trailing sentinel
		expect((brs[2] as HTMLElement).dataset.sentinel).toBe("");
	});

	test("reads browser-inserted <div> and <div><br></div> wrappers back to plain newlines", () => {
		root.innerHTML = 'first<div>second</div><div><br></div><div>third</div>';
		expect(readEditorText(root)).toBe("first\nsecond\n\nthird");
	});

	test("maps plain offsets to and from DOM selection around chips and newlines", () => {
		const raw = "hi #image1\n/skill:orchestrate end";
		const parts = tokenizeComposer(raw, known);
		renderEditorDom(root, parts);

		// Caret inside plain text, before chip, after chip, after newline, end
		for (const pos of [0, 2, 3, 10, 11, 29, 30, raw.length]) {
			setEditorSelection(root, pos, pos);
			expect(getEditorSelection(root)).toEqual({ start: pos, end: pos });
		}

		// Range spanning across chips
		setEditorSelection(root, 3, 29);
		expect(getEditorSelection(root)).toEqual({ start: 3, end: 29 });
	});

	test("computes exact before/after offsets for clicking a chip", () => {
		const raw = "see #image1 and #LICENSE";
		const parts = tokenizeComposer(raw, known);
		renderEditorDom(root, parts);
		const chips = [...root.querySelectorAll<HTMLElement>("[data-token]")];
		expect(tokenBoundaryOffset(root, chips[0]!, "before")).toBe(4);
		expect(tokenBoundaryOffset(root, chips[0]!, "after")).toBe(11);
		expect(tokenBoundaryOffset(root, chips[1]!, "before")).toBe(16);
		expect(tokenBoundaryOffset(root, chips[1]!, "after")).toBe(24);
	});

	test("moveEditorEdge leaves plain-text editors without token chips to native browser handling", () => {
		const parts = tokenizeComposer("plain text only", known);
		renderEditorDom(root, parts);
		setEditorSelection(root, 0, 0);
		expect(moveEditorEdge(root, "line-end", false)).toEqual({ handled: false, affinity: null });
	});

	test("moveEditorEdge moves from before a leading @mention chip to end of line and back (with and without Shift)", () => {
		const raw = "@D1 이랑 협업해서 깔끔하게 ㄱ";
		renderEditorDom(root, tokenizeComposer(raw, known));

		// Caret before @D1 (offset 0) -> End goes to raw.length
		setEditorSelection(root, 0, 0);
		expect(moveEditorEdge(root, "line-end", false)).toEqual({ handled: true, affinity: null });
		expect(getEditorSelection(root)).toEqual({ start: raw.length, end: raw.length });

		// Caret at end -> Home returns to offset 0 (before @D1)
		expect(moveEditorEdge(root, "line-start", false)).toEqual({ handled: true, affinity: null });
		expect(getEditorSelection(root)).toEqual({ start: 0, end: 0 });

		// Shift+End from before @D1 selects the whole line
		expect(moveEditorEdge(root, "line-end", true)).toEqual({ handled: true, affinity: null });
		expect(getEditorSelection(root)).toEqual({ start: 0, end: raw.length });

		// Shift+Home collapses back to the anchor at 0
		expect(moveEditorEdge(root, "line-start", true)).toEqual({ handled: true, affinity: null });
		expect(getEditorSelection(root)).toEqual({ start: 0, end: 0 });
	});

	test("moveEditorEdge handles solo chip, adjacent chips, multiline chips, and trailing empty lines", () => {
		// Solo chip
		renderEditorDom(root, tokenizeComposer("@D1", known));
		setEditorSelection(root, 0, 0);
		expect(moveEditorEdge(root, "line-end", false).handled).toBe(true);
		expect(getEditorSelection(root)).toEqual({ start: 3, end: 3 });
		expect(moveEditorEdge(root, "line-start", false).handled).toBe(true);
		expect(getEditorSelection(root)).toEqual({ start: 0, end: 0 });

		// Adjacent chips (no text node between them)
		const adj = "@D1@D2 tail";
		renderEditorDom(root, [
			{ kind: "mention", text: "@D1", name: "D1" },
			{ kind: "mention", text: "@D2", name: "D2" },
			{ kind: "text", text: " tail" },
		]);
		setEditorSelection(root, 0, 0);
		expect(moveEditorEdge(root, "line-end", false).handled).toBe(true);
		expect(getEditorSelection(root)).toEqual({ start: adj.length, end: adj.length });
		setEditorSelection(root, 3, 3); // between @D1 and @D2
		expect(moveEditorEdge(root, "line-start", false).handled).toBe(true);
		expect(getEditorSelection(root)).toEqual({ start: 0, end: 0 });

		// Multiline: leading chip on line 2 and trailing chip on line 3 + trailing newline
		const multi = "line1\n@D1 line2\nfoo @D2\n";
		renderEditorDom(root, tokenizeComposer(multi, known));
		const line2Start = "line1\n".length;
		const line2End = "line1\n@D1 line2".length;
		const line3Start = "line1\n@D1 line2\n".length;
		const line3End = "line1\n@D1 line2\nfoo @D2".length;

		// Before @D1 on line 2 -> End stays on line 2 (must not jump back to line 1)
		setEditorSelection(root, line2Start, line2Start);
		expect(moveEditorEdge(root, "line-end", false).handled).toBe(true);
		expect(getEditorSelection(root)).toEqual({ start: line2End, end: line2End });

		// End of line 2 -> Home returns to start of line 2 (before @D1, not line 1)
		expect(moveEditorEdge(root, "line-start", false).handled).toBe(true);
		expect(getEditorSelection(root)).toEqual({ start: line2Start, end: line2Start });

		// After trailing @D2 on line 3 -> Home goes to start of line 3 (not line 1)
		setEditorSelection(root, line3End, line3End);
		expect(moveEditorEdge(root, "line-start", false).handled).toBe(true);
		expect(getEditorSelection(root)).toEqual({ start: line3Start, end: line3Start });

		// Empty trailing line (before sentinel <br>) stays on the empty line
		setEditorSelection(root, multi.length, multi.length);
		expect(moveEditorEdge(root, "line-start", false).handled).toBe(true);
		expect(getEditorSelection(root)).toEqual({ start: multi.length, end: multi.length });
		expect(moveEditorEdge(root, "line-end", false).handled).toBe(true);
		expect(getEditorSelection(root)).toEqual({ start: multi.length, end: multi.length });

		// Document start / end jump across hard lines and respect Shift extension
		setEditorSelection(root, line2Start, line2Start);
		expect(moveEditorEdge(root, "doc-end", true).handled).toBe(true);
		expect(getEditorSelection(root)).toEqual({ start: line2Start, end: multi.length });
		expect(moveEditorEdge(root, "doc-start", true).handled).toBe(true);
		expect(getEditorSelection(root)).toEqual({ start: 0, end: line2Start });
		expect(moveEditorEdge(root, "doc-start", false).handled).toBe(true);
		expect(getEditorSelection(root)).toEqual({ start: 0, end: 0 });
	});

	test("moveEditorEdge splits soft-wrapped lines by geometry (including surrogate pairs) and preserves wrap affinity", () => {
		const raw = "@D1 aa😀bb ccdd";
		renderEditorDom(root, tokenizeComposer(raw, known));
		const chip = root.childNodes[0] as HTMLElement;
		const textNode = root.childNodes[1] as Text;
		// Visual line 0 (y=30): "@D1" + " aa😀bb " (local 0..8, plain 3..11)
		// Visual line 1 (y=54): "ccdd" (local 8..12, plain 11..15)
		const mkRect = (top: number, height = 20): DOMRect =>
			({ top, bottom: top + height, left: 0, right: 10, width: 10, height, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
		chip.getBoundingClientRect = () => mkRect(20);
		const origCreateRange = win.document.createRange.bind(win.document);
		win.document.createRange = (() => {
			const r = origCreateRange();
			r.getClientRects = (() => {
				if (r.startContainer === textNode) {
					const s = r.startOffset;
					const e = r.endOffset;
					if (s === e) return [mkRect(s < 8 ? 20 : 44)] as unknown as DOMRectList;
					const rects: DOMRect[] = [];
					if (s < 8) rects.push(mkRect(20));
					if (e > 8) rects.push(mkRect(44));
					return rects as unknown as DOMRectList;
				}
				return [] as unknown as DOMRectList;
			}) as typeof r.getClientRects;
			return r;
		}) as typeof win.document.createRange;

		// From before @D1 (0): End lands at end of visual line 0 (plain 11), with "end" affinity
		setEditorSelection(root, 0, 0);
		const r1 = moveEditorEdge(root, "line-end", false);
		expect(r1).toEqual({ handled: true, affinity: { pos: 11, side: "end" } });
		expect(getEditorSelection(root)).toEqual({ start: 11, end: 11 });

		// Pressing End again at the wrap boundary with "end" affinity stays on visual line 0
		const r2 = moveEditorEdge(root, "line-end", false, r1.affinity);
		expect(r2).toEqual({ handled: true, affinity: { pos: 11, side: "end" } });
		expect(getEditorSelection(root)).toEqual({ start: 11, end: 11 });

		// Pressing Home with "end" affinity returns to 0 (start of visual line 0)
		const r3 = moveEditorEdge(root, "line-start", false, r2.affinity);
		expect(r3).toEqual({ handled: true, affinity: null });
		expect(getEditorSelection(root)).toEqual({ start: 0, end: 0 });

		// From inside visual line 1 (plain 13): Home lands at start of visual line 1 (plain 11) with "start" affinity
		setEditorSelection(root, 13, 13);
		const r4 = moveEditorEdge(root, "line-start", false);
		expect(r4).toEqual({ handled: true, affinity: { pos: 11, side: "start" } });
		expect(getEditorSelection(root)).toEqual({ start: 11, end: 11 });

		// Pressing End with "start" affinity moves to end of visual line 1 (plain 15)
		const r5 = moveEditorEdge(root, "line-end", false, r4.affinity);
		expect(r5).toEqual({ handled: true, affinity: null });
		expect(getEditorSelection(root)).toEqual({ start: raw.length, end: raw.length });
	});

	test("moveEditorEdge skips non-flat wrapper DOM and selections outside the editor", () => {
		root.innerHTML = '<div><span class="tok mention" contenteditable="false" data-token="@D1">@D1</span> hi</div>';
		setEditorSelection(root, 0, 0);
		expect(moveEditorEdge(root, "line-end", false)).toEqual({ handled: false, affinity: null });

		renderEditorDom(root, tokenizeComposer("@D1 hi", known));
		const outside = win.document.createElement("div");
		outside.textContent = "elsewhere";
		win.document.body.appendChild(outside);
		const sel = win.document.getSelection()!;
		const r = win.document.createRange();
		r.setStart(outside.firstChild!, 0);
		r.collapse(true);
		sel.removeAllRanges();
		sel.addRange(r);
		expect(moveEditorEdge(root, "line-end", false)).toEqual({ handled: false, affinity: null });
	});

	test("scrollCaretIntoView reaches maxScrollTop on trailing sentinel <br> even when <br> reports 0x0 (WebKit)", () => {
		const raw = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
		renderEditorDom(root, tokenizeComposer(raw, known));
		root.style.paddingTop = "12px";
		root.style.paddingBottom = "4px";
		root.style.lineHeight = "24px";

		const mkRect = (top: number, height: number): DOMRect =>
			({ top, bottom: top + height, left: 0, right: 300, width: 300, height, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
		Object.defineProperty(root, "clientHeight", { value: 220, configurable: true });
		Object.defineProperty(root, "scrollHeight", { value: 328, configurable: true }); // 12 + 13*24 + 4
		root.scrollTop = 0;
		root.getBoundingClientRect = () => mkRect(500, 220);

		scrollCaretIntoView(root, raw.length);
		expect(root.scrollTop).toBe(108); // 328 - 220
	});

	test("scrollCaretIntoView preserves top/bottom padding and half-leading, handles offset 0, and is a no-op when already visible", () => {
		const raw = "first line\nmiddle line\nlast line";
		renderEditorDom(root, tokenizeComposer(raw, known));
		root.style.paddingTop = "12px";
		root.style.paddingBottom = "4px";
		root.style.lineHeight = "24px";

		const mkRect = (top: number, height: number): DOMRect =>
			({ top, bottom: top + height, left: 0, right: 300, width: 300, height, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
		Object.defineProperty(root, "clientHeight", { value: 220, configurable: true });
		Object.defineProperty(root, "scrollHeight", { value: 340, configurable: true }); // maxScrollTop = 120
		root.getBoundingClientRect = () => mkRect(500, 220); // viewTop=512, viewBottom=716

		const firstText = root.childNodes[0] as Text;
		const midText = root.childNodes[2] as Text;
		const lastText = root.childNodes[4] as Text;

		const origCreateRange = win.document.createRange.bind(win.document);
		win.document.createRange = (() => {
			const r = origCreateRange();
			r.getClientRects = (() => {
				// 18px glyph box inside 24px line box -> 3px half-leading top & bottom
				if (r.startContainer === firstText) return [mkRect(500 + 12 + 3 - root.scrollTop, 18)] as unknown as DOMRectList;
				if (r.startContainer === midText) return [mkRect(500 + 12 + 120 + 3 - root.scrollTop, 18)] as unknown as DOMRectList;
				if (r.startContainer === lastText) return [mkRect(500 + 340 - 4 - 24 + 3 - root.scrollTop, 18)] as unknown as DOMRectList;
				return [] as unknown as DOMRectList;
			}) as typeof r.getClientRects;
			return r;
		}) as typeof win.document.createRange;

		// Scrolling down to last line lands at exact maxScrollTop (120), including 3px half-leading + 4px padding-bottom
		root.scrollTop = 0;
		scrollCaretIntoView(root, raw.length);
		expect(root.scrollTop).toBe(120);

		// Calling again when already visible is a no-op
		scrollCaretIntoView(root, raw.length);
		expect(root.scrollTop).toBe(120);

		// Middle line is already inside [512, 716] when scrollTop=120 -> no-op
		scrollCaretIntoView(root, "first line\nmid".length);
		expect(root.scrollTop).toBe(120);

		// Scrolling up to offset 0 (falsy!) lands cleanly at scrollTop=0 with full 12px padding-top
		scrollCaretIntoView(root, 0);
		expect(root.scrollTop).toBe(0);
	});

	test("scrollCaretIntoView reads live Selection when focusPos is omitted (IME / unnormalized <div><br></div>) and handles WebKit 0x0 text/br fallbacks + CSS zoom", () => {
		const mkRect = (top: number, height: number): DOMRect =>
			({ top, bottom: top + height, left: 0, right: 300, width: 300, height, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
		root.style.paddingTop = "12px";
		root.style.paddingBottom = "4px";
		root.style.lineHeight = "24px";
		Object.defineProperty(root, "clientHeight", { value: 220, configurable: true });
		Object.defineProperty(root, "scrollHeight", { value: 340, configurable: true }); // maxScrollTop = 120

		// 1. Unnormalized Android IME <div><br></div> with omitted focusPos
		root.innerHTML = "<div>first</div><div><br></div>";
		const secondDiv = root.childNodes[1] as HTMLElement;
		secondDiv.getBoundingClientRect = () => mkRect(730, 24);
		root.getBoundingClientRect = () => mkRect(500, 220);
		root.scrollTop = 10;
		const sel = win.document.getSelection()!;
		const r0 = win.document.createRange();
		r0.setStart(secondDiv, 0);
		r0.collapse(true);
		sel.removeAllRanges();
		sel.addRange(r0);
		scrollCaretIntoView(root);
		// lineBottom=754, viewBottom=716 -> +38 -> scrollTop=48
		expect(root.scrollTop).toBe(48);

		// 2. WebKit collapsed text Range returns 0x0, adjacent surrogate-pair probe succeeds, under 1.2x CSS zoom
		renderEditorDom(root, tokenizeComposer("hi 😀", known));
		const textNode = root.childNodes[0] as Text;
		root.getBoundingClientRect = () => mkRect(500, 264); // 220 * 1.2 -> scale = 1.2
		const origCreateRange = win.document.createRange.bind(win.document);
		win.document.createRange = (() => {
			const r = origCreateRange();
			r.getClientRects = (() => {
				if (r.startContainer === textNode && r.startOffset === r.endOffset) return [] as unknown as DOMRectList;
				if (r.startContainer === textNode && r.startOffset === 3 && r.endOffset === 5) {
					// 18 * 1.2 = 21.6px glyph height, lineBottom = 770 + 21.6 + 3.6 = 795.2, viewBottom = 764 - 4.8 = 759.2 -> delta = 36 / 1.2 = 30
					return [mkRect(770, 21.6)] as unknown as DOMRectList;
				}
				return [] as unknown as DOMRectList;
			}) as typeof r.getClientRects;
			return r;
		}) as typeof win.document.createRange;
		root.scrollTop = 20;
		scrollCaretIntoView(root, "hi 😀".length);
		expect(root.scrollTop).toBeCloseTo(50, 5);

		// 3. WebKit 0x0 consecutive empty middle <br> lines derive Y from top + padTop + brCount * lineHeight
		win.document.createRange = origCreateRange;
		renderEditorDom(root, tokenizeComposer("\n\n\nend", known));
		root.getBoundingClientRect = () => mkRect(500, 220); // scale = 1
		root.scrollTop = 100; // empty line 2 (index 1) sits at 500 + (12 - 100) + 24 = 436 < viewTop (512)
		scrollCaretIntoView(root, 1);
		expect(root.scrollTop).toBe(24);
	});

	test("reads leading empty block wrappers and agrees with getEditorSelection across round-trips", () => {
		const setCaret = (node: Node, off: number) => {
			const sel = win.document.getSelection()!;
			const r = win.document.createRange();
			r.setStart(node, off);
			r.collapse(true);
			sel.removeAllRanges();
			sel.addRange(r);
		};

		// Two visual lines: empty line 1 + "x" on line 2
		root.innerHTML = "<div><br></div><div>x</div>";
		expect(readEditorText(root)).toBe("\nx");
		const div0 = root.childNodes[0] as HTMLElement;
		const div1 = root.childNodes[1] as HTMLElement;
		const xText = div1.firstChild as Text;

		setCaret(div0, 0);
		expect(getEditorSelection(root)).toEqual({ start: 0, end: 0 });
		setCaret(div1, 0);
		expect(getEditorSelection(root)).toEqual({ start: 1, end: 1 });
		setCaret(xText, 1);
		expect(getEditorSelection(root)).toEqual({ start: 2, end: 2 });

		// Round-trip through reconciliation keeps caret right after "x"
		const saved = getEditorSelection(root)!;
		const raw = readEditorText(root);
		renderEditorDom(root, tokenizeComposer(raw, known));
		setEditorSelection(root, saved.start, saved.end);
		expect(readEditorText(root)).toBe("\nx");
		expect(getEditorSelection(root)).toEqual({ start: 2, end: 2 });

		// Two empty blocks -> single newline (2 visual lines); bare <br> + block -> single newline; block + inline -> newline
		root.innerHTML = "<div><br></div><div><br></div>";
		expect(readEditorText(root)).toBe("\n");
		setCaret(root.childNodes[1]!, 0);
		expect(getEditorSelection(root)).toEqual({ start: 1, end: 1 });

		root.innerHTML = "a<br><div>b</div>";
		expect(readEditorText(root)).toBe("a\nb");
		setCaret(root.childNodes[2]!.firstChild!, 1);
		expect(getEditorSelection(root)).toEqual({ start: 3, end: 3 });

		root.innerHTML = "<div>a</div>b";
		expect(readEditorText(root)).toBe("a\nb");
		setCaret(root.childNodes[1]!, 1);
		expect(getEditorSelection(root)).toEqual({ start: 3, end: 3 });

		// Token chip directly after a block wrapper includes the implicit newline in both boundary & interior offsets
		root.innerHTML = '<div>a</div><span data-token="@D1" contenteditable="false">@D1</span>';
		const chip = root.childNodes[1] as HTMLElement;
		expect(readEditorText(root)).toBe("a\n@D1");
		expect(tokenBoundaryOffset(root, chip, "before")).toBe(2);
		expect(tokenBoundaryOffset(root, chip, "after")).toBe(5);
		setCaret(chip, 0);
		expect(getEditorSelection(root)).toEqual({ start: 2, end: 2 });
		setCaret(chip.firstChild!, 1);
		expect(getEditorSelection(root)).toEqual({ start: 5, end: 5 });

		// Clicking the left/right side of the chip BEFORE reconciliation places the DOM caret on the matching side of the chip
		setEditorSelection(root, tokenBoundaryOffset(root, chip, "before"));
		const beforeRange = win.document.getSelection()!.getRangeAt(0);
		expect(beforeRange.startContainer).toBe(root);
		expect(beforeRange.startOffset).toBe(1); // immediately before `chip`
		expect(getEditorSelection(root)).toEqual({ start: 2, end: 2 });
		beforeRange.insertNode(win.document.createTextNode("x") as unknown as Node);
		expect(readEditorText(root)).toBe("a\nx@D1");

		// Restore unnormalised DOM and check the right side + round-trip through reconciliation
		root.innerHTML = '<div>a</div><span data-token="@D1" contenteditable="false">@D1</span>';
		const chip2 = root.childNodes[1] as HTMLElement;
		setEditorSelection(root, tokenBoundaryOffset(root, chip2, "after"));
		const afterRange = win.document.getSelection()!.getRangeAt(0);
		expect(afterRange.startContainer).toBe(root);
		expect(afterRange.startOffset).toBe(2); // immediately after `chip2`
		expect(getEditorSelection(root)).toEqual({ start: 5, end: 5 });

		const chipSaved = getEditorSelection(root)!;
		renderEditorDom(root, tokenizeComposer(readEditorText(root), known));
		setEditorSelection(root, chipSaved.start, chipSaved.end);
		expect(readEditorText(root)).toBe("a\n@D1");
		expect(getEditorSelection(root)).toEqual({ start: 5, end: 5 });

		// Empty leading block <div></div><div>b</div> round-trips offset 0, 1, 2
		root.innerHTML = "<div></div><div>b</div>";
		expect(readEditorText(root)).toBe("\nb");
		for (const pos of [0, 1, 2]) {
			setEditorSelection(root, pos);
			expect(getEditorSelection(root)).toEqual({ start: pos, end: pos });
		}

		// U+200B inside Text node maps logical offset to raw UTF-16 index so chip-left click lands after "a"
		root.innerHTML = '<div>\u200ba<span data-token="@D1" contenteditable="false">@D1</span></div>';
		const zwsChip = root.querySelector("[data-token]") as HTMLElement;
		expect(readEditorText(root)).toBe("a@D1");
		const zwsBefore = tokenBoundaryOffset(root, zwsChip, "before");
		expect(zwsBefore).toBe(1);
		setEditorSelection(root, zwsBefore);
		expect(getEditorSelection(root)).toEqual({ start: 1, end: 1 });
		win.document.getSelection()!.getRangeAt(0).insertNode(win.document.createTextNode("x") as unknown as Node);
		expect(readEditorText(root)).toBe("ax@D1");

		// Non-trailing <br data-sentinel> inside unnormalised DOM is skipped without cutting off later siblings
		root.innerHTML = '<div>a<br data-sentinel="1"><span data-token="@D1" contenteditable="false">@D1</span>z</div>';
		expect(readEditorText(root)).toBe("a@D1z");
		for (const pos of [0, 1, 4, 5]) {
			setEditorSelection(root, pos);
			expect(getEditorSelection(root)).toEqual({ start: pos, end: pos });
		}
	});

	test("scrollCaretIntoView measures first/last line of tall multi-line block wrappers without oscillating", () => {
		const mkRect = (top: number, height: number): DOMRect =>
			({ top, bottom: top + height, left: 0, right: 300, width: 300, height, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
		root.style.paddingTop = "12px";
		root.style.paddingBottom = "4px";
		root.style.lineHeight = "24px";
		Object.defineProperty(root, "clientHeight", { value: 220, configurable: true });
		Object.defineProperty(root, "scrollHeight", { value: 496, configurable: true }); // 12 + 480 + 4 -> maxScrollTop = 276
		root.getBoundingClientRect = () => mkRect(500, 220);

		// Tall 480px block (taller than 220px scrollport)
		root.innerHTML = "<div>very long wrapped paragraph</div>";
		const tallDiv = root.firstChild as HTMLElement;
		const textNode = tallDiv.firstChild as Text;
		tallDiv.getBoundingClientRect = () => mkRect(512 - root.scrollTop, 480);

		const origCreateRange = win.document.createRange.bind(win.document);
		win.document.createRange = (() => {
			const r = origCreateRange();
			r.getClientRects = (() => {
				if (r.startContainer === textNode && r.startOffset === 0) return [mkRect(512 + 3 - root.scrollTop, 18)] as unknown as DOMRectList;
				if (r.startContainer === textNode && r.startOffset === textNode.length)
					return [mkRect(512 + 480 - 24 + 3 - root.scrollTop, 18)] as unknown as DOMRectList;
				return [] as unknown as DOMRectList;
			}) as typeof r.getClientRects;
			return r;
		}) as typeof win.document.createRange;

		const sel = win.document.getSelection()!;
		// Caret at (root, 1) — right after the tall div — must scroll to bottom (276) and stay idempotent
		const rEnd = win.document.createRange();
		rEnd.setStart(root, 1);
		rEnd.collapse(true);
		sel.removeAllRanges();
		sel.addRange(rEnd);
		root.scrollTop = 0;
		scrollCaretIntoView(root);
		expect(root.scrollTop).toBe(276);
		scrollCaretIntoView(root);
		expect(root.scrollTop).toBe(276);

		// Caret at (root, 0) — right before the tall div — must scroll back to top (0) and stay idempotent
		const rStart = win.document.createRange();
		rStart.setStart(root, 0);
		rStart.collapse(true);
		sel.removeAllRanges();
		sel.addRange(rStart);
		scrollCaretIntoView(root);
		expect(root.scrollTop).toBe(0);
		scrollCaretIntoView(root);
		expect(root.scrollTop).toBe(0);
	});

	test("scrollCaretIntoView handles iOS visualViewport-only shrink (scrolls above keyboard and pans host when maxed or non-scrollable)", () => {
		const mkRect = (top: number, height: number): DOMRect =>
			({ top, bottom: top + height, left: 0, right: 300, width: 300, height, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
		const host = win.document.createElement("div") as unknown as HTMLDivElement;
		host.dataset.part = "composer.box";
		let hostScrollCalls = 0;
		host.scrollIntoView = () => {
			hostScrollCalls += 1;
		};
		host.appendChild(root as unknown as Node);
		win.document.body.appendChild(host as unknown as Node);

		root.style.paddingTop = "12px";
		root.style.paddingBottom = "4px";
		root.style.lineHeight = "24px";

		Object.defineProperty(win, "innerHeight", { value: 844, configurable: true });
		let vvState = { height: 600, offsetTop: 0, scale: 1 };
		Object.defineProperty(win, "visualViewport", {
			get: () => vvState,
			configurable: true,
		});

		// Case A: scrollable editor [450..670] straddles keyboard at y=600, caret at y=640..664 (inside editor, behind keyboard)
		renderEditorDom(root, tokenizeComposer("a\nb\nc", known));
		const lastText = root.childNodes[4] as Text;
		Object.defineProperty(root, "clientHeight", { value: 220, configurable: true });
		Object.defineProperty(root, "scrollHeight", { value: 400, configurable: true }); // maxScrollTop = 180
		root.getBoundingClientRect = () => mkRect(450, 220);

		const origCreateRange = win.document.createRange.bind(win.document);
		let caretBaseTop = 640;
		win.document.createRange = (() => {
			const r = origCreateRange();
			r.getClientRects = (() => {
				if (r.startContainer === lastText) return [mkRect(caretBaseTop + 3 - root.scrollTop, 18)] as unknown as DOMRectList;
				return [] as unknown as DOMRectList;
			}) as typeof r.getClientRects;
			return r;
		}) as typeof win.document.createRange;

		root.scrollTop = 0;
		scrollCaretIntoView(root, "a\nb\nc".length);
		// viewBottom = min(666, 600 - 4) = 596; lineBottom = 664 -> scrolls +68 so caret lifts above keyboard without panning host
		expect(root.scrollTop).toBe(68);
		expect(hostScrollCalls).toBe(0);

		// Case B: already at maxScrollTop and caret still sits below vvBottom -> falls back to host.scrollIntoView
		caretBaseTop = 820; // even at scrollTop=180, lineTop=640, lineBottom=664 > 600
		root.scrollTop = 180;
		scrollCaretIntoView(root, "a\nb\nc".length);
		expect(root.scrollTop).toBe(180);
		expect(hostScrollCalls).toBe(1);

		// Case C: short non-scrollable draft (scrollHeight === clientHeight) behind keyboard -> pans host
		hostScrollCalls = 0;
		Object.defineProperty(root, "clientHeight", { value: 40, configurable: true });
		Object.defineProperty(root, "scrollHeight", { value: 40, configurable: true });
		root.getBoundingClientRect = () => mkRect(700, 40);
		caretBaseTop = 712;
		root.scrollTop = 0;
		scrollCaretIntoView(root, "a\nb\nc".length);
		expect(hostScrollCalls).toBe(1);

		// Case D: iOS already panned visualViewport.offsetTop so caret is inside [offsetTop, offsetTop+height] -> no-op
		hostScrollCalls = 0;
		vvState = { height: 444, offsetTop: 400, scale: 1 }; // visible [400..844]
		scrollCaretIntoView(root, "a\nb\nc".length);
		expect(hostScrollCalls).toBe(0);

		// Case E: focused empty childless root at (root, 0) occluded by keyboard -> derives first line & pans host
		hostScrollCalls = 0;
		renderEditorDom(root, []);
		expect(root.childNodes.length).toBe(0);
		const sel = win.document.getSelection()!;
		const rEmpty = win.document.createRange();
		rEmpty.setStart(root, 0);
		rEmpty.collapse(true);
		sel.removeAllRanges();
		sel.addRange(rEmpty);
		vvState = { height: 500, offsetTop: 0, scale: 1 }; // keyboard top at 500; empty root sits at 700..740
		scrollCaretIntoView(root);
		expect(hostScrollCalls).toBe(1);

		// Once visualViewport pans to cover [400..900], empty root is visible -> no-op
		hostScrollCalls = 0;
		vvState = { height: 500, offsetTop: 400, scale: 1 };
		scrollCaretIntoView(root);
		expect(hostScrollCalls).toBe(0);

		// Case F: single empty Text child with selection at (root, 1) where Range returns 0x0 -> derives first line & pans host
		hostScrollCalls = 0;
		root.appendChild(win.document.createTextNode("") as unknown as Node);
		const rAfterEmpty = win.document.createRange();
		rAfterEmpty.setStart(root, 1);
		rAfterEmpty.collapse(true);
		sel.removeAllRanges();
		sel.addRange(rAfterEmpty);
		vvState = { height: 500, offsetTop: 0, scale: 1 };
		scrollCaretIntoView(root);
		expect(hostScrollCalls).toBe(1);
	});

describe("composer delete", () => {
	/** One Backspace as the browser sends it: the caret at the draft's end, the draft re-tokenised after the delete. */
	const backspace = (parts: readonly ComposerPart[], caret: number) => deleteRange(parts, caret, caret, "backward");
	const kind = { commands: ["prompt:tidy-work"], skills: [{ name: "orchestrate" }], mentions: ["미나"], images: 1, paths: [] };

	test("the reported sequence removes a picked template chip and its space back to an empty draft", () => {
		// "/prompt:tidy-work " is <span.tok> + " " in the DOM; the browser's own two Backspaces left "\n" behind for ever.
		const first = backspace(tokenizeComposer("/prompt:tidy-work ", kind), "/prompt:tidy-work ".length)!;
		expect(first).toEqual({ text: "/prompt:tidy-work", caret: 17 });
		const second = backspace(tokenizeComposer(first.text, kind), first.caret)!;
		expect(second).toEqual({ text: "", caret: 0 });
		renderEditorDom(root, tokenizeComposer(second.text, kind));
		expect(root.childNodes.length).toBe(0);
		expect(readEditorText(root)).toBe("");
	});

	test("a chip between text goes whole and keeps the text around it", () => {
		const raw = "see @미나 now";
		const parts = tokenizeComposer(raw, kind);
		expect(deleteRange(parts, 5, 5, "backward")).toEqual({ text: "see  now", caret: 4 });
		expect(deleteRange(parts, 5, 5, "forward")).toEqual({ text: "see  now", caret: 4 }); // inside the chip's span
		expect(deleteRange(parts, 2, 2, "forward")).toEqual({ text: "se @미나 now", caret: 2 }); // plain text: one character
		expect(deleteRange(parts, 6, 6, "backward")).toEqual({ text: "see  now", caret: 4 }); // from inside the chip's span
	});

	test("a chip right after a newline goes without touching the newline", () => {
		const raw = "first\n@미나 tail";
		expect(deleteRange(tokenizeComposer(raw, kind), 9, 9, "backward")).toEqual({ text: "first\n tail", caret: 6 });
		expect(deleteRange(tokenizeComposer(raw, kind), 6, 6, "forward")).toEqual({ text: "first\n tail", caret: 6 });
	});

	test("a selection that partly covers chips is widened to the whole chips", () => {
		const raw = "aa @미나 bb #image1 cc";
		const parts = tokenizeComposer(raw, kind);
		// selecting "나 b" and half of #image1: both chips go whole, the untouched text stays
		expect(deleteRange(parts, 5, 15, "backward")).toEqual({ text: "aa  cc", caret: 3 });
		// a selection that starts and ends inside one chip removes that chip
		expect(deleteRange(parts, 4, 5, "forward")).toEqual({ text: "aa  bb #image1 cc", caret: 3 });
		// a selection inside plain text is a plain deletion
		expect(deleteRange(parts, 1, 2, "backward")).toEqual({ text: "a @미나 bb #image1 cc", caret: 1 });
	});

	test("emoji and Hangul step by grapheme, not by code unit", () => {
		expect(deleteRange([{ kind: "text", text: "a😀" }], 3, 3, "backward")).toEqual({ text: "a", caret: 1 });
		expect(deleteRange([{ kind: "text", text: "a😀b" }], 1, 1, "forward")).toEqual({ text: "ab", caret: 1 });
		expect(deleteRange([{ kind: "text", text: "한글" }], 2, 2, "backward")).toEqual({ text: "한", caret: 1 });
		expect(deleteRange([{ kind: "text", text: "한글" }], 0, 0, "forward")).toEqual({ text: "글", caret: 0 });
		// a decomposed cluster stays one step
		expect(deleteRange([{ kind: "text", text: "e\u0301x" }], 2, 2, "backward")).toEqual({ text: "x", caret: 0 });
		expect(deleteRange([{ kind: "text", text: "" }], 0, 0, "backward")).toBeNull();
		expect(deleteRange([{ kind: "text", text: "ab" }], 0, 0, "backward")).toBeNull();
		expect(deleteRange([{ kind: "text", text: "ab" }], 2, 2, "forward")).toBeNull();
	});

	test("two adjacent chips: the caret between them removes the one on the deleted side", () => {
		const parts: ComposerPart[] = [
			{ kind: "mention", text: "@D1", name: "D1" },
			{ kind: "mention", text: "@D2", name: "D2" },
			{ kind: "text", text: " tail" },
		];
		expect(deleteRange(parts, 3, 3, "backward")).toEqual({ text: "@D2 tail", caret: 0 });
		expect(deleteRange(parts, 3, 3, "forward")).toEqual({ text: "@D1 tail", caret: 3 });
		// a selection of both chips goes together
		expect(deleteRange(parts, 1, 4, "forward")).toEqual({ text: " tail", caret: 0 });
	});

	test("stripDeleteFiller drops the stray newline a deletion leaves, but keeps a genuine one", () => {
		expect(stripDeleteFiller("hello", "hell")).toBe("hell");
		expect(stripDeleteFiller("/prompt:tidy-work ", "/prompt:tidy-work\n")).toBe("/prompt:tidy-work");
		expect(stripDeleteFiller("a\nb", "a\n")).toBe("a\n"); // "b" removed: the newline was there before
		expect(stripDeleteFiller("a\nb", "a")).toBe("a");
		expect(stripDeleteFiller("x", "")).toBe("");
		expect(stripDeleteFiller("ab\n", "ab")).toBe("ab");
		expect(stripDeleteFiller("a\nb\n", "a\n")).toBe("a\n");
	});

	test("needsManagedDelete stays out of the browser's way for plain text away from chips", () => {
		const parts = tokenizeComposer("hello @미나 world", kind); // "hello " 0..6, "@미나" 6..9, " world" 9..15
		expect(needsManagedDelete(parts, 3, 3, "backward")).toBe(false);
		expect(needsManagedDelete(parts, 3, 3, "forward")).toBe(false);
		expect(needsManagedDelete(parts, 2, 4, "backward")).toBe(false);
		expect(needsManagedDelete(tokenizeComposer("plain draft", kind), 5, 5, "backward")).toBe(false);
		// beside a chip, inside it, over it, or emptying the draft is ours
		expect(needsManagedDelete(parts, 6, 6, "backward")).toBe(true);
		expect(needsManagedDelete(parts, 6, 6, "forward")).toBe(true);
		expect(needsManagedDelete(parts, 8, 8, "backward")).toBe(true);
		expect(needsManagedDelete(parts, 9, 9, "forward")).toBe(true);
		expect(needsManagedDelete(parts, 5, 7, "backward")).toBe(true);
		expect(needsManagedDelete(tokenizeComposer("ab", kind), 1, 1, "backward")).toBe(false);
		expect(needsManagedDelete(tokenizeComposer("a", kind), 1, 1, "backward")).toBe(true);
		expect(needsManagedDelete([], 0, 0, "backward")).toBe(false);
	});
});
});

describe("caret line", () => {
	const rect = (top: number, height: number, left = 0, width = 300): DOMRect =>
		({ top, bottom: top + height, left, right: left + width, width, height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;

	const caretAt = (node: Node, offset: number) => {
		const sel = win.document.getSelection()!;
		const r = win.document.createRange();
		r.setStart(node, offset);
		r.collapse(true);
		sel.removeAllRanges();
		sel.addRange(r);
	};

	test("an empty last line is that line, not the whole grown editor", () => {
		renderEditorDom(root, tokenizeComposer("one\ntwo\n", known));
		root.style.paddingTop = "12px";
		root.style.paddingBottom = "4px";
		root.style.lineHeight = "24px";
		root.getBoundingClientRect = () => rect(500, 220);
		Object.defineProperty(root, "clientHeight", { value: 220, configurable: true });
		Object.defineProperty(root, "scrollHeight", { value: 316, configurable: true }); // 12 + 300 + 4: three 24px lines
		// caret on the empty line before the sentinel <br> (children: text, br, text, br, sentinel)
		caretAt(root, root.childNodes.length - 1);
		const line = caretLineRect(root)!;
		expect(line.bottom - line.top).toBe(24); // one line, not the editor's 220px
		expect(line.top).toBe(500 + 316 - 4 - 24); // the last line of the content box, above the bottom padding
	});

	test("a caret right after a chip sits on the chip's line, not the editor's box", () => {
		renderEditorDom(root, tokenizeComposer("one @D1", known));
		root.style.paddingTop = "12px";
		root.style.paddingBottom = "4px";
		root.style.lineHeight = "24px";
		root.getBoundingClientRect = () => rect(500, 120);
		const chip = root.querySelector<HTMLElement>("[data-token]")!;
		chip.getBoundingClientRect = () => rect(566, 20); // the third line, 12 + 2*24 under the box's top
		caretAt(root, root.childNodes.length);
		const line = caretLineRect(root)!;
		expect(line.top).toBe(566);
		expect(line.bottom).toBe(586);
	});

	test("a caret outside the editor has no line", () => {
		renderEditorDom(root, tokenizeComposer("text", known));
		const outside = win.document.createElement("div");
		outside.textContent = "elsewhere";
		win.document.body.appendChild(outside);
		caretAt(outside.firstChild!, 0);
		expect(caretLineRect(root)).toBeNull();
	});
});

test("model chip shows a label but keeps the full connection, id and trailing particle", () => {
	const raw = "$[router/a/model]에게 $[api/model]";
	const parts = tokenizeComposer(raw, { ...known, modelLabel: () => "Fast" });
	const end = raw.indexOf("에게");
	expect(deleteRange(parts, end, end, "backward")).toEqual({ text: raw.slice(end), caret: 0 });
	renderEditorDom(root, parts);
	expect(readEditorText(root)).toBe(raw);
	expect(domMatchesParts(root, parts)).toBe(true);
	expect(root.querySelectorAll(".tok.model > .model-logo")).toHaveLength(2);
	expect([...root.querySelectorAll<HTMLElement>(".tok.model")].map(c => [c.textContent, c.dataset.tip])).toEqual([["Fast", "router/a/model"], ["Fast", "api/model"]]);
});
