import { expect, test } from "bun:test";
import { canConnect, InternetCheck, isPrivateHost, PUBLIC_ADDRESSES } from "../src/internet-check.ts";

const hanging = (_h: string, _p: number, signal: AbortSignal) => new Promise<boolean>((r) => signal.addEventListener("abort", () => r(false), { once: true }));

test("contacts at least two independent addresses by IP; one that answers means online", async () => {
	const tried: string[] = [];
	const check = new InternetCheck(async (host) => { tried.push(host); return host === "8.8.8.8"; });
	expect(await check.online()).toBe(true);
	expect(tried).toEqual(PUBLIC_ADDRESSES.map((a) => a.host));
	expect(tried).toEqual(expect.arrayContaining(["1.1.1.1", "8.8.8.8"]));
	expect(await new InternetCheck(async () => false).online()).toBe(false);
	expect(await new InternetCheck(async () => { throw new Error("no socket"); }).online()).toBe(false);
});

test("is time-limited, and an answer ends the slower connects", async () => {
	expect(await new InternetCheck(hanging, 20).online()).toBe(false);
	let ended = 0;
	const check = new InternetCheck((host, port, signal) => host === "1.1.1.1" ? Promise.resolve(true) : hanging(host, port, signal).then((r) => { ended++; return r; }));
	expect(await check.online()).toBe(true);
	await Bun.sleep(0);
	expect(ended).toBe(PUBLIC_ADDRESSES.length - 1);
});

test("sessions waiting together share one check and a recent offline answer, never an online one", async () => {
	let calls = 0, now = 0, up = false;
	const check = new InternetCheck(async () => { calls++; await Bun.sleep(1); return up; }, 1000, () => now);
	const n = PUBLIC_ADDRESSES.length;
	expect(await Promise.all([check.online(), check.online(), check.online()])).toEqual([false, false, false]);
	expect(calls).toBe(n);
	now = 5_000;
	expect(await check.online()).toBe(false);
	expect(calls).toBe(n);
	now = 15_000;
	up = true;
	expect(await check.online()).toBe(true);
	expect(calls).toBe(2 * n);
	up = false;
	expect(await check.online()).toBe(false);
	expect(calls).toBe(3 * n);
});

test("one session leaving does not cut the check short for another; the last one leaving ends the sockets", async () => {
	let ended = 0;
	const check = new InternetCheck((h, p, s) => hanging(h, p, s).then((r) => { ended++; return r; }), 60_000);
	const a = new AbortController(), b = new AbortController();
	const first = check.online(a.signal), second = check.online(b.signal);
	a.abort();
	expect(await first).toBe(false);
	expect(ended).toBe(0);
	b.abort();
	expect(await second).toBe(false);
	await Bun.sleep(0);
	expect(ended).toBe(PUBLIC_ADDRESSES.length);
	// a cut-short check says nothing about the connection
	const next = new AbortController();
	const again = check.online(next.signal);
	next.abort();
	await again;
	await Bun.sleep(0);
	expect(ended).toBe(2 * PUBLIC_ADDRESSES.length);
});

test("canConnect: open, refused and aborted, sending nothing", async () => {
	let received = 0;
	const closed = Promise.withResolvers<void>();
	const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data(_s, d) { received += d.length; }, close() { closed.resolve(); } } });
	const { port } = server;
	expect(await canConnect("127.0.0.1", port, new AbortController().signal)).toBe(true);
	await closed.promise;
	expect(received).toBe(0);
	server.stop(true);
	expect(await canConnect("127.0.0.1", port, new AbortController().signal)).toBe(false);
	expect(await canConnect("127.0.0.1", port, AbortSignal.abort())).toBe(false);
});

test("private hosts", () => {
	for (const h of ["localhost", "127.0.0.5", "10.1.2.3", "172.31.0.1", "192.168.1.1", "100.85.51.107", "169.254.1.1", "0.0.0.0", "[::1]", "[::ffff:7f00:1]", "[fd00::1]", "[fe80::1]", "fe80::1%eth0", "[fe80::1%3]", "[FE80::1%25eth0]", "nas.local", "box.tailb4b2ac.ts.net", "ollama"]) expect([h, isPrivateHost(h)]).toEqual([h, true]);
	for (const h of ["api.example.com", "8.8.8.8", "172.32.0.1", "100.128.0.1", "[2606:4700::1]", "2606:4700::1%eth0"]) expect([h, isPrivateHost(h)]).toEqual([h, false]);
});
