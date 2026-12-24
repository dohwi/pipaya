import { expect, test } from "bun:test";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { DEFAULT_NETWORK_WAIT } from "../src/internet-check.ts";
import { completeWithUpstreamRetry, outageSuspected, withUpstreamRetry } from "../src/upstream-retry.ts";

const HOUR = 3_600_000;
const REFUSED = "Connection error.: Unable to connect. Is the computer able to access the url? (ConnectionRefused)";
const PUBLIC = { provider: "p", id: "m", baseUrl: "https://api.example.com/v1" };

const msg = (over: Partial<AssistantMessage>): AssistantMessage =>
	({ role: "assistant", content: [], stopReason: "stop", timestamp: 0, ...over }) as AssistantMessage;
const failing = (errorMessage: string, midStream = false, extra: object = {}) => {
	const s = createAssistantMessageEventStream();
	const error = { ...msg({ stopReason: "error", errorMessage }), ...extra } as AssistantMessage;
	s.push({ type: "start", partial: msg({}) });
	if (midStream) s.push({ type: "text_start", contentIndex: 0, partial: msg({}) });
	s.push({ type: "error", reason: "error", error });
	s.end(error);
	return s;
};
const ok = () => {
	const s = createAssistantMessageEventStream();
	const done = msg({ content: [{ type: "text", text: "hi" }] });
	s.push({ type: "start", partial: msg({}) });
	s.push({ type: "done", reason: "stop", message: done });
	s.end(done);
	return s;
};

/** A machine with a fake clock: `online(t)` says whether the internet is there `t` ms in; every sleep only moves the clock. */
function machine(online: (t: number) => boolean, over: { privateHosts?: string[]; onCheck?: () => void } = {}) {
	const network = {
		online: async () => { m.checks++; over.onCheck?.(); return online(m.t); },
		resolvesPrivate: async (host: string) => !!over.privateHosts?.includes(host),
		checkEveryMs: 15_000, maxWaitMs: 6 * HOUR, now: () => m.t,
	};
	const m = {
		network,
		t: 0,
		checks: 0,
		requests: 0,
		waits: [] as number[],
		notices: [] as { attempt: number; delayMs: number; offline: boolean }[],
		wrap: (reply: (t: number, n: number) => ReturnType<typeof ok>, extra: object = {}) => withUpstreamRetry((() => reply(m.t, ++m.requests)) as any, {
			maxRetries: 3, baseDelayMs: 1000, maxDelayMs: 4000,
			onUnknown: () => {},
			sleep: async (ms: number) => { m.waits.push(ms); m.t += ms; },
			onRetry: (attempt: number, _max: number, delayMs: number, _e: string, _s: unknown, offline?: boolean) => void m.notices.push({ attempt, delayMs, offline: !!offline }),
			network,
			...extra,
		} as any) as any,
	};
	return m;
}
const run = (fn: any, model: object = PUBLIC, signal?: AbortSignal): Promise<AssistantMessage> => fn(model, {}, { signal }).result();

test("a request that fails while the machine is offline waits for the connection and then succeeds", async () => {
	const back = 2 * HOUR;
	const m = machine((t) => t >= back);
	const reply = await run(m.wrap((t) => (t >= back ? ok() : failing(REFUSED))));
	expect(reply.stopReason).toBe("stop");
	expect(m.requests).toBe(5); // the call, its 3 retries, and one more once the connection was back
	expect(m.t).toBeGreaterThanOrEqual(back);
	expect(m.t).toBeLessThan(back + 15_001);
});

test("online: the error stands after the normal retries, with one check and no extra request", async () => {
	const m = machine(() => true);
	const reply = await run(m.wrap(() => failing(REFUSED)));
	expect(reply).toMatchObject({ stopReason: "error", errorMessage: REFUSED });
	expect([m.requests, m.checks]).toEqual([4, 1]);
	expect(m.waits).toEqual([1000, 2000, 4000]);
	expect(m.notices.some((n) => n.offline)).toBe(false);
});

test("a request that succeeds on a retry never runs the check", async () => {
	const m = machine(() => false);
	expect((await run(m.wrap((_t, n) => (n < 3 ? failing(REFUSED) : ok())))).stopReason).toBe("stop");
	expect(m.checks).toBe(0);
});

test("after the wait the request has its full retries again, and the notice goes back to a normal one", async () => {
	const m = machine((t) => t >= 60_000);
	const reply = await run(m.wrap((_t, n) => (n < 8 ? failing(REFUSED) : ok())));
	expect(reply.stopReason).toBe("stop");
	expect(m.requests).toBe(8); // 4 while offline, then a call and 3 retries
	const last = m.notices.findLastIndex((n) => n.offline);
	expect(m.notices[last]).toMatchObject({ delayMs: 15_000 });
	expect(m.notices.slice(last + 1).map((n) => [n.attempt, n.delayMs])).toEqual([[1, 0], [1, 1000], [2, 2000], [3, 4000]]);
});

test("a thrown error and an unclassified connection error wait too", async () => {
	const thrown = machine((t) => t >= 60_000);
	expect((await run(thrown.wrap((t) => { if (t < 60_000) throw new Error(REFUSED); return ok(); }))).stopReason).toBe("stop");
	const raw = machine((t) => t >= 60_000);
	expect((await run(raw.wrap((t) => (t < 60_000 ? failing("Unable to connect. Is the computer able to access the url?") : ok())))).stopReason).toBe("stop");
});

test("gives up after 6 hours with the original error", async () => {
	const m = machine(() => false);
	const reply = await run(m.wrap(() => failing(REFUSED)));
	expect(reply).toMatchObject({ stopReason: "error", errorMessage: REFUSED });
	expect(m.t).toBe(7000 + 6 * HOUR);
	expect(m.requests).toBe(4);
});

test("a flapping connection does not extend the 6 hours", async () => {
	const flap = machine(() => flap.checks % 2 === 0); // offline at every first look, back at the next
	const reply = await run(flap.wrap(() => failing(REFUSED)));
	expect(reply.stopReason).toBe("error");
	expect(flap.t).toBeGreaterThanOrEqual(6 * HOUR);
	expect(flap.t).toBeLessThan(6 * HOUR + 60_000);
});

test("replies cut off mid-answer share the limit; a finished reply or a new run starts a new one", async () => {
	let runId = 1;
	const m = machine(() => false);
	const network = { online: async () => false, resolvesPrivate: async () => false, checkEveryMs: 15_000, maxWaitMs: 6 * HOUR, now: () => m.t, run: () => runId };
	let reply: () => ReturnType<typeof ok> = () => failing(REFUSED);
	const fn = m.wrap(() => reply(), { network });
	await run(fn);
	const spent = m.t;
	reply = () => failing("socket hang up", true); // got through, then broke mid-answer
	expect((await run(fn)).stopReason).toBe("error");
	reply = () => failing(REFUSED);
	await run(fn);
	expect(m.t - spent).toBe(7000); // only the retries: nothing left to wait
	runId = 2;
	await run(fn);
	expect(m.t - spent).toBeGreaterThan(6 * HOUR);
	const second = m.t;
	reply = ok;
	await run(fn);
	reply = () => failing(REFUSED);
	await run(fn);
	expect(m.t - second).toBeGreaterThan(6 * HOUR);
});

const GATEWAY = { provider: "p", id: "m", baseUrl: "http://127.0.0.1:8317/v1" };
const dial = (target: string) => `502: {"message":"Post \\"https://${target}/v1/messages\\": dial tcp: lookup ${target} on 127.0.0.53:53: no such host","type":"server_error"}`;

test("a local gateway that cannot reach the internet waits", async () => {
	for (const text of [
		dial("api.example.com"),
		'502 {"error":{"message":"dial tcp 104.18.6.192:443: connect: network is unreachable"}}',
		'p API error (502): {"message":"Post \\"https://api.example.com/v1\\": context deadline exceeded"}',
		'503: {"message":"dial tcp: i/o timeout"}',
		"500: getaddrinfo ENOTFOUND api.example.com",
		"502: getaddrinfo EAI_AGAIN api.example.com",
	]) {
		const m = machine((t) => t >= 60_000);
		const reply = await run(m.wrap((t) => (t < 60_000 ? failing(text) : ok())), GATEWAY);
		expect([text, reply.stopReason]).toEqual([text, "stop"]);
	}
});

test("other failures never wait or even check, though the machine is offline", async () => {
	const cases: [string, object, object?][] = [
		["429 Too Many Requests: connection error", PUBLIC],
		["rate limit exceeded, connection timeout", PUBLIC],
		["insufficient_quota: connection error", PUBLIC],
		["401 invalid api key", PUBLIC],
		["400 invalid_request_error", PUBLIC],
		["upstream stream closed with zero output", PUBLIC],
		["400 unknown provider for model x", PUBLIC],
		["overloaded", PUBLIC],
		["500 internal server error", PUBLIC],
		["Every API key of this connection is cooling down after a rate limit, quota or key error", PUBLIC, { keysFreeAt: Date.now() + 1000 }],
		// that server is down, not the internet
		[REFUSED, GATEWAY],
		[REFUSED, { ...PUBLIC, baseUrl: "http://192.168.0.20:8000/v1" }],
		[REFUSED, { ...PUBLIC, baseUrl: "http://100.85.0.1:8000/v1" }],
		[REFUSED, { ...PUBLIC, baseUrl: "http://[::1]:8000/v1" }],
		[REFUSED, { ...PUBLIC, baseUrl: "http://ollama:11434/v1" }],
		["Request timed out.", GATEWAY],
		// a gateway whose own local model failed
		["502 Bad Gateway", GATEWAY],
		["504 Gateway Timeout", GATEWAY],
		["500: model load timeout", GATEWAY],
		['502: {"message":"dial tcp 127.0.0.1:11434: connect: connection refused"}', GATEWAY],
		['502: {"message":"Post \\"http://10.0.0.5:8000/v1\\": dial tcp 10.0.0.5:8000: i/o timeout"}', GATEWAY],
		['502: {"message":"dial tcp: lookup ollama on 127.0.0.11:53: no such host"}', GATEWAY],
	];
	for (const [text, model, extra] of cases) {
		const m = machine(() => false);
		const reply = await run(m.wrap(() => failing(text, false, extra)), model);
		expect([text, reply.stopReason, m.checks, m.notices.some((n) => n.offline)]).toEqual([text, "error", 0, false]);
	}
});

test("a public-looking name that resolves to a private address does not wait", async () => {
	const m = machine(() => false, { privateHosts: ["llm.example.com"] });
	expect((await run(m.wrap(() => failing(REFUSED)), { ...PUBLIC, baseUrl: "https://llm.example.com/v1" })).stopReason).toBe("error");
	expect(m.checks).toBe(0);
});

test("without the option nothing waits (subagents) and helper calls ignore it", async () => {
	const m = machine(() => false);
	expect((await run(m.wrap(() => failing(REFUSED), { network: undefined }))).stopReason).toBe("error");
	expect(m.checks).toBe(0);

	let checks = 0, calls = 0;
	const reply = await completeWithUpstreamRetry(
		async () => { calls++; return msg({ stopReason: "error", errorMessage: REFUSED }); }, { messages: [] },
		{ maxRetries: 2, baseDelayMs: 1, maxDelayMs: 1, sleep: async () => {}, network: { ...DEFAULT_NETWORK_WAIT, online: async () => { checks++; return false; } } },
	);
	expect([reply.stopReason, calls, checks]).toEqual(["error", 3, 0]);
});

test("a stop during the wait or during the check ends it as aborted", async () => {
	for (const during of ["wait", "check"]) {
		const ac = new AbortController();
		const m = machine(() => false, { onCheck: () => { if (during === "check") ac.abort(); } });
		const reply = await run(m.wrap(() => failing(REFUSED), { onRetry: (_a: number, _m: number, _d: number, _e: string, _s: unknown, offline?: boolean) => { if (offline) ac.abort(); } }), PUBLIC, ac.signal);
		expect([during, reply.stopReason, m.requests]).toEqual([during, "aborted", 4]);
	}
});

/** Whether a request to `model` that fails with `text` waits for the connection, on a machine that is offline for a minute. */
async function waits(text: string, model: object = PUBLIC, over: { privateHosts?: string[]; network?: object } = {}) {
	const m = machine((t) => t >= 60_000, over);
	const reply = await run(m.wrap((t) => (t < 60_000 ? failing(text) : ok()), over.network ? { network: { ...m.network, ...over.network } } : {}), model);
	return reply.stopReason === "stop";
}

test("a connection that comes back at the limit gets no new retries: the error stands", async () => {
	for (const back of [7000 + 6 * HOUR, 7000 + 6 * HOUR - 1]) {
		const m = machine((t) => t >= back);
		const reply = await run(m.wrap(() => failing(REFUSED)));
		expect([reply.stopReason, reply.errorMessage, m.requests, m.t]).toEqual(["error", REFUSED, 4, 7000 + 6 * HOUR]);
	}
	// a check that itself runs past the limit
	const slow = machine(() => slow.checks > 1, { onCheck: () => { if (slow.checks > 1) slow.t += 6 * HOUR; } });
	expect((await run(slow.wrap(() => failing(REFUSED)))).stopReason).toBe("error");
	expect(slow.requests).toBe(4);
});

test("retries that began before the limit run to their end and return the latest error", async () => {
	const m = machine((t) => t >= 6 * HOUR - 15_000);
	const reply = await run(m.wrap((_t, n) => {
		if (n > 4) m.t += 5000; // the later requests take their time
		return failing(n > 4 ? `${REFUSED} #${n}` : REFUSED);
	}));
	expect([reply.errorMessage, m.requests]).toEqual([`${REFUSED} #8`, 8]);
	expect(m.t).toBeGreaterThan(7000 + 6 * HOUR);
});

test("a name in the error is looked up itself; only a public address needs no lookup", async () => {
	const privateHosts = ["llm.example.com"];
	for (const text of ["getaddrinfo EAI_AGAIN llm.example.com", dial("llm.example.com")]) {
		expect([text, await waits(text, PUBLIC, { privateHosts })]).toEqual([text, false]);
		expect([text, await waits(text)]).toEqual([text, true]);
	}
	expect(await waits("connect ETIMEDOUT 104.18.6.192:443", { ...PUBLIC, baseUrl: "https://llm.example.com/v1" }, { privateHosts })).toBe(true);
});

test("an explicit private target in the error decides, whatever the connection's address", async () => {
	for (const text of [
		"connect ECONNREFUSED 127.0.0.1:8080",
		"connect ECONNREFUSED ::1:8080",
		"connect ECONNREFUSED ::ffff:127.0.0.1:8080",
		"dial tcp [::1]:8080: connect: connection refused",
		"Failed to connect to localhost port 8080: Connection refused",
		"read tcp 104.18.6.192:443->10.0.0.5:8000: read: connection reset by peer",
		'Post "https://api.example.com/v1": proxyconnect tcp: dial tcp 127.0.0.1:7890: connect: connection refused',
		'502: Post "http://10.0.0.5:8000/v1": dial tcp 10.0.0.5:8000: connect: no route to host',
		"502: dial tcp 192.168.0.20:8000: connect: network is down",
	]) expect([text, await waits(text)]).toEqual([text, false]);
});

test("a connection with its own proxy never waits: the hop that failed may be the proxy", async () => {
	const asked: string[] = [];
	const proxied = (provider: string) => { asked.push(provider); return true; };
	for (const text of ["Unable to connect. Is the computer able to access the url?", REFUSED]) expect([text, await waits(text, PUBLIC, { network: { proxied } })]).toEqual([text, false]);
	expect(asked).toEqual(["p", "p"]);
	expect(await waits(REFUSED, PUBLIC, { network: { proxied: () => false } })).toBe(true);
});

test("the transport failures the normal retries know are recognised as an outage", async () => {
	for (const text of [
		'502: Post "https://api.example.com/v1": dial tcp 104.18.6.192:443: connect: network is down',
		"502: dial tcp: connect: no route to host",
		"502: dial tcp 192.168.0.7:40112->104.18.6.192:443: i/o timeout",
		'502: Post "https://api.example.com/v1": dial tcp: lookup api.example.com on 127.0.0.53:53: read udp 127.0.0.1:40112->127.0.0.53:53: i/o timeout',
	]) expect([text, await waits(text, GATEWAY)]).toEqual([text, true]);
	for (const text of ["terminated", "TypeError: terminated", "WebSocket error", "reset before headers"]) expect([text, await waits(text)]).toEqual([text, true]);
	expect(await waits("terminated", GATEWAY)).toBe(false);
	expect(await waits("500: worker terminated")).toBe(false);
});

test("a refusal inside a JSON body never waits", async () => {
	for (const text of [
		'{"error":{"code":429,"message":"Request queue timeout","status":"RESOURCE_EXHAUSTED"}}',
		'{"status":401,"message":"Token expired: session timeout"}',
		'{"error":{"code":"408","message":"timeout"}}',
		'502: {"message":"{\\"statusCode\\":429,\\"message\\":\\"dial tcp: i/o timeout\\"}"}',
		"RESOURCE_EXHAUSTED: queue timeout",
		"UNAUTHENTICATED: session timeout",
		"out of credits: connection closed",
	]) expect([text, await waits(text)]).toEqual([text, false]);
	expect(await waits('{"error":{"code":502,"message":"connect ETIMEDOUT 104.18.6.192:443"}}')).toBe(true);
});

test("only the start of a long error text and host names of a possible length are looked at", async () => {
	const tail = " dial tcp 104.18.6.192:443: connect: network is unreachable";
	for (const [head, expected] of [["502: bad reply ", false], ['502: Post "https://api.example.com/v1": i/o timeout ', true], [`${REFUSED} `, true]] as const) {
		for (const filler of ["[", "dial tcp [", "connect to ", "https://", "a.", '\\"']) {
			const long = head + filler.repeat(Math.ceil(98_304 / filler.length)) + tail;
			expect([head, filler, outageSuspected(msg({ stopReason: "error", errorMessage: long }), PUBLIC.baseUrl)])
				.toEqual([head, filler, outageSuspected(msg({ stopReason: "error", errorMessage: long.slice(0, 5000) }), PUBLIC.baseUrl)]);
		}
		expect([head, await waits(head + "[".repeat(98_304) + tail)]).toEqual([head, expected]);
	}
	expect(await waits(`502: dial tcp: lookup ${"a".repeat(300)}.example.com: no such host`)).toBe(false);
});

test("a private IPv6 address with a zone id in the error never waits", async () => {
	for (const text of [
		"502: dial tcp [fe80::1%eth0]:8080: connect: no route to host",
		"502: dial tcp [fe80::1%3]:8080: connect: no route to host",
		'502: Post "http://[fe80::1%25eth0]:8080/v1": context deadline exceeded',
		"502: read tcp [2606:4700::1]:40112->[fe80::1%eth0]:8080: i/o timeout",
		"connect EHOSTUNREACH fe80::1%eth0:8080 - Local (fe80::2%eth0:40112)",
	]) expect([text, await waits(text), await waits(text, GATEWAY)]).toEqual([text, false, false]);
	expect(await waits("502: dial tcp [2606:4700::1%eth0]:443: connect: no route to host", GATEWAY)).toBe(true);
});

test("the addresses undici says it attempted decide: one private address and there is no wait", async () => {
	const attempted = (list: string, s = "es") => `fetch failed: Connect Timeout Error (attempted address${s}: ${list}, timeout: 10000ms)`;
	for (const text of [
		attempted("100.85.51.107:443, 192.168.0.2:443"),
		attempted("104.18.6.192:443, 192.168.0.2:443"), // mixed, private last
		attempted("192.168.0.2:443, 104.18.6.192:443"),
		attempted("104.18.6.192:443, 2606:4700::1:443, fd00::1:443"),
		attempted("104.18.6.192:443, fe80::1%eth0:443"),
		attempted("fe80::1%3:443, 104.18.6.192:443"),
		attempted("104.18.6.192:443, ::1:443"),
		attempted("104.18.6.192:443, ::ffff:10.0.0.5:443"),
		attempted("104.18.6.192:443, [fd00::1]:443"),
		attempted("[2606:4700::1]:443, 192.168.0.2:443"), // a bracketed address with a port does not end the list
		attempted("[2606:4700::1]:443, [fd00::1]:443"),
		attempted("104.18.6.192:443, [2606:4700::1]:443, 10.0.0.5:443"),
		attempted("10.0.0.5:443", ""),
		attempted("ollama:11434", ""),
		"fetch failed: Connect Timeout Error (attempted addresses: 104.18.6.192:443, 10.0.0.5:443)",
	]) expect([text, await waits(text)]).toEqual([text, false]);
	for (const text of [attempted("104.18.6.192:443, 2606:4700::1:443"), attempted("[2606:4700::1]:443, 104.18.6.192:443"), attempted("104.18.6.192:443", ""), attempted("api.example.com:443", "")]) expect([text, await waits(text)]).toEqual([text, true]);
	// the undici wording names the host itself in the singular form: that name is looked up, not the connection's
	expect(await waits(attempted("llm.example.com:443", ""), PUBLIC, { privateHosts: ["llm.example.com"] })).toBe(false);
});
