import { expect, test } from "bun:test";
import { restoredMicFocus, watchMicrophone } from "../src/lib/microphone";

function status(state: PermissionState) {
	return Object.assign(new EventTarget(), { state, name: "microphone", onchange: null });
}

test("the input pane observes microphone access without opening a stream, ignoring stale queries", async () => {
	const host = new EventTarget();
	const first = Promise.withResolvers<PermissionStatus>();
	const next = status("prompt");
	let reads = 0;
	const values: (PermissionState | null)[] = [];
	const stop = watchMicrophone(state => values.push(state), () => ++reads === 1 ? first.promise : Promise.resolve(next), host);
	host.dispatchEvent(new Event("focus"));
	await Promise.resolve();
	first.resolve(status("granted"));
	await Promise.resolve();
	expect(values).toEqual(["prompt"]);
	next.state = "denied";
	next.dispatchEvent(new Event("change"));
	stop();
	next.dispatchEvent(new Event("change"));
	host.dispatchEvent(new Event("focus"));
	expect(reads).toBe(2);
	expect(values).toEqual(["prompt", "denied"]);
});

test("unsupported permission APIs do not suggest that access was denied", async () => {
	const values: (PermissionState | null)[] = [];
	const stop = watchMicrophone(state => values.push(state), () => Promise.reject(new TypeError()), new EventTarget());
	await Promise.resolve();
	stop();
	expect(values).toEqual([null]);
});

test("delayed WebView focus gets only a short grace period after a native prompt", async () => {
	const host = new EventTarget();
	let focused = false;
	const page = { hasFocus: () => focused } as Document;
	const returning = restoredMicFocus(page, host);
	focused = true;
	host.dispatchEvent(new Event("focus"));
	expect(await returning).toBe(true);
	focused = false;
	expect(await restoredMicFocus(page, host)).toBe(false);
});
