import { expect, test } from "bun:test";
import { AcpWarmer, needsEarlyPrepare } from "../src/lib/acp-warm";

test("early menu hints stay limited to supported CLI providers", () => {
	for (const name of ["agy", "claude", "codex", "copilot"]) expect(needsEarlyPrepare(`acp-${name}`)).toBe(true);
	for (const provider of [undefined, "openai", "acp-pi", "acp-opencode", "acp", "acp-other"]) expect(needsEarlyPrepare(provider)).toBe(false);
});

const flush = () => new Promise((r) => setTimeout(r, 0));

test("asks once per key within the wait, again after it, and per key independently", async () => {
	let now = 1_000;
	const calls: string[] = [];
	const w = new AcpWarmer(async (k) => { calls.push(k); }, () => now, 20_000);
	w.poke("a"); w.poke("a"); w.poke("b");
	await flush();
	expect(calls).toEqual(["a", "b"]);
	now += 19_999; w.poke("a"); await flush();
	expect(calls).toEqual(["a", "b"]);
	now += 1; w.poke("a"); await flush();
	expect(calls).toEqual(["a", "b", "a"]);
});

test("a key's first poke at time 0 still asks", async () => {
	const calls: string[] = [];
	const w = new AcpWarmer(async (k) => { calls.push(k); }, () => 0, 20_000);
	w.poke("a"); w.poke("a"); await flush();
	expect(calls).toEqual(["a"]);
});

test("a call that throws or rejects (an older server, offline) never escapes", async () => {
	const w1 = new AcpWarmer(() => { throw new Error("sync"); });
	const w2 = new AcpWarmer(() => Promise.reject(new Error("404")));
	expect(() => { w1.poke("a"); w2.poke("a"); }).not.toThrow();
	await flush();
});

test("a created session skips immediate warm requests without silencing other servers or later visits", async () => {
	let now = 0;
	const calls: string[] = [];
	const w = new AcpWarmer(async key => { calls.push(key); }, () => now, 20_000);
	w.mark("here\0s");
	w.poke("here\0s"); w.poke("there\0s"); await flush();
	expect(calls).toEqual(["there\0s"]);
	now += 20_000; w.poke("here\0s"); await flush();
	expect(calls).toEqual(["there\0s", "here\0s"]);
});
