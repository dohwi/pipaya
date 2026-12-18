import { expect, test } from "bun:test";
import { emit, TauriEvent } from "@tauri-apps/api/event";
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { guardWindowClose } from "../src/lib/window-close";

test("tray close leaves work alone; explicit quit respects cancel and confirmation", async () => {
	const original = Object.getOwnPropertyDescriptor(globalThis, "window");
	Object.defineProperty(globalThis, "window", { configurable: true, value: { crypto } });
	try {
		let hide = true;
		let confirm = false;
		const calls: string[] = [];
		mockWindows("main");
		mockIPC((command) => {
			calls.push(command);
			return command === "hide_to_tray" && hide;
		}, { shouldMockEvents: true });
		const off = guardWindowClose(async () => {
			calls.push("ask");
			return confirm;
		});
		const close = async () => {
			await Bun.sleep(10);
			await emit(TauriEvent.WINDOW_CLOSE_REQUESTED);
			await Bun.sleep(10);
			return calls.splice(0);
		};
		expect(await close()).toEqual(["hide_to_tray"]);
		hide = false;
		expect(await close()).toEqual(["hide_to_tray", "ask"]);
		confirm = true;
		expect(await close()).toEqual(["hide_to_tray", "ask", "plugin:window|destroy"]);
		off();
		expect(await close()).toEqual([]);
	} finally {
		if (original) Object.defineProperty(globalThis, "window", original);
		else Reflect.deleteProperty(globalThis, "window");
	}
});
