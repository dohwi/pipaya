import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { DRAG_SLOP, installTouchPress, pressTarget } from "../src/lib/touch-press";

/** Touch feedback is a mark on the pressed control, so the assertions read `data-touch-press` off the page. */
function setup() {
	const win = new Window({ url: "http://localhost/" });
	const doc = win.document as unknown as Document;
	doc.body.innerHTML = `
		<nav id="nav"><button id="plain">plain</button></nav>
		<div role="button" id="fake"><span id="inner">inner</span></div>
		<div role="tab" id="tab">tab</div>
		<div role="option" id="option">option</div>
		<div role="menuitem" id="menuitem">menuitem</div>
		<details><summary id="sum">more</summary><p>body</p></details>
		<input id="check" type="checkbox">
		<button id="off" disabled>off</button>
		<button id="aria" aria-disabled="true">aria</button>
		<fieldset id="fs" inert><button id="inert">inert</button></fieldset>
		<p id="text">just text</p>
		<div id="composer" contenteditable="true">typing</div>
	`;
	const $ = (id: string) => doc.getElementById(id) as HTMLElement;
	const off = installTouchPress(win as unknown as Window);
	const ptr = (target: EventTarget, type: string, init: PointerEventInit = {}) => {
		const e = new win.PointerEvent(type, {
			bubbles: true,
			cancelable: true,
			pointerType: "touch",
			pointerId: 2,
			isPrimary: true,
			button: 0,
			clientX: 40,
			clientY: 40,
			...init,
		});
		target.dispatchEvent(e as unknown as Event);
		return e as unknown as PointerEvent;
	};
	const marked = () => [...doc.querySelectorAll("[data-touch-press]")].map((el) => el.id);
	return { win, doc, $, off, ptr, marked };
}

describe("touch press delegation", () => {
	test("a primary touch press marks the nearest button, summary or ARIA widget", () => {
		const { $, ptr, marked } = setup();
		for (const id of ["plain", "tab", "option", "menuitem", "sum", "check"]) {
			ptr($(id), "pointerdown");
			expect(marked()).toEqual([id]);
			ptr($(id), "pointerup");
			expect(marked()).toEqual([]);
		}
		// the finger lands on a child: the control it belongs to is what presses
		ptr($("inner"), "pointerdown");
		expect(marked()).toEqual(["fake"]);
	});

	test("a press still marks when the page stops the event before it reaches the control", () => {
		const { win, doc, $, ptr, marked } = setup();
		const stop = (e: Event) => {
			e.preventDefault();
			e.stopPropagation();
		};
		doc.addEventListener("pointerdown", stop, true);
		win.addEventListener("pointerdown", stop, true);
		try {
			ptr($("plain"), "pointerdown");
			expect(marked()).toEqual(["plain"]);
		} finally {
			doc.removeEventListener("pointerdown", stop, true);
			win.removeEventListener("pointerdown", stop, true);
		}
	});

	test("mouse, pen, a second finger and presses that do nothing are skipped", () => {
		const { $, ptr, marked } = setup();
		ptr($("plain"), "pointerdown", { pointerType: "mouse", pointerId: 1 });
		ptr($("plain"), "pointerdown", { pointerType: "pen" });
		ptr($("plain"), "pointerdown", { isPrimary: false });
		expect(marked()).toEqual([]);
		// disabled, aria-disabled, inert, and plain text/editable surfaces are not controls
		for (const id of ["off", "aria", "inert", "text", "composer"]) {
			ptr($(id), "pointerdown");
			expect(marked()).toEqual([]);
		}
		// one finger owns the press: a second one does not mark a second control
		ptr($("plain"), "pointerdown");
		ptr($("tab"), "pointerdown", { pointerId: 3, isPrimary: false });
		expect(marked()).toEqual(["plain"]);
	});

	test("the mark comes off on lift, cancel, a drag past the slop, blur, a hidden page, or teardown", () => {
		const { win, doc, $, off, ptr, marked } = setup();

		ptr($("plain"), "pointerdown");
		ptr(doc.body, "pointerup");
		expect(marked()).toEqual([]);

		ptr($("plain"), "pointerdown");
		ptr($("plain"), "pointercancel");
		expect(marked()).toEqual([]);

		// a scroll or a row drag takes the press with it, and coming back does not bring it back
		ptr($("plain"), "pointerdown", { clientX: 40, clientY: 40 });
		ptr($("plain"), "pointermove", { clientX: 40, clientY: 40 + DRAG_SLOP });
		expect(marked()).toEqual(["plain"]);
		ptr($("plain"), "pointermove", { clientX: 40, clientY: 40 + DRAG_SLOP + 1 });
		expect(marked()).toEqual([]);
		ptr($("plain"), "pointermove", { clientX: 40, clientY: 40 });
		expect(marked()).toEqual([]);
		ptr($("plain"), "pointerup");

		ptr($("plain"), "pointerdown");
		win.dispatchEvent(new win.Event("blur") as unknown as Event);
		expect(marked()).toEqual([]);

		ptr($("plain"), "pointerdown");
		Object.defineProperty(doc, "hidden", { value: true, configurable: true });
		doc.dispatchEvent(new win.Event("visibilitychange") as unknown as Event);
		expect(marked()).toEqual([]);
		Object.defineProperty(doc, "hidden", { value: false, configurable: true });

		ptr($("plain"), "pointerdown");
		off();
		expect(marked()).toEqual([]);
		ptr($("tab"), "pointerdown");
		expect(marked()).toEqual([]);
	});

	test("a new primary touch recovers after a missed release", () => {
		const { $, ptr, marked } = setup();
		ptr($("plain"), "pointerdown");
		ptr($("tab"), "pointerdown", { pointerId: 4 });
		ptr($("plain"), "pointerup");
		expect(marked()).toEqual(["tab"]);
	});

	test("another pointer's move or lift leaves the pressed control alone", () => {
		const { $, ptr, marked } = setup();
		ptr($("plain"), "pointerdown", { pointerId: 2 });
		ptr($("plain"), "pointermove", { pointerId: 1, pointerType: "mouse", clientX: 400, clientY: 400 });
		ptr($("plain"), "pointerup", { pointerId: 1, pointerType: "mouse" });
		expect(marked()).toEqual(["plain"]);
	});
});

describe("pressTarget", () => {
	test("resolves the nearest control, skipping ones a finger cannot press", () => {
		const { doc, $ } = setup();
		expect(pressTarget($("inner"))).toBe($("fake"));
		expect(pressTarget($("plain"))).toBe($("plain"));
		expect(pressTarget($("text"))).toBeNull();
		expect(pressTarget(null)).toBeNull();
		expect(pressTarget($("off"))).toBeNull();
		expect(pressTarget($("inert"))).toBeNull();
		expect(pressTarget(doc.body)).toBeNull();
	});
});
