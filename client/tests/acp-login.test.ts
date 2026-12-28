import { expect, test } from "bun:test";
import { AcpLoginWatches, type LoginView } from "../src/lib/acp-login";
import { ApiError } from "../src/lib/api";
import type { AcpLoginState } from "../src/lib/types";

const state = (id: string, profileId: string, status: AcpLoginState["status"] = "running"): AcpLoginState => ({
	id, profileId, status, needsCode: status === "running", output: [],
});
const profile = (id: string, login?: string) => ({ id, setup: { login } });
const tick = async () => { await Promise.resolve(); await Promise.resolve(); };

function fixture() {
	const views = new Map<string, LoginView>();
	const reads: { id: string; signal: AbortSignal; resolve: (s: AcpLoginState) => void; reject: (e: unknown) => void }[] = [];
	const storage: boolean[] = [];
	const starts: string[] = [], answers: [string, string][] = [], cancels: string[] = [], done: string[] = [];
	let now = 0;
	const api = {
		startAcpLogin: async (id: string, plaintext = false) => { storage.push(plaintext); starts.push(id); return state(`flow-${id}`, id); },
		acpLogin: (id: string, signal: AbortSignal) => new Promise<AcpLoginState>((resolve, reject) => { reads.push({ id, signal, resolve, reject }); }),
		answerAcpLogin: async (id: string, code: string) => { answers.push([id, code]); return { ...state(id, "a"), needsCode: false }; },
		cancelAcpLogin: async (id: string) => { cancels.push(id); return state(id, "a", "cancelled"); },
	};
	const mount = () => new AcpLoginWatches(api, (id, view) => { if (view) views.set(id, view); else views.delete(id); }, (s) => done.push(s.id), () => {}, () => now, 5);
	return { mount, reads, views, storage, starts, answers, cancels, done, advance: (ms: number) => { now += ms; } };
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

test("file storage is requested only for an explicit retry, not subsequent sign-ins", async () => {
	const f = fixture();
	const w = f.mount();
	try {
		await w.start("a");
		await w.start("b", true);
		await w.start("c");
		expect(f.storage).toEqual([false, true, false]);
	} finally { w.close(); }
});
