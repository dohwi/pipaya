import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { chatIntent } from "../src/lib/chat-intent";

function setup() {
	const win = new Window();
	const doc = win.document as unknown as Document;
	doc.body.innerHTML = '<div><span>tab</span><button>close</button><input></div>';
	const tab = doc.querySelector("div")!;
	const calls: string[] = [];
	const action = chatIntent(tab, () => calls.push("tab"));
	function pointer(name: string, options: PointerEventInit = {}, target: Element = tab) {
		const event = new win.PointerEvent(`pointer${name}`, { bubbles: true, cancelable: true, isPrimary: true, pointerType: "mouse", button: 0, ...options });
		expect(target.dispatchEvent(event as unknown as Event)).toBe(true);
	}
	return { pointer, tab, action, calls };
}

test("tab and group chip presses read ahead without swallowing the press", async () => {
	const { pointer, tab, action, calls } = setup();
	pointer("enter");
	pointer("down", {}, tab.querySelector("span")!);
	expect(calls).toEqual(["tab"]);
	await Bun.sleep(110);
	expect(calls).toEqual(["tab"]);
	action.destroy();
	const chip = chatIntent(tab.querySelector("button")!, () => calls.push("chip"));
	pointer("down", { pointerType: "pen" }, tab.querySelector("button")!);
	expect(calls).toEqual(["tab", "chip"]);
	chip.destroy();
});

test("mouse rest respects leave, cancelled drags, touch scrolling, controls and recycled rows", async () => {
	const { pointer, tab, action, calls } = setup();
	for (const opts of [{ isPrimary: false }, { pointerType: "touch" }, { button: 2 }, { button: 1 }]) pointer("down", opts);
	for (const selector of ["button", "input"]) pointer("down", {}, tab.querySelector(selector)!);
	for (const stop of ["leave", "cancel"]) { pointer("enter"); pointer(stop); }
	pointer("enter");
	action.update(() => calls.push("new"));
	pointer("enter");
	pointer("over", {}, tab.querySelector("button")!);
	pointer("enter", { buttons: 1 });
	pointer("enter", { pointerType: "touch" });
	await Bun.sleep(110);
	expect(calls).toEqual([]);
	pointer("enter");
	expect(calls).toEqual([]);
	await Bun.sleep(110);
	expect(calls).toEqual(["new"]);
	pointer("enter");
	action.destroy();
	pointer("down");
	await Bun.sleep(110);
	expect(calls).toEqual(["new"]);
});

test("hover needs sustained focus for CLI startup; reading alone never commits to opening the chat", async () => {
	const { tab, pointer, action, calls } = setup();
	let focused = true;
	Object.defineProperties(tab.ownerDocument, { visibilityState: { value: "visible" }, hasFocus: { value: () => focused } });
	action.update(phase => calls.push(phase));
	pointer("enter");
	await Bun.sleep(125);
	expect(calls).toEqual(["read"]);
	pointer("leave");
	await Bun.sleep(175);
	expect(calls).toEqual(["read"]);
	pointer("enter");
	await Bun.sleep(310);
	expect(calls).toEqual(["read", "read", "prepare"]);
	focused = false;
	pointer("enter");
	await Bun.sleep(310);
	expect(calls.at(-1)).toBe("read");
	action.destroy();
});
