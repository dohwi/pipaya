import { expect, test } from "bun:test";
import { AcpLoginWatches, type LoginView } from "../src/lib/acp-login";
import { ApiError } from "../src/lib/api";
import type { AcpLoginState } from "../src/lib/types";

const state = (id: string, profileId: string, status: AcpLoginState["status"] = "running"): AcpLoginState => ({
	id, profileId, status, needsCode: status === "running", output: [],
});
type Over = Partial<{ agent: string; enabled: boolean; installed: boolean; installing: boolean; pending: boolean; login: string; manual: boolean; installError: string }>;
/** One account as the profile list shows it: exactly the fields the install sign-in may read. */
const account = (id: string, over: Over = {}) => ({
	id,
	agent: over.agent ?? "claude",
	enabled: over.enabled ?? true,
	setup: {
		installed: over.installed ?? true,
		installing: over.installing ?? false,
		pending: over.pending ?? false,
		login: over.login,
		manual: over.manual,
		installError: over.installError,
	},
});
/** An account the user just added, whose sign-in the server is still waiting for. */
const pendingAccount = (id: string, over: Over = {}) => account(id, { pending: true, ...over });
/** While the server fetches that account's CLI, there is nothing to sign in to yet. */
const installing = (id: string) => pendingAccount(id, { installed: false, installing: true });
const profile = (id: string, login?: string) => account(id, { login });
const tick = async () => { await Promise.resolve(); await Promise.resolve(); };
/** Enough microtask turns for a decided sign-in to finish its API call and update the view. */
const settle = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

function fixture() {
	const views = new Map<string, LoginView>();
	const reads: { id: string; signal: AbortSignal; resolve: (s: AcpLoginState) => void; reject: (e: unknown) => void }[] = [];
	const storage: string[] = [], fallback: string[] = [];
	const starts: string[] = [], answers: [string, string][] = [], cancels: string[] = [], done: string[] = [];
	let now = 0;
	const api = {
		startAcpLogin: async (id: string) => { starts.push(id); return state(`flow-${id}`, id); },
		acpLogin: (id: string, signal: AbortSignal) => new Promise<AcpLoginState>((resolve, reject) => { reads.push({ id, signal, resolve, reject }); }),
		consentAcpLogin: async (id: string, action?: string) => { (action === "allow-fallback" ? fallback : storage).push(id); return { ...state(id, "a"), needsCode: false }; },
		answerAcpLogin: async (id: string, code: string) => { answers.push([id, code]); return { ...state(id, "a"), needsCode: false }; },
		cancelAcpLogin: async (id: string) => { cancels.push(id); return state(id, "a", "cancelled"); },
	};
	const mount = () => new AcpLoginWatches(api, (id, view) => { if (view) views.set(id, view); else views.delete(id); }, (s) => done.push(s.id), () => {}, () => now, 5);
	return { mount, reads, views, storage, fallback, starts, answers, cancels, done, advance: (ms: number) => { now += ms; } };
}

test("a new pane restores advertised requests by profile without starting them again; closing aborts pending GETs", async () => {
	const f = fixture();
	const first = f.mount();
	first.sync([profile("a", "flow-a"), profile("b", "flow-b")]);
	first.sync([profile("a", "flow-a"), profile("b", "flow-b")]);
	expect(f.reads.map((r) => r.id)).toEqual(["flow-a", "flow-b"]);
	first.close();
	expect(f.reads.every((r) => r.signal.aborted)).toBe(true);
	const next = f.mount();
	try {
		next.sync([profile("a", "flow-a")]);
		f.reads[2]!.resolve(state("flow-a", "a"));
		f.reads[0]!.resolve(state("flow-a", "a", "done"));
		f.reads[1]!.resolve(state("flow-b", "b", "done"));
		await tick();
		expect(f.views.get("a")?.state?.status).toBe("running");
		expect(f.views.has("b")).toBe(true); // the closed watcher must not publish updates at all
		expect(f.done).toEqual([]);
		expect(f.starts).toEqual([]);
	} finally { next.close(); }
});

test("deduplicates start and answer; late polling cannot undo cancel; removing a profile drops its watcher", async () => {
	const f = fixture(), w = f.mount();
	try {
		await Promise.all([w.start("a"), w.start("a")]);
		expect(f.starts).toEqual(["a"]);
		await Promise.all([w.answer("a", " fake "), w.answer("a", "fake")]);
		expect(f.answers).toEqual([["flow-a", "fake"]]);
		expect(f.views.get("a")?.answered).toBe(true);
		await Bun.sleep(15);
		expect(f.reads[0]?.id).toBe("flow-a");
		await w.cancel("a");
		f.reads[0]!.resolve(state("flow-a", "a"));
		await tick();
		expect(f.cancels).toEqual(["flow-a"]);
		expect(f.views.get("a")?.state?.status).toBe("cancelled");
		w.sync([profile("a", "flow-a"), profile("b", "flow-b")]);
		expect(f.reads.map((r) => r.id)).toEqual(["flow-a", "flow-b"]);
		w.sync([profile("a")]);
		f.reads[1]!.resolve(state("flow-b", "b", "done"));
		await tick();
		expect(f.views.has("b")).toBe(false);
		expect(f.done).toEqual(["flow-a"]);
	} finally { w.close(); }
});

test("rejects cross-profile replies, handles missing requests, and never extends an observed expiry", async () => {
	const f = fixture(), w = f.mount();
	try {
		w.sync([profile("a", "foreign"), profile("b", "missing"), profile("c", "flow-c")]);
		f.reads[0]!.resolve({ ...state("foreign", "b"), url: "https://example.test" });
		f.reads[1]!.reject(new ApiError(404, "not_found", "gone"));
		f.reads[2]!.resolve({ ...state("flow-c", "c"), expiresInMs: 10 });
		await tick();
		expect(f.views.get("a")?.state).toMatchObject({ profileId: "a", status: "cancelled" });
		expect(f.views.get("a")?.state?.url).toBeUndefined();
		expect(f.views.get("b")?.state?.status).toBe("cancelled");
		await Bun.sleep(8);
		f.advance(10);
		f.reads[3]!.resolve({ ...state("flow-c", "c"), expiresInMs: 300_000, url: "https://example.test" });
		await tick();
		expect(f.views.get("c")?.state).toMatchObject({ status: "error", needsCode: false });
		expect(f.views.get("c")?.state?.url).toBeUndefined();
	} finally { w.close(); }
});

test("a replacement advertised during cancel is restored after cancel returns", async () => {
	let cancel!: (s: AcpLoginState) => void;
	const reads: string[] = [];
	const w = new AcpLoginWatches({
		startAcpLogin: async () => state("first", "a"),
		acpLogin: async (id) => { reads.push(id); return state(id, "a"); },
		consentAcpLogin: async () => { throw new Error("unexpected consent"); },
		answerAcpLogin: async () => state("first", "a"),
		cancelAcpLogin: () => new Promise((resolve) => { cancel = resolve; }),
	}, () => {}, () => {}, () => {});
	try {
		await w.start("a");
		const cancelling = w.cancel("a");
		w.sync([profile("a", "second")]);
		cancel(state("first", "a", "cancelled"));
		await cancelling;
		expect(reads).toEqual(["second"]);
	} finally { w.close(); }
});

test("expiry hides the challenge even while an answer is in flight", async () => {
	let latest: LoginView | null;
	let answer!: (s: AcpLoginState) => void;
	const running = { ...state("flow", "a"), expiresInMs: 15, url: "https://example.test" };
	const w = new AcpLoginWatches({
		startAcpLogin: async () => { throw new Error("must restore, not start"); },
		acpLogin: async () => running,
		consentAcpLogin: async () => { throw new Error("unexpected consent"); },
		answerAcpLogin: () => new Promise((resolve) => { answer = resolve; }),
		cancelAcpLogin: async () => state("flow", "a", "cancelled"),
	}, (_, view) => { latest = view; }, () => {}, () => {});
	try {
		w.sync([profile("a", "flow")]);
		await tick();
		const answering = w.answer("a", "fixture");
		await Bun.sleep(30);
		const expired = () => latest;
		expect(expired()?.state).toMatchObject({ status: "error", needsCode: false });
		expect(expired()?.state?.url).toBeUndefined();
		answer(running);
		await answering;
		expect(expired()?.state?.url).toBeUndefined();
	} finally { w.close(); }
});

test("returning to the foreground checks the same request immediately", async () => {
	const f = fixture(), w = f.mount();
	try {
		w.sync([profile("a", "flow-a")]);
		f.reads[0]!.resolve(state("flow-a", "a"));
		await tick();
		w.refresh();
		w.refresh();
		expect(f.reads.map((r) => r.id)).toEqual(["flow-a", "flow-a"]);
		f.reads[1]!.resolve(state("flow-a", "a", "done"));
		await tick();
		expect(f.done).toEqual(["flow-a"]);
		expect(f.starts).toEqual([]);
	} finally { w.close(); }
});

test("when an advertised challenge disappears, hide it before the terminal read returns", async () => {
	const f = fixture(), w = f.mount();
	try {
		w.sync([profile("a", "flow-a")]);
		f.reads[0]!.resolve({ ...state("flow-a", "a"), url: "https://example.test" });
		await tick();
		expect(f.views.get("a")?.state?.url).toBeTruthy();
		w.sync([profile("a")]);
		expect(f.views.get("a")?.state?.url).toBeUndefined();
		f.reads[1]!.resolve(state("flow-a", "a", "done"));
		await tick();
		expect(f.done).toEqual(["flow-a"]);
	} finally { w.close(); }
});

test("only a restored challenge asking for storage can be approved, once and by id", async () => {
	const f = fixture(), w = f.mount();
	try {
		w.sync([profile("a", "flow-a")]);
		await w.consent("a", "flow-a");
		f.reads[0].resolve({ ...state("flow-a", "a"), needsCode: false, needsPlaintext: true });
		await settle();
		await w.consent("a", "old");
		expect(f.storage).toEqual([]);
		await Promise.all([w.consent("a", "flow-a"), w.consent("a", "flow-a")]);
		await w.consent("a", "flow-a");
		expect(f.storage).toEqual(["flow-a"]);
		expect(f.starts).toEqual([]);
	} finally { w.close(); }
});

test("afterInstall starts nothing by itself; sync signs the account in only once its CLI is installed", async () => {
	const f = fixture(), w = f.mount();
	try {
		w.afterInstall("a", "claude");
		await settle();
		expect(f.starts).toEqual([]);
		w.sync([installing("a")]);
		await settle();
		expect(f.starts).toEqual([]); // the CLI is still installing
		w.sync([pendingAccount("a")]);
		await settle();
		expect(f.starts).toEqual(["a"]); // installed: the requested sign-in starts
		expect(f.views.get("a")?.state?.status).toBe("running");
		w.sync([pendingAccount("a")]);
		w.sync([pendingAccount("a")]);
		await settle();
		expect(f.starts).toEqual(["a"]); // repeated sync never starts it again
	} finally { w.close(); }
});

test("listing pending accounts alone never starts a sign-in", async () => {
	const f = fixture(), w = f.mount();
	try {
		const list = [pendingAccount("a"), pendingAccount("b", { agent: "opencode" }), installing("c")];
		w.sync(list);
		w.sync(list);
		await settle();
		expect(f.starts).toEqual([]);
		expect(f.views.size).toBe(0);
	} finally { w.close(); }
});

test("manual setup or a reported install failure starts no sign-in, and a later sync cannot revive it", async () => {
	const f = fixture(), w = f.mount();
	try {
		w.afterInstall("a", "claude");
		w.sync([pendingAccount("a", { manual: true })]);
		await settle();
		expect(f.starts).toEqual([]);
		w.afterInstall("a", "claude");
		w.sync([pendingAccount("a", { installed: false, installError: "npm failed" })]);
		await settle();
		expect(f.starts).toEqual([]);
		w.sync([pendingAccount("a")]); // the request is gone, not merely postponed
		await settle();
		expect(f.starts).toEqual([]);
	} finally { w.close(); }
});

test("nothing starts once the pending account is deleted, disabled, dropped from pending, or changes agent", async () => {
	const stops = async (...steps: ReturnType<typeof pendingAccount>[][]) => {
		const f = fixture(), w = f.mount();
		try {
			w.afterInstall("a", "claude");
			for (const step of steps) { w.sync(step); await settle(); }
		w.sync([pendingAccount("a")]);
			expect(f.starts).toEqual([]);
		} finally { w.close(); }
	};
	await stops([installing("a")], []);
	await stops([installing("a")], [pendingAccount("a", { enabled: false })]);
	await stops([installing("a")], [pendingAccount("a", { pending: false })]);
	await stops([installing("a")], [pendingAccount("a", { agent: "opencode" })]);
});

test("closing the pane stops a requested sign-in from ever starting", async () => {
	const f = fixture(), w = f.mount();
	w.afterInstall("a", "claude");
	w.sync([installing("a")]);
	w.close();
	w.sync([pendingAccount("a")]);
	await settle();
	expect(f.starts).toEqual([]);
	expect(f.reads).toEqual([]);
});

test("an advertised sign-in beats the requested one and is resumed, never restarted", async () => {
	const f = fixture(), w = f.mount();
	try {
		w.afterInstall("a", "claude");
		w.sync([pendingAccount("a", { login: "flow-a" })]);
		await settle();
		expect(f.reads.map((r) => r.id)).toEqual(["flow-a"]); // resumed the server's challenge
		expect(f.starts).toEqual([]);
		f.reads[0]!.resolve(state("flow-a", "a", "done"));
		await tick();
		expect(f.done).toEqual(["flow-a"]);
		w.sync([pendingAccount("a")]);
		await settle();
		expect(f.starts).toEqual([]);
		expect(f.reads.map((r) => r.id)).toEqual(["flow-a"]);
	} finally { w.close(); }
});

test("only the explicit owner action for the visible device challenge allows fallback", async () => {
	const f = fixture();
	const w = f.mount();
	try {
		w.sync([profile("a", "flow-a")]);
		await w.allowFallback("a", "flow-a");
		f.reads[0]!.resolve({ ...state("flow-a", "a"), needsCode: false, canAllowFallback: true, userCode: "ABCD-1234", url: "https://github.com/login/device" });
		await settle();
		await w.allowFallback("a", "old");
		expect(f.fallback).toEqual([]);
		await Promise.all([w.allowFallback("a", "flow-a"), w.allowFallback("a", "flow-a")]);
		expect(f.fallback).toEqual(["flow-a"]);
		expect(f.storage).toEqual([]);
	} finally { w.close(); }
});
