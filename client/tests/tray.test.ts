import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mockIPC } from "@tauri-apps/api/mocks";
import type { Activity } from "../src/lib/activity";
import { setLang } from "../src/lib/i18n";
import { bindingsFrom, DEFAULT_BINDINGS, inLongerShortcut, macCloseWindowKey } from "../src/lib/keys";
import { readSettingsDeviceCaps } from "../src/lib/settings-device";
import { queryWords, searchSettings } from "../src/lib/settings-search";
import { appTakesKey } from "../src/lib/terminal";
import { createTrayStatus, hasTray, setTrayVisible, trayStatus } from "../src/lib/tray";

beforeEach(() => setLang("ko"));
afterAll(() => setLang("en"));

const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15";
const WINDOWS = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/140.0 Edg/140.0";
const counts = (c: Partial<Record<Activity, number>> = {}) => ({ asking: 0, failed: 0, done: 0, working: 0, idle: 0, ...c });

async function on(userAgent: string, tauri: boolean, run: () => unknown) {
	const saved = ["window", "navigator"].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
	Object.defineProperty(globalThis, "window", { configurable: true, value: { crypto, ...(tauri ? { __TAURI_INTERNALS__: {} } : {}) } });
	Object.defineProperty(globalThis, "navigator", { configurable: true, value: { userAgent, platform: "", maxTouchPoints: 0 } });
	try {
		await run();
	} finally {
		for (const [k, d] of saved) d ? Object.defineProperty(globalThis, k, d) : Reflect.deleteProperty(globalThis, k);
	}
}

describe("tray status", () => {
	test("the most urgent state colours the icon; idle chats do not count", () => {
		expect(trayStatus(counts())).toEqual({ status: "idle", detail: "" });
		expect(trayStatus(counts({ idle: 9 }))).toEqual({ status: "idle", detail: "" });
		expect(trayStatus(counts({ working: 2, idle: 1 }))).toEqual({ status: "working", detail: "작업 중 2" });
		expect(trayStatus(counts({ working: 1, done: 3 })).status).toBe("done");
		expect(trayStatus(counts({ done: 1, failed: 1 })).status).toBe("failed");
		expect(trayStatus(counts({ asking: 1, failed: 2, done: 3, working: 4 }))).toEqual({ status: "asking", detail: "확인 필요 1 · 실패 2 · 작업 완료 3 · 작업 중 4" });
	});

	test("only changes are sent, in order, and one failed call does not stop the next", async () => {
		await on(MAC, true, async () => {
			const sent: unknown[] = [];
			mockIPC((command, args) => {
				sent.push([command, args]);
				if (sent.length === 1) throw new Error("no tray");
			});
			const send = createTrayStatus(20);
			send(counts({ working: 1 }));
			send(counts({ working: 1, idle: 5 }));
			await Bun.sleep(5);
			send(counts({ done: 1 }));
			await setTrayVisible(false);
			await Bun.sleep(60); // the failed one is not sent again: a newer one replaced it
			expect(sent.filter((x) => (x as [string])[0] === "set_tray_status")).toEqual([
				["set_tray_status", { status: "working", detail: "작업 중 1" }],
				["set_tray_status", { status: "done", detail: "작업 완료 1" }],
			]);
			expect(sent).toContainEqual(["set_tray_visible", { visible: false }]);
		});
	});

	test("a status that failed is sent again until it is shown", async () => {
		await on(WINDOWS, true, async () => {
			const sent: unknown[] = [];
			mockIPC((_, args) => {
				if (sent.push(args) < 3) throw new Error("no taskbar yet");
			});
			createTrayStatus(5)(counts({ done: 1 }));
			await Bun.sleep(80);
			expect(sent).toEqual(Array(3).fill({ status: "done", detail: "작업 완료 1" }));
		});
	});

	test("the setting is offered only where there is a tray", async () => {
		const offered = () => searchSettings(queryWords("트레이"), { hasServer: false, device: readSettingsDeviceCaps(), shortcuts: [] }).some((h) => h.title === "트레이 아이콘");
		const cases: [string, boolean, boolean][] = [
			[MAC, true, true], [WINDOWS, true, true], [MAC, false, false],
			["Mozilla/5.0 (X11; Linux x86_64)", true, false], ["Mozilla/5.0 (Linux; Android 16)", true, false],
		];
		for (const [ua, tauri, want] of cases) await on(ua, tauri, () => {
			expect(hasTray(), ua).toBe(want);
			expect(offered(), ua).toBe(want);
		});
	});
});

describe("close window shortcut", () => {
	const key = (over: object = {}) => ({ code: "KeyW", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...over });
	const bound = { ...DEFAULT_BINDINGS, closeWindow: "Mod+W" };

	test("⌘W closes the Mac window, also from a terminal; Ctrl+W stays the shell's", () => {
		expect(macCloseWindowKey(key({ metaKey: true }), bound, true)).toBe("close");
		expect(appTakesKey(key({ metaKey: true }), bound, false, true, true)).toBe(true);
		expect(macCloseWindowKey(key({ ctrlKey: true }), bound, true)).toBe("leave");
		expect(appTakesKey(key({ ctrlKey: true }), bound, true, true, true)).toBe(false);
	});
	test("other keys, an unbound action and other systems follow the usual rules", () => {
		expect(macCloseWindowKey(key(), bound, true)).toBeNull();
		expect(macCloseWindowKey(key({ metaKey: true, shiftKey: true }), bound, true)).toBeNull();
		expect(macCloseWindowKey(key({ metaKey: true }), { ...bound, closeWindow: "" }, true)).toBeNull();
		expect(macCloseWindowKey(key({ ctrlKey: true }), bound, false)).toBeNull();
		expect(appTakesKey(key({ ctrlKey: true }), bound, false, true, false)).toBe(false);
	});
	test("a longer shortcut with the same key keeps it", () => {
		const cmd = { mod: true, alt: false, shift: false };
		expect(inLongerShortcut(cmd, ["W"], bound)).toBe(false);
		expect(inLongerShortcut(cmd, ["W"], { ...bound, openGraph: "Mod+W+X" })).toBe(true);
		expect(inLongerShortcut(cmd, ["Y", "W"], bound)).toBe(false);
		expect(inLongerShortcut(cmd, ["Y", "W"], { ...bound, openGraph: "Mod+Y+W" })).toBe(true);
	});
	test("a shortcut the user chose keeps its keys when a settings file is restored over a new default", () => {
		const taken = DEFAULT_BINDINGS.toggleSidebar;
		const b = bindingsFrom({ closeSession: taken });
		expect([b.closeSession, b.toggleSidebar]).toEqual([taken, ""]);
		expect(bindingsFrom({ nope: "Mod+W" })).toEqual(DEFAULT_BINDINGS);
	});
	test("outside the Mac app it has no default key", () => expect(DEFAULT_BINDINGS.closeWindow).toBe(""));
});
