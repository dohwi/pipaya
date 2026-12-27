import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { keepKeyboard, typingOnTouch } from "../src/lib/focus";

const KEYS = ["window", "document", "matchMedia", "Element"] as const;
const saved = new Map<string, PropertyDescriptor | undefined>();
let win: Window;
let touch = true;
const vv = { width: 390, height: 800 };
const screenOf = (width: number, height: number, inner = height) => { Object.assign(vv, { width, height }); win.happyDOM.setViewport({ width, height: inner }); };

beforeEach(() => {
	win = new Window({ width: 390, height: 800 });
	Object.defineProperty(win, "visualViewport", { value: vv, configurable: true });
	const values = { window: win, document: win.document, matchMedia: () => ({ matches: touch }), Element: win.Element };
	for (const k of KEYS) {
		saved.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
		Object.defineProperty(globalThis, k, { value: values[k], configurable: true, writable: true });
	}
	touch = true;
	screenOf(390, 800);
	win.document.body.innerHTML = '<div id="box"><textarea></textarea><button></button><input></div>';
	win.document.querySelector("textarea")!.focus();
	typingOnTouch(); // the height before the keyboard
	vv.height = 500;
});

afterEach(() => {
	for (const k of KEYS) {
		const d = saved.get(k);
		if (d) Object.defineProperty(globalThis, k, d);
		else Reflect.deleteProperty(globalThis, k);
	}
	win.close();
});

function press(selector: string) {
	let presses = 0;
	const box = win.document.querySelector("#box") as unknown as HTMLElement;
	const action = keepKeyboard(box, () => presses++);
	const target = win.document.querySelector(selector)!;
	target.dispatchEvent(new win.PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
	const down = new win.MouseEvent("mousedown", { bubbles: true, cancelable: true });
	target.dispatchEvent(down);
	action.destroy();
	return { kept: down.defaultPrevented, presses };
}

describe("keepKeyboard", () => {
	test("a button pressed while the keyboard is up leaves the focus in the field", () => {
		expect(typingOnTouch()).toBe(true);
		expect(press("button")).toEqual({ kept: true, presses: 1 });
	});

	test("another field still takes the focus", () => {
		expect(press("input")).toEqual({ kept: false, presses: 0 });
	});

	test("a focused field whose keyboard was hidden (Android Back) is left alone", () => {
		vv.height = 800;
		expect(press("button")).toEqual({ kept: false, presses: 0 });
	});

	test("a pinch zoom is not a keyboard", () => {
		Object.assign(vv, { width: 195, height: 400 });
		expect(typingOnTouch()).toBe(false);
	});

	test("a page scale below 100% is not a keyboard", () => {
		win.happyDOM.setViewport({ width: 488, height: 1000 });
		Object.assign(vv, { width: 488, height: 1000, scale: 0.8 });
		expect(typingOnTouch()).toBe(false);
		vv.height = 600;
		expect(typingOnTouch()).toBe(true);
	});

	test("Android shrinks the window itself, and a rotation while typing keeps the keyboard", () => {
		screenOf(390, 500);
		expect(typingOnTouch()).toBe(true);
		screenOf(801, 180);
		expect(typingOnTouch()).toBe(true);
		screenOf(801, 380);
		expect(typingOnTouch()).toBe(false);
	});

	test("a split screen made with no field focused starts a new height", () => {
		const field = win.document.querySelector("textarea")!;
		field.blur();
		screenOf(390, 400);
		typingOnTouch();
		field.focus();
		expect(typingOnTouch()).toBe(false);
	});

	test("nothing changes with a mouse", () => {
		touch = false;
		expect(press("button")).toEqual({ kept: false, presses: 0 });
	});
});
