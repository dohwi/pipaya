import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { keyboardImages } from "../src/lib/composer/keyboard-images";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const frame = (id: string, image = png) => new Uint8Array([...new TextEncoder().encode(`${id}\n`), ...image]).buffer;

class Keyboard extends EventTarget {
	ids: string[] = [];
	postMessage(id: string) { this.ids.push(id); }
	send(data: unknown) { this.dispatchEvent(new MessageEvent("message", { data })); }
}

describe("Android keyboard clipboard", () => {
	let win: Window, field: HTMLElement, keyboard: Keyboard, received: (File | null)[];
	const saved = new Map<string, PropertyDescriptor | undefined>();
	beforeEach(() => {
		win = new Window();
		for (const [key, value] of Object.entries({ window: win, document: win.document })) {
			saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
			Object.defineProperty(globalThis, key, { value, configurable: true });
		}
		field = document.body.appendChild(document.createElement("textarea"));
		keyboard = new Keyboard();
		received = [];
	});
	afterEach(() => {
		win.close();
		for (const [key, desc] of saved) {
			if (desc) Object.defineProperty(globalThis, key, desc);
			else Reflect.deleteProperty(globalThis, key);
		}
	});
	function register() {
		Object.assign(win, { pipayaKeyboard: keyboard });
		return keyboardImages(field, file => received.push(file))!;
	}
	test("an ordinary browser keeps its normal paste path", () => {
		expect(keyboardImages(field, () => { throw Error(); })).toBeUndefined();
	});
	test("the original PNG becomes a file only for the focused draft", async () => {
		const dispose = register();
		expect(keyboard.ids).toEqual([]);
		field.focus();
		const id = keyboard.ids[0]!;
		expect(id).toMatch(/^[a-z0-9]{1,32}$/);
		keyboard.send(frame(id));
		expect(received).toHaveLength(1);
		expect(received[0]?.name).toBe("pasted.png");
		expect(received[0]?.type).toBe("image/png");
		expect(Buffer.from(await received[0]!.arrayBuffer())).toEqual(png);
		field.blur();
		expect(keyboard.ids.at(-1)).toBe("");
		keyboard.send(frame(id));
		field.focus();
		keyboard.send(frame(id));
		dispose();
		expect(received).toHaveLength(1);
	});
	test("a switch that keeps DOM focus drops stale replies, including errors", () => {
		field.focus();
		const dispose = register();
		const first = keyboard.ids[0]!;
		dispose();
		expect(keyboard.ids.at(-1)).toBe("");
		const cleanup = register();
		const second = keyboard.ids.at(-1)!;
		expect(second).not.toBe(first);
		keyboard.send(first);
		keyboard.send(frame(first));
		keyboard.send(new ArrayBuffer(0));
		expect(received).toEqual([]);
		keyboard.send(second);
		keyboard.send(frame(second, Buffer.from("<svg/>")));
		cleanup();
		keyboard.send(frame(second));
		expect(received).toEqual([null, null]);
	});
});
