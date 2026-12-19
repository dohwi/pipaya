import { expect, test } from "bun:test";
import { AudioCapture, type CaptureFailure, recordingExtension, recordingFormat } from "../src/lib/composer/audio-capture";
import { MAX_AUDIO_INPUT_BYTES } from "../src/lib/composer/media-attachments";

function fakeCapture() {
	let resolve!: (stream: MediaStream) => void;
	let reject!: (error: Error) => void;
	const pending = new Promise<MediaStream>((res, rej) => { resolve = res; reject = rej; });
	let trackStops = 0;
	let recorderStops = 0;
	let current = true;
	let started = 0;
	const files: File[] = [];
	const failures: [CaptureFailure, unknown][] = [];
	const stream = { getTracks: () => [{ stop: () => { trackStops++; } }] } as unknown as MediaStream;
	const recorder = {
		state: "inactive",
		mimeType: "audio/webm;codecs=opus",
		ondataavailable: null as ((event: { data: Blob }) => void) | null,
		onstop: null as (() => void) | null,
		start() { this.state = "recording"; },
		stop() { this.state = "inactive"; recorderStops++; },
	};
	const capture = new AudioCapture({
		mimeType: recorder.mimeType,
		open: () => pending,
		create: () => recorder as unknown as MediaRecorder,
		current: () => current,
		onstart: () => { started++; },
		onfile: (file) => files.push(file),
		onfailure: (reason, error) => failures.push([reason, error]),
	});
	return {
		capture, recorder, files, failures,
		open: () => resolve(stream), reject, invalidate: () => { current = false; },
		counts: () => [started, recorderStops, trackStops],
	};
}

test("picks supported browser formats with upload-compatible extensions", () => {
	expect(recordingFormat((mime) => mime === "audio/mp4")).toBe("audio/mp4");
	expect(recordingFormat(() => false)).toBeUndefined();
	expect(recordingExtension("audio/webm;codecs=opus")).toBe("webm");
	expect(recordingExtension("audio/mp4")).toBe("m4a");
	expect(recordingExtension("audio/ogg;codecs=opus")).toBe("ogg");
	expect(recordingExtension("video/mp4")).toBeUndefined();
});

test("finish releases tracks and returns the original chunks, including the final data event", async () => {
	const f = fakeCapture();
	const starting = f.capture.start();
	f.open();
	await starting;
	f.recorder.ondataavailable?.({ data: new Blob(["one"]) });
	f.capture.finish();
	expect(f.counts()).toEqual([1, 1, 1]);
	f.recorder.ondataavailable?.({ data: new Blob(["two"]) });
	f.recorder.onstop?.();
	expect(f.files[0]?.name).toMatch(/\.webm$/);
	expect(f.files[0]?.type).toBe("audio/webm;codecs=opus");
	expect(await f.files[0]?.text()).toBe("onetwo");
	expect(f.counts()).toEqual([1, 1, 1]);
});

test("cancel or stale context during permission request releases even a late stream", async () => {
	for (const method of ["cancel", "invalidate"] as const) {
		const f = fakeCapture();
		const starting = f.capture.start();
		if (method === "cancel") f.capture.cancel();
		else f.invalidate();
		f.open();
		await starting;
		expect(f.counts()).toEqual([0, 0, 1]);
		expect(f.files).toEqual([]);
		expect(f.failures).toEqual([]);
	}
});

test("a cancelled recorder cannot return buffered audio; over-limit bytes are discarded", async () => {
	for (const tooBig of [false, true]) {
		const f = fakeCapture();
		const starting = f.capture.start();
		f.open();
		await starting;
		if (tooBig) f.recorder.ondataavailable?.({ data: { size: MAX_AUDIO_INPUT_BYTES + 1 } as Blob });
		else f.capture.cancel();
		f.recorder.onstop?.();
		expect(f.counts()).toEqual([1, 1, 1]);
		expect(f.files).toEqual([]);
		expect(f.failures).toEqual(tooBig ? [["tooBig", undefined]] : []);
	}
});

test("permission denial is exposed only while the context is still current", async () => {
	const f = fakeCapture();
	const starting = f.capture.start();
	const denied = new DOMException("denied", "NotAllowedError");
	f.reject(denied);
	await starting;
	expect(f.failures).toEqual([["device", denied]]);
	expect(f.counts()).toEqual([0, 0, 0]);
});
