import { afterEach, describe, expect, test } from "bun:test";
import { Api } from "../src/lib/api";

const realFetch = globalThis.fetch;
const realEventSource = globalThis.EventSource;
afterEach(() => {
	globalThis.fetch = realFetch;
	globalThis.EventSource = realEventSource;
});

/** Answers `POST /stream-tickets` with what `reply` returns and records every request. */
function serve(reply: () => Response | Promise<Response>) {
	const seen: { url: string; auth: string | null }[] = [];
	globalThis.fetch = (async (url: string, init?: RequestInit) => {
		seen.push({ url: String(url), auth: new Headers(init?.headers).get("authorization") });
		return reply();
	}) as unknown as typeof fetch;
	return seen;
}
/** Records the URL each EventSource is opened with. */
function sources() {
	const opened: { url: string; closed: boolean; onerror?: () => void }[] = [];
	globalThis.EventSource = class {
		closed = false;
		onerror?: () => void;
		constructor(public url: string) { opened.push(this); }
		addEventListener() {}
		close() { this.closed = true; }
	} as unknown as typeof EventSource;
	return opened;
}
const tick = () => Bun.sleep(0);

describe("the credential a header-less connection carries", () => {
	test("is a one-time ticket, asked for with the token in a header", async () => {
		const seen = serve(() => Response.json({ ticket: "a b+c", expiresAt: 1 }));
		const api = new Api({ baseUrl: "http://srv", token: "secret" });
		expect(await api.streamCredential()).toBe("ticket=a%20b%2Bc");
		expect(seen).toEqual([{ url: "http://srv/stream-tickets", auth: "Bearer secret" }]);
	});
	test("a new ticket is asked for every time: one opens one connection", async () => {
		let n = 0;
		const seen = serve(() => Response.json({ ticket: `t${++n}`, expiresAt: 1 }));
		const api = new Api({ baseUrl: "http://srv", token: "secret" });
		expect(await api.streamCredential()).toBe("ticket=t1");
		expect(await api.streamCredential()).toBe("ticket=t2");
		expect(seen.length).toBe(2);
	});
	test("a server from before tickets gets the token, and is not asked again", async () => {
		const seen = serve(() => Response.json({ error: { code: "not_found", message: "route not found" } }, { status: 404 }));
		const api = new Api({ baseUrl: "http://srv", token: "se cret" });
		expect(await api.streamCredential()).toBe("token=se%20cret");
		expect(await api.streamCredential()).toBe("token=se%20cret");
		expect(seen.length).toBe(1);
	});
	test("any other failure is not papered over with the token", async () => {
		serve(() => Response.json({ error: { code: "unauthorized", message: "missing or invalid token" } }, { status: 401 }));
		const api = new Api({ baseUrl: "http://srv", token: "secret" });
		await expect(api.streamCredential()).rejects.toMatchObject({ status: 401 });
		globalThis.fetch = (async () => { throw new TypeError("offline"); }) as unknown as typeof fetch;
		await expect(api.streamCredential()).rejects.toMatchObject({ code: "network" });
	});
});

describe("the event stream", () => {
	test("opens with the ticket and never puts the token in its URL", async () => {
		serve(() => Response.json({ ticket: "tk", expiresAt: 1 }));
		const opened = sources();
		const stop = new Api({ baseUrl: "http://srv", token: "secret" }).subscribe({ onEvent() {} }, 7);
		expect(opened.length).toBe(0); // not before the ticket is here
		await tick();
		expect(opened.length).toBe(1);
		expect(opened[0]!.url).toContain("/events?after=7&");
		expect(opened[0]!.url).toContain("ticket=tk");
		expect(opened[0]!.url).not.toContain("secret");
		stop();
		expect(opened[0]!.closed).toBe(true);
	});
	test("distinguishes replay and suspended socket backlog from live events despite clock skew", async () => {
		serve(() => Response.json({ ticket: "tk", expiresAt: 1 }));
		const events = new EventTarget();
		globalThis.EventSource = class {
			addEventListener = events.addEventListener.bind(events);
			close() {}
		} as unknown as typeof EventSource;
		const emit = (type: string, data: string) => events.dispatchEvent(new MessageEvent(type, { data }));
		const flags: boolean[] = [];
		const stop = new Api({ baseUrl: "http://srv", token: "tok" }).subscribe({ onEvent: (_, delayed) => flags.push(delayed) }, 3);
		const now = Date.now;
		try {
			await tick();
			const ts = now() - 90_000;
			const finish = (at: number) => emit("run_finished", JSON.stringify({ type: "run_finished", ts: at }));
			emit("ping", String(ts));
			finish(ts - 50);
			finish(ts + 10);
			Date.now = () => ts + 150_000;
			emit("ping", String(ts + 15_000));
			finish(ts + 20_000);
			finish(ts + 60_000);
			expect(flags).toEqual([true, false, true, false]);
		} finally { Date.now = now; stop(); }
	});
	test("wake verification requires the new nonce on this stream, not HTTP success, stale pings or a late echo", async () => {
		const probes: { stream: string; nonce: string }[] = [];
		let sent = true;
		globalThis.fetch = (async (url: string, init: RequestInit) => {
			if (url.endsWith("/stream-tickets")) return Response.json({ ticket: "tk", expiresAt: 1 });
			expect(url).toBe("http://srv/events/probe");
			expect(init.method).toBe("POST");
			probes.push(JSON.parse(String(init.body)));
			return Response.json({ sent });
		}) as unknown as typeof fetch;
		const events = new EventTarget();
		globalThis.EventSource = class {
			addEventListener = events.addEventListener.bind(events);
			close() {}
		} as unknown as typeof EventSource;
		const emit = (type: string, data: string) => events.dispatchEvent(new MessageEvent(type, { data }));
		const stop = new Api({ baseUrl: "http://srv", token: "tok" }).subscribe({ onEvent() {} }, 0);
		await tick();
		expect(stop.verify).toBeUndefined(); // do not call an unavailable route on older servers
		emit("stream_id", "this-stream");
		const controller = new AbortController();
		const first = stop.verify!(controller.signal);
		expect(probes[0]?.stream).toBe("this-stream");
		emit("ping", "1");
		emit("pong", "wrong");
		await tick();
		controller.abort();
		expect(await first).toBe(false);
		const second = stop.verify!(AbortSignal.timeout(500));
		emit("pong", probes[0]!.nonce);
		expect(probes[1]!.nonce).not.toBe(probes[0]!.nonce);
		emit("pong", probes[1]!.nonce);
		expect(await second).toBe(true);
		sent = false;
		expect(await stop.verify!(AbortSignal.timeout(500))).toBe(false);
		const disposed = stop.verify!(new AbortController().signal);
		stop();
		expect(await disposed).toBe(false);
	});
	test("reports an error when no ticket can be had, so the caller retries", async () => {
		serve(() => Response.json({ error: { code: "unauthorized", message: "no" } }, { status: 401 }));
		const opened = sources();
		let errors = 0;
		new Api({ baseUrl: "http://srv", token: "secret" }).subscribe({ onEvent() {}, onError: () => errors++ }, 0);
		await tick();
		expect(opened.length).toBe(0);
		expect(errors).toBe(1);
	});
	test("unsubscribing before the ticket arrives opens nothing", async () => {
		serve(() => Response.json({ ticket: "tk", expiresAt: 1 }));
		const opened = sources();
		let errors = 0;
		new Api({ baseUrl: "http://srv", token: "secret" }).subscribe({ onEvent() {}, onError: () => errors++ }, 0)();
		await tick();
		expect(opened.length).toBe(0);
		expect(errors).toBe(0);
	});
	test("a dropped stream is reported once", async () => {
		serve(() => Response.json({ ticket: "tk", expiresAt: 1 }));
		const opened = sources();
		let errors = 0;
		new Api({ baseUrl: "http://srv", token: "secret" }).subscribe({ onEvent() {}, onError: () => errors++ }, 0);
		await tick();
		opened[0]!.onerror?.();
		opened[0]!.onerror?.();
		expect(errors).toBe(1);
		expect(opened[0]!.closed).toBe(true);
	});
	test("an EventSource that never opens times out and reports an error once", async () => {
		serve(() => Response.json({ ticket: "tk", expiresAt: 1 }));
		const opened = sources();
		let errors = 0;
		new Api({ baseUrl: "http://srv", token: "secret" }, undefined, { streamOpenTimeoutMs: 40 }).subscribe({ onEvent() {}, onError: () => errors++ }, 0);
		await tick();
		expect(opened.length).toBe(1);
		expect(errors).toBe(0);
		await Bun.sleep(70);
		expect(errors).toBe(1);
		expect(opened[0]!.closed).toBe(true);
	});
	test("opening in time disarms the EventSource open timeout", async () => {
		serve(() => Response.json({ ticket: "tk", expiresAt: 1 }));
		const opened: { url: string; closed: boolean; onopen?: () => void; onerror?: () => void }[] = [];
		globalThis.EventSource = class {
			closed = false;
			onopen?: () => void;
			onerror?: () => void;
			constructor(public url: string) { opened.push(this); }
			addEventListener() {}
			close() { this.closed = true; }
		} as unknown as typeof EventSource;
		let opens = 0;
		let errors = 0;
		const stop = new Api({ baseUrl: "http://srv", token: "secret" }, undefined, { streamOpenTimeoutMs: 40 }).subscribe(
			{ onEvent() {}, onOpen: () => opens++, onError: () => errors++ },
			0,
		);
		await tick();
		opened[0]!.onopen?.();
		await Bun.sleep(70);
		expect(opens).toBe(1);
		expect(errors).toBe(0);
		expect(opened[0]!.closed).toBe(false);
		stop();
	});
	test("idle watchdog arms on the first ping event, resets on activity, and fails silent half-open streams", async () => {
		serve(() => Response.json({ ticket: "tk", expiresAt: 1 }));
		const listeners = new Map<string, ((e: MessageEvent) => void)[]>();
		const opened: { closed: boolean; onopen?: () => void }[] = [];
		globalThis.EventSource = class {
			closed = false;
			onopen?: () => void;
			onerror?: () => void;
			constructor() { opened.push(this); }
			addEventListener(type: string, fn: (e: MessageEvent) => void) {
				const list = listeners.get(type) ?? [];
				list.push(fn);
				listeners.set(type, list);
			}
			close() { this.closed = true; }
		} as unknown as typeof EventSource;
		const emit = (type: string, data = "{}") => {
			for (const fn of listeners.get(type) ?? []) fn({ data } as MessageEvent);
		};
		let errors = 0;
		new Api({ baseUrl: "http://srv", token: "secret" }, undefined, { streamOpenTimeoutMs: 0, streamIdleTimeoutMs: 50 }).subscribe(
			{ onEvent() {}, onError: () => errors++ },
			0,
		);
		await tick();
		opened[0]!.onopen?.();
		// Arm watchdog with initial ping, then keep it alive with another ping + regular event.
		emit("ping", "1");
		await Bun.sleep(25);
		emit("ping", "2");
		await Bun.sleep(25);
		emit("run_started", JSON.stringify({ id: 1, sessionId: "s1", type: "run_started", data: {}, ts: 1 }));
		expect(errors).toBe(0);
		expect(opened[0]!.closed).toBe(false);
		// Going completely silent past streamIdleTimeoutMs closes the zombie socket and notifies onError once.
		await Bun.sleep(80);
		expect(errors).toBe(1);
		expect(opened[0]!.closed).toBe(true);
	});
	test("idle watchdog stays disarmed for older servers that never emit ping events", async () => {
		serve(() => Response.json({ ticket: "tk", expiresAt: 1 }));
		const opened: { closed: boolean; onopen?: () => void }[] = [];
		globalThis.EventSource = class {
			closed = false;
			onopen?: () => void;
			onerror?: () => void;
			constructor() { opened.push(this); }
			addEventListener() {}
			close() { this.closed = true; }
		} as unknown as typeof EventSource;
		let errors = 0;
		const stop = new Api({ baseUrl: "http://srv", token: "secret" }, undefined, { streamOpenTimeoutMs: 0, streamIdleTimeoutMs: 30 }).subscribe(
			{ onEvent() {}, onError: () => errors++ },
			0,
		);
		await tick();
		opened[0]!.onopen?.();
		await Bun.sleep(60);
		expect(errors).toBe(0);
		expect(opened[0]!.closed).toBe(false);
		stop();
	});
});
