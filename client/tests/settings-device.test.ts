import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { setLang } from "../src/lib/i18n";
import {
	isTouchOnlyDevice,
	readSettingsDeviceCaps,
	settingVisibleOnDevice,
	showDesktopSendKeys,
	showMentionHover,
	showTouchHoldToQueue,
	showVoiceDuckLevel,
	showVoiceDucking,
	subscribeSettingsDeviceCaps,
	type SettingsDeviceCaps,
} from "../src/lib/settings-device";
import { queryWords, searchSettings } from "../src/lib/settings-search";

beforeEach(() => setLang("ko"));
afterAll(() => setLang("en"));

const DESKTOP_WIN: SettingsDeviceCaps = { coarse: false, hover: true, voiceDuck: "windows" };
const DESKTOP_MAC: SettingsDeviceCaps = { coarse: false, hover: true, voiceDuck: "desktop-page" };
const ANDROID_PHONE: SettingsDeviceCaps = { coarse: true, hover: false, voiceDuck: "android" };
const IOS_PHONE: SettingsDeviceCaps = { coarse: true, hover: false, voiceDuck: "unsupported" };
const HYBRID_TABLET: SettingsDeviceCaps = { coarse: true, hover: true, voiceDuck: "android" };

describe("device settings visibility predicates", () => {
	test("classifies touch-only vs desktop/hybrid devices", () => {
		expect(isTouchOnlyDevice(DESKTOP_WIN)).toBe(false);
		expect(isTouchOnlyDevice(ANDROID_PHONE)).toBe(true);
		expect(isTouchOnlyDevice(IOS_PHONE)).toBe(true);
		expect(isTouchOnlyDevice(HYBRID_TABLET)).toBe(false);
	});

	test("gates input, hover, and voice ducking controls by runtime capability", () => {
		expect(showDesktopSendKeys(DESKTOP_WIN)).toBe(true);
		expect(showTouchHoldToQueue(DESKTOP_WIN)).toBe(false);
		expect(showMentionHover(DESKTOP_WIN)).toBe(true);
		expect(showVoiceDucking(DESKTOP_WIN)).toBe(true);
		expect(showVoiceDuckLevel(DESKTOP_WIN)).toBe(true);

		expect(showVoiceDucking(DESKTOP_MAC)).toBe(true);
		expect(showVoiceDuckLevel(DESKTOP_MAC)).toBe(true);

		expect(showDesktopSendKeys(ANDROID_PHONE)).toBe(false);
		expect(showTouchHoldToQueue(ANDROID_PHONE)).toBe(true);
		expect(showMentionHover(ANDROID_PHONE)).toBe(false);
		expect(showVoiceDucking(ANDROID_PHONE)).toBe(true);
		expect(showVoiceDuckLevel(ANDROID_PHONE)).toBe(false);

		expect(showVoiceDucking(IOS_PHONE)).toBe(false);
		expect(showVoiceDuckLevel(IOS_PHONE)).toBe(false);

		expect(settingVisibleOnDevice("hover", HYBRID_TABLET)).toBe(true);
		expect(settingVisibleOnDevice("touchHold", HYBRID_TABLET)).toBe(true);
		expect(settingVisibleOnDevice("desktopSend", HYBRID_TABLET)).toBe(false);
	});
});

describe("readSettingsDeviceCaps & subscribeSettingsDeviceCaps", () => {
	test("falls back safely when matchMedia is unavailable", () => {
		const prev = (globalThis as { matchMedia?: unknown }).matchMedia;
		try {
			delete (globalThis as { matchMedia?: unknown }).matchMedia;
			const caps = readSettingsDeviceCaps();
			expect(caps.coarse).toBe(false);
			expect(caps.hover).toBe(true);
			const unsub = subscribeSettingsDeviceCaps(() => {});
			unsub();
		} finally {
			if (prev !== undefined) (globalThis as { matchMedia?: unknown }).matchMedia = prev;
		}
	});

	test("re-emits when pointer or hover media queries change and cleans up on unsubscribe", () => {
		const prev = (globalThis as { matchMedia?: unknown }).matchMedia;
		const listeners = new Map<string, Set<() => void>>();
		const state: Record<string, boolean> = { "(pointer: coarse)": false, "(hover: hover)": true };
		(globalThis as { matchMedia?: unknown }).matchMedia = (q: string) => ({
			get matches() {
				return state[q] ?? false;
			},
			addEventListener: (_: string, fn: () => void) => {
				const set = listeners.get(q) ?? new Set();
				set.add(fn);
				listeners.set(q, set);
			},
			removeEventListener: (_: string, fn: () => void) => {
				listeners.get(q)?.delete(fn);
			},
		});
		try {
			const seen: SettingsDeviceCaps[] = [];
			const unsub = subscribeSettingsDeviceCaps((c) => seen.push(c));
			state["(pointer: coarse)"] = true;
			state["(hover: hover)"] = false;
			for (const fn of listeners.get("(pointer: coarse)") ?? []) fn();
			expect(seen).toHaveLength(1);
			expect(seen[0]).toMatchObject({ coarse: true, hover: false });

			unsub();
			expect(listeners.get("(pointer: coarse)")?.size).toBe(0);
			expect(listeners.get("(hover: hover)")?.size).toBe(0);
		} finally {
			if (prev === undefined) delete (globalThis as { matchMedia?: unknown }).matchMedia;
			else (globalThis as { matchMedia?: unknown }).matchMedia = prev;
		}
	});
});

describe("settings search filtering by device capabilities", () => {
	const find = (q: string, device: SettingsDeviceCaps, hasServer = true) =>
		searchSettings(queryWords(q), { hasServer, serverOnline: hasServer, device, shortcuts: [] });

	test("desktop shows send keys, hover card, and voice ducking; hides mobile hold-to-queue", () => {
		expect(find("보내기 키", DESKTOP_WIN).some((h) => h.title === "보내기 키" && h.target.tab === "general")).toBe(true);
		expect(find("실행 중 보내기", DESKTOP_WIN).some((h) => h.title === "실행 중 보내기" && h.target.tab === "general")).toBe(true);
		expect(find("멘션 미리 보기", DESKTOP_WIN).some((h) => h.title === "멘션 미리 보기 카드" && h.target.tab === "general")).toBe(true);
		expect(find("미디어 소리", DESKTOP_WIN, false).some((h) => h.title === "녹음 중 미디어 소리 줄이기" && h.target.tab === "general")).toBe(true);
		expect(find("길게 눌러", DESKTOP_WIN).some((h) => h.title === "길게 눌러 바로 대기열에 넣기")).toBe(false);
	});

	test("Android phone shows hold-to-queue and voice ducking; hides desktop send keys and hover card", () => {
		expect(find("길게 눌러", ANDROID_PHONE).some((h) => h.title === "길게 눌러 바로 대기열에 넣기" && h.target.tab === "general")).toBe(true);
		expect(find("미디어 소리", ANDROID_PHONE, false).some((h) => h.title === "녹음 중 미디어 소리 줄이기" && h.target.tab === "general")).toBe(true);
		expect(find("보내기 키", ANDROID_PHONE).some((h) => h.title === "보내기 키")).toBe(false);
		expect(find("실행 중 보내기", ANDROID_PHONE).some((h) => h.title === "실행 중 보내기")).toBe(false);
		expect(find("멘션 미리 보기", ANDROID_PHONE).some((h) => h.title === "멘션 미리 보기 카드")).toBe(false);
	});

	test("iOS phone hides unsupported voice media ducking as well as desktop-only settings", () => {
		expect(find("길게 눌러", IOS_PHONE).some((h) => h.title === "길게 눌러 바로 대기열에 넣기")).toBe(true);
		expect(find("미디어 소리", IOS_PHONE).some((h) => h.title === "녹음 중 미디어 소리 줄이기")).toBe(false);
		expect(find("보내기 키", IOS_PHONE).some((h) => h.title === "보내기 키")).toBe(false);
		expect(find("멘션 미리 보기", IOS_PHONE).some((h) => h.title === "멘션 미리 보기 카드")).toBe(false);
	});
});
