import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { audioPlayer, disposeAudioPlayer, type AudioPlayerOptions } from "../src/lib/audio-view";

describe("audioPlayer", () => {
	let win: Window;
	const g = globalThis as Record<string, unknown>;
	const saved: Record<string, unknown> = {};
	beforeEach(() => {
		win = new Window();
		for (const k of ["window", "document", "matchMedia", "Event", "KeyboardEvent"]) saved[k] = g[k];
		g.Event = win.Event;
		g.KeyboardEvent = win.KeyboardEvent;
		g.window = win;
		g.document = win.document;
		g.matchMedia = (q: string) => ({ matches: false, media: q });
	});
	afterEach(() => {
		for (const k of Object.keys(saved)) g[k] = saved[k];
		win.close();
	});

	const tick = () => new Promise((r) => setTimeout(r, 0));
	const make = (opts?: AudioPlayerOptions) => {
		const w = audioPlayer("blob:x", opts) as unknown as HTMLElement;
		const audio = w.querySelector("audio") as HTMLAudioElement;
		// happy-dom has no media pipeline: a tiny fake of play / pause state
		let paused = true;
		const calls = { play: 0, pause: 0 };
		Object.defineProperty(audio, "paused", { get: () => paused, configurable: true });
		audio.play = () => {
			calls.play++;
			paused = false;
			audio.dispatchEvent(new win.Event("play") as unknown as Event);
			return Promise.resolve();
		};
		audio.pause = () => {
			calls.pause++;
			paused = true;
			audio.dispatchEvent(new win.Event("pause") as unknown as Event);
		};
		Object.defineProperty(audio, "duration", { get: () => 100, configurable: true });
		return { w, audio, calls };
	};
	const q = <T extends HTMLElement>(w: HTMLElement, sel: string) => w.querySelector<T>(sel);
	const d = (b: HTMLElement | null) => b?.querySelector("path")?.getAttribute("d");
	const key = (w: HTMLElement, init: Record<string, unknown>, target: HTMLElement = w) => {
		const e = new win.KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
		target.dispatchEvent(e as unknown as Event);
		return e;
	};

	test("default structure: hidden audio, controls in order, wrap focusable", () => {
		const { w, audio } = make({ copy: false });
		expect(w.className).toBe("wd-audio-wrap");
		expect(w.tabIndex).toBe(0);
		expect(audio.controls).toBe(false);
		expect(audio.preload).toBe("metadata");
		expect(audio.className).toBe("wd-audio");
		const order = [...w.children].map((c) => c.className.split(" ")[0] + (c.className.includes("-btn") ? " " + c.className.split(" ")[1] : ""));
		expect(order).toEqual(["wd-audio", "wd-audio-btn wd-audio-play", "wd-audio-time", "wd-audio-seek", "wd-audio-btn wd-audio-speed", "wd-audio-volbox", "wd-audio-btn wd-audio-download"]);
		const box = q(w, ".wd-audio-volbox")!;
		expect([...box.children].map((c) => c.className.split(" ")[1] ?? c.className)).toEqual(["wd-audio-mute", "wd-audio-volpop"]);
		const vol = q<HTMLInputElement>(box as HTMLElement, ".wd-audio-volpop .wd-audio-seek.wd-audio-vol")!;
		expect([vol.min, vol.max, vol.step, vol.type]).toEqual(["0", "1", "0.05", "range"]);
		expect(vol.getAttribute("aria-orientation")).toBe("vertical");
		expect(vol.getAttribute("aria-label")).toBeTruthy();
		expect(vol.dataset.tip).toBeTruthy();
		expect(vol.hasAttribute("title")).toBe(false);
		expect(vol.getAttribute("aria-valuetext")).toBe("100%");
		const seek = q<HTMLInputElement>(w, ".wd-audio-seek")!;
		expect([seek.min, seek.max, seek.step, seek.type]).toEqual(["0", "1000", "1", "range"]);
		expect(seek.getAttribute("aria-label")).toBeTruthy();
		expect(q(w, ".wd-audio-time")!.textContent).toBe("0:00 / 0:00");
		expect(q(w, ".wd-audio-copy")).toBeNull();
	});

	test("download: false and copy: false leave the buttons out; copy: true adds it before download", () => {
		const a = make({ download: false, copy: false }).w;
		expect(q(a, ".wd-audio-download")).toBeNull();
		expect(q(a, ".wd-audio-copy")).toBeNull();
		const b = make({ copy: true }).w;
		expect(q(b, ".wd-audio-copy")!.nextElementSibling).toBe(q(b, ".wd-audio-download") as unknown as Element);
	});

	test("play button toggles play / pause and swaps the glyph", () => {
		const { w, calls } = make({ copy: false });
		const p = q<HTMLButtonElement>(w, ".wd-audio-play")!;
		const before = d(p);
		p.click();
		expect(calls.play).toBe(1);
		expect(d(p)).not.toBe(before);
		p.click();
		expect(calls.pause).toBe(1);
		expect(d(p)).toBe(before);
	});

	test("speed cycles 1× → 1.25× → 1.5× → 2× → 0.75× → 1×", () => {
		const { w, audio } = make({ copy: false });
		const s = q<HTMLButtonElement>(w, ".wd-audio-speed")!;
		expect(s.textContent).toBe("1×");
		const seen: number[] = [];
		for (let i = 0; i < 5; i++) {
			s.click();
			seen.push(audio.playbackRate);
		}
		expect(seen).toEqual([1.25, 1.5, 2, 0.75, 1]);
	});

	test("mute toggles audio.muted and the glyph", () => {
		const { w, audio } = make({ copy: false });
		const m = q<HTMLButtonElement>(w, ".wd-audio-mute")!;
		const before = d(m);
		const vc = () => audio.dispatchEvent(new win.Event("volumechange") as unknown as Event); // happy-dom does not fire it
		m.click();
		vc();
		expect(audio.muted).toBe(true);
		expect(d(m)).not.toBe(before);
		m.click();
		vc();
		expect(audio.muted).toBe(false);
		expect(d(m)).toBe(before);
	});

	describe("volume", () => {
		const vc = (a: HTMLAudioElement) => a.dispatchEvent(new win.Event("volumechange") as unknown as Event);
		const setVol = (v: HTMLInputElement, value: string) => {
			v.value = value;
			v.dispatchEvent(new win.Event("input") as unknown as Event);
		};
		const ptr = (type: string, init: Record<string, unknown> = {}, target: EventTarget = window as unknown as EventTarget) => {
			const e = new win.Event(type, { bubbles: true, cancelable: true }) as unknown as Record<string, unknown>;
			Object.assign(e, { pointerId: 1, isPrimary: true, pointerType: "touch", clientX: 10, clientY: 10 }, init);
			target.dispatchEvent(e as unknown as Event);
			return e as unknown as Event;
		};
		const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
		const parts = (w: HTMLElement) => ({
			m: q<HTMLButtonElement>(w, ".wd-audio-mute")!,
			vol: q<HTMLInputElement>(w, ".wd-audio-vol")!,
			box: q(w, ".wd-audio-volbox")!,
		});

		test("slider input sets volume, --p, aria-valuetext, glyph; 0 mutes; >0 unmutes", () => {
			const { w, audio } = make({ copy: false });
			const { m, vol } = parts(w);
			const loud = d(m);
			setVol(vol, "0.5");
			expect(audio.volume).toBe(0.5);
			expect(audio.muted).toBe(false);
			expect(vol.style.getPropertyValue("--p")).toBe("50%");
			expect(vol.getAttribute("aria-valuetext")).toBe("50%");
			setVol(vol, "0");
			expect(audio.volume).toBe(0);
			expect(audio.muted).toBe(true);
			expect(vol.style.getPropertyValue("--p")).toBe("0%");
			expect(d(m)).not.toBe(loud);
			setVol(vol, "0.3");
			expect(audio.volume).toBe(0.3);
			expect(audio.muted).toBe(false);
			expect(d(m)).toBe(loud);
		});

		test("out-of-range and non-finite slider values are clamped or ignored", () => {
			const { w, audio } = make({ copy: false });
			const { vol } = parts(w);
			setVol(vol, "0.4");
			vol.value = "abc";
			vol.dispatchEvent(new win.Event("input") as unknown as Event);
			expect(audio.volume).toBeGreaterThanOrEqual(0);
			expect(audio.volume).toBeLessThanOrEqual(1);
			setVol(vol, "7");
			expect(audio.volume).toBeLessThanOrEqual(1);
		});

		test("muting keeps the volume, shows 0%, and unmuting restores it", () => {
			const { w, audio } = make({ copy: false });
			const { m, vol } = parts(w);
			setVol(vol, "0.6");
			m.click();
			vc(audio);
			expect(audio.muted).toBe(true);
			expect(audio.volume).toBe(0.6);
			expect(vol.style.getPropertyValue("--p")).toBe("0%");
			expect(vol.value).toBe("0");
			m.click();
			vc(audio);
			expect(audio.muted).toBe(false);
			expect(vol.style.getPropertyValue("--p")).toBe("60%");
		});

		test("unmuting from volume 0 restores the last audible volume, or 1", () => {
			const a = make({ copy: false });
			setVol(parts(a.w).vol, "0.4");
			setVol(parts(a.w).vol, "0");
			parts(a.w).m.click();
			expect(a.audio.volume).toBe(0.4);
			expect(a.audio.muted).toBe(false);
			const b = make({ copy: false });
			b.audio.volume = 0;
			key(b.w, { code: "KeyM", key: "m" });
			expect(b.audio.volume).toBe(1);
			expect(b.audio.muted).toBe(false);
		});

		test("M uses the same restore logic", () => {
			const { w, audio } = make({ copy: false });
			setVol(parts(w).vol, "0.7");
			setVol(parts(w).vol, "0");
			key(w, { code: "KeyM", key: "m" });
			expect(audio.volume).toBe(0.7);
			expect(audio.muted).toBe(false);
		});

		test("arrow keys on the volume slider are not hijacked by seek", () => {
			const { w, audio } = make({ copy: false });
			audio.currentTime = 50;
			const e = key(w, { code: "ArrowRight", key: "ArrowRight" }, parts(w).vol as unknown as HTMLElement);
			expect(e.defaultPrevented).toBe(false);
			expect(audio.currentTime).toBe(50);
		});

		test("touch long press buzzes, opens the popup, and the trailing click does not toggle mute", async () => {
			let buzzed = 0;
			const nav = globalThis as unknown as { navigator: { vibrate?: () => boolean } };
			const prev = nav.navigator.vibrate;
			nav.navigator.vibrate = () => (buzzed++, true);
			try {
				const { w, audio } = make({ copy: false });
				const { m, box } = parts(w);
				document.body.append(w);
				ptr("pointerdown", {}, m as unknown as EventTarget);
				expect(box.classList.contains("open")).toBe(false);
				await wait(420);
				expect(box.classList.contains("open")).toBe(true);
				expect(buzzed).toBe(1);
				ptr("pointerup");
				m.click();
				expect(audio.muted).toBe(false);
				expect(box.classList.contains("open")).toBe(true);
				disposeAudioPlayer(w);
			} finally {
				nav.navigator.vibrate = prev;
			}
		});

		test("touch short tap does not open the popup and toggles mute", async () => {
			const { w, audio } = make({ copy: false });
			const { m, box } = parts(w);
			ptr("pointerdown", {}, m as unknown as EventTarget);
			ptr("pointerup");
			m.click();
			await wait(420);
			expect(box.classList.contains("open")).toBe(false);
			expect(audio.muted).toBe(true);
		});

		test("touch movement beyond 10px cancels the long press", async () => {
			const { w } = make({ copy: false });
			const { m, box } = parts(w);
			ptr("pointerdown", {}, m as unknown as EventTarget);
			ptr("pointermove", { clientX: 30, clientY: 10 });
			await wait(420);
			expect(box.classList.contains("open")).toBe(false);
			ptr("pointerup");
			disposeAudioPlayer(w);
		});

		test("a mouse press never starts the long press", async () => {
			const { w } = make({ copy: false });
			const { m, box } = parts(w);
			ptr("pointerdown", { pointerType: "mouse" }, m as unknown as EventTarget);
			await wait(420);
			expect(box.classList.contains("open")).toBe(false);
		});

		test("outside pointerdown and Escape close the open popup; inside keeps it", async () => {
			const { w } = make({ copy: false });
			const { m, vol, box } = parts(w);
			document.body.append(w);
			const openIt = async () => {
				ptr("pointerdown", {}, m as unknown as EventTarget);
				await wait(420);
				ptr("pointerup");
			};
			await openIt();
			ptr("pointerdown", {}, vol as unknown as EventTarget);
			expect(box.classList.contains("open")).toBe(true);
			ptr("pointerup");
			ptr("pointerdown", {}, document.body as unknown as EventTarget);
			expect(box.classList.contains("open")).toBe(false);
			await wait(150); // let the swallowed-click window pass
			await openIt();
			const e = new win.KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true });
			window.dispatchEvent(e as unknown as Event);
			expect(box.classList.contains("open")).toBe(false);
			expect(document.activeElement).toBe(m as unknown as Element);
			disposeAudioPlayer(w);
		});

		test("slider drag keeps .dragging until window pointerup / pointercancel", () => {
			const { w } = make({ copy: false });
			const { vol, box } = parts(w);
			for (const end of ["pointerup", "pointercancel"]) {
				ptr("pointerdown", { pointerType: "mouse" }, vol as unknown as EventTarget);
				expect(box.classList.contains("dragging")).toBe(true);
				ptr(end, { pointerType: "mouse" });
				expect(box.classList.contains("dragging")).toBe(false);
			}
		});

		test("dispose mid-hold fires no late open; dispose while open drops the global listeners", async () => {
			const a = make({ copy: false });
			ptr("pointerdown", {}, parts(a.w).m as unknown as EventTarget);
			disposeAudioPlayer(a.w);
			await wait(420);
			expect(parts(a.w).box.classList.contains("open")).toBe(false);
			const b = make({ copy: false });
			const { m, box } = parts(b.w);
			ptr("pointerdown", {}, m as unknown as EventTarget);
			await wait(420);
			expect(box.classList.contains("open")).toBe(true);
			disposeAudioPlayer(b.w);
			expect(box.classList.contains("open")).toBe(false);
			box.classList.add("open");
			ptr("pointerdown", {}, document.body as unknown as EventTarget);
			window.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape" }) as unknown as Event);
			expect(box.classList.contains("open")).toBe(true); // listeners are gone
		});
	});

	test("seek input moves currentTime and --p", () => {
		const { w, audio } = make({ copy: false });
		const seek = q<HTMLInputElement>(w, ".wd-audio-seek")!;
		seek.value = "500";
		seek.dispatchEvent(new win.Event("input") as unknown as Event);
		expect(audio.currentTime).toBe(50);
		expect(seek.style.getPropertyValue("--p")).toBe("50%");
	});

	test("an audio error calls onError", () => {
		let n = 0;
		const { w, audio } = make({ copy: false, onError: () => n++ });
		audio.dispatchEvent(new win.Event("error") as unknown as Event);
		expect(n).toBe(1);
		disposeAudioPlayer(w);
		audio.dispatchEvent(new win.Event("error") as unknown as Event);
		expect(n).toBe(1);
	});

	describe("download", () => {
		test("locks while in flight, then check + done for a moment", async () => {
			let calls = 0;
			let release!: () => void;
			const { w } = make({ copy: false, onDownload: () => (calls++, new Promise<void>((r) => (release = r))) });
			const b = q<HTMLButtonElement>(w, ".wd-audio-download")!;
			const before = d(b);
			b.click();
			b.click();
			expect(calls).toBe(1);
			expect(b.disabled).toBe(true);
			release();
			await tick();
			expect(b.disabled).toBe(false);
			expect(d(b)).not.toBe(before);
			expect(b.classList.contains("done")).toBe(true);
		});
		test("a cancelled dialog (false) stays silent", async () => {
			const fb: string[] = [];
			const { w } = make({ copy: false, onFeedback: (t) => fb.push(t), onDownload: async () => false });
			const b = q<HTMLButtonElement>(w, ".wd-audio-download")!;
			const before = d(b);
			b.click();
			await tick();
			expect(d(b)).toBe(before);
			expect(b.classList.contains("done")).toBe(false);
			expect(fb).toEqual([]);
		});
		test("an error is fed back as a failure and unlocks", async () => {
			const fb: [string, boolean][] = [];
			const { w } = make({ copy: false, onFeedback: (t, ok) => fb.push([t, ok]), onDownload: () => Promise.reject(new Error("x")) });
			const b = q<HTMLButtonElement>(w, ".wd-audio-download")!;
			b.click();
			await tick();
			expect(fb.length).toBe(1);
			expect(fb[0][1]).toBe(false);
			expect(b.disabled).toBe(false);
		});
	});

	describe("copy", () => {
		test("locks while in flight, shows a check and feeds back ok", async () => {
			let calls = 0;
			let release!: (r: "ok") => void;
			const fb: [string, boolean][] = [];
			const { w } = make({
				copy: true,
				download: false,
				onFeedback: (t, ok) => fb.push([t, ok]),
				onCopy: () => (calls++, new Promise<"ok">((r) => (release = r))),
			});
			const b = q<HTMLButtonElement>(w, ".wd-audio-copy")!;
			const before = d(b);
			b.click();
			b.click();
			expect(calls).toBe(1);
			expect(b.disabled).toBe(true);
			release("ok");
			await tick();
			expect(b.disabled).toBe(false);
			expect(d(b)).not.toBe(before);
			expect(fb.map((f) => f[1])).toEqual([true]);
		});
		test("a failed copy feeds back an error and keeps the icon", async () => {
			const fb: [string, boolean][] = [];
			const { w } = make({ copy: true, download: false, onFeedback: (t, ok) => fb.push([t, ok]), onCopy: async () => "error" });
			const b = q<HTMLButtonElement>(w, ".wd-audio-copy")!;
			const before = d(b);
			b.click();
			await tick();
			expect(fb.map((f) => f[1])).toEqual([false]);
			expect(d(b)).toBe(before);
			expect(b.disabled).toBe(false);
		});
		test("a rejected copy feeds back an error", async () => {
			const fb: boolean[] = [];
			const { w } = make({ copy: true, download: false, onFeedback: (_t, ok) => fb.push(ok), onCopy: () => Promise.reject(new Error("x")) });
			q<HTMLButtonElement>(w, ".wd-audio-copy")!.click();
			await tick();
			expect(fb).toEqual([false]);
		});
	});

	describe("keyboard", () => {
		test("Space toggles, prevents default, ignores repeat", () => {
			const { w, calls } = make({ copy: false });
			const e = key(w, { code: "Space", key: " " });
			expect(e.defaultPrevented).toBe(true);
			expect(calls.play).toBe(1);
			key(w, { code: "Space", key: " ", repeat: true });
			expect(calls.play + calls.pause).toBe(1);
			key(w, { code: "Space", key: " " });
			expect(calls.pause).toBe(1);
		});
		test("Space on a text input is ignored", () => {
			const { w, calls } = make({ copy: false });
			const input = document.createElement("input");
			input.type = "text";
			w.append(input);
			key(w, { code: "Space", key: " " }, input as unknown as HTMLElement);
			expect(calls.play).toBe(0);
		});
		test("Arrow keys seek ±5s, clamped, and skip <input>", () => {
			const { w, audio } = make({ copy: false });
			audio.currentTime = 3;
			key(w, { code: "ArrowLeft", key: "ArrowLeft" });
			expect(audio.currentTime).toBe(0);
			key(w, { code: "ArrowRight", key: "ArrowRight" });
			expect(audio.currentTime).toBe(5);
			audio.currentTime = 98;
			key(w, { code: "ArrowRight", key: "ArrowRight" });
			expect(audio.currentTime).toBe(100);
			const seek = q<HTMLInputElement>(w, ".wd-audio-seek")!;
			audio.currentTime = 50;
			const e = key(w, { code: "ArrowRight", key: "ArrowRight" }, seek as unknown as HTMLElement);
			expect(e.defaultPrevented).toBe(false);
			expect(audio.currentTime).toBe(50);
		});
		test("KeyM toggles mute", () => {
			const { w, audio } = make({ copy: false });
			key(w, { code: "KeyM", key: "m" });
			expect(audio.muted).toBe(true);
			key(w, { code: "KeyM", key: "m" });
			expect(audio.muted).toBe(false);
		});
		test("Space on a focused button does not double-toggle", () => {
			const { w, calls } = make({ copy: false });
			const playBtn = q<HTMLButtonElement>(w, ".wd-audio-play")!;
			const e = key(w, { code: "Space", key: " " }, playBtn);
			expect(e.defaultPrevented).toBe(false);
			expect(calls.play).toBe(0);
		});
		test("non-finite duration or currentTime paints 0:00 and still clamps seek", () => {
			const { w, audio } = make({ copy: false });
			let ct = Number.NaN;
			Object.defineProperty(audio, "duration", { get: () => Number.NaN, configurable: true });
			Object.defineProperty(audio, "currentTime", { get: () => ct, set: (n: number) => (ct = n), configurable: true });
			audio.dispatchEvent(new win.Event("timeupdate") as unknown as Event);
			expect(q<HTMLInputElement>(w, ".wd-audio-seek")!.value).toBe("0");
			expect(q(w, ".wd-audio-time")!.textContent).toBe("0:00 / 0:00");
			Object.defineProperty(audio, "duration", { get: () => Number.POSITIVE_INFINITY, configurable: true });
			key(w, { code: "ArrowRight", key: "ArrowRight" });
			expect(audio.currentTime).toBe(5);
		});
		test("playing state switches play button to closed filled pause bars", () => {
			const { w } = make({ copy: false });
			const playBtn = q<HTMLButtonElement>(w, ".wd-audio-play")!;
			playBtn.click();
			expect(w.classList.contains("playing")).toBe(true);
			expect(d(playBtn)).toContain("z");
		});
	});

	test("disposeAudioPlayer pauses and ignores completions that land afterwards", async () => {
		const fb: unknown[] = [];
		let release!: () => void;
		const { w, calls } = make({
			copy: false,
			onFeedback: (...a) => fb.push(a),
			onDownload: () => new Promise<void>((r) => (release = r)),
		});
		q<HTMLButtonElement>(w, ".wd-audio-play")!.click();
		const b = q<HTMLButtonElement>(w, ".wd-audio-download")!;
		const before = d(b);
		b.click();
		disposeAudioPlayer(w);
		expect(calls.pause).toBe(1);
		release();
		await tick();
		expect(d(b)).toBe(before);
		expect(b.classList.contains("done")).toBe(false);
		key(w, { code: "Space", key: " " });
		expect(calls.play).toBe(1);
		expect(fb).toEqual([]);
	});
});
