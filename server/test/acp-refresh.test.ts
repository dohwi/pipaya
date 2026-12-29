import { describe, expect, test } from "bun:test";
import { AcpQuotas, type AcpQuotaReading } from "../src/acp/quota.ts";
import { AcpRefresher, AFTER_RUN_MS, reportsQuotaWindows, IDLE_QUOTA_MS, IN_USE_MS, IN_USE_QUOTA_MS, INTEREST_MS, MODELS_MS, type AcpRefreshProfile } from "../src/acp/refresh.ts";

const base: AcpRefreshProfile = { id: "a", agent: "claude", enabled: true, loggedIn: true, fault: false, modelsFetchedAt: 0, modelsLoading: false };

function rig(list: AcpRefreshProfile[], opts: { readThrows?: boolean } = {}) {
	let now = 1_000_000_000;
	const cache = new Map<string, AcpQuotaReading>();
	const reads: [string, boolean | undefined][] = [];
	const models: string[] = [];
	let updates = 0;
	const r = new AcpRefresher({
		profiles: async () => list,
		refreshModels: (id) => { models.push(id); },
		quotas: {
			cached: (id) => cache.get(id),
			read: async (id, force) => {
				reads.push([id, force]);
				if (opts.readThrows) throw new Error("boom");
				const v: AcpQuotaReading = { profileId: id, status: "ok", windows: [], checkedAt: now };
				cache.set(id, v);
				return v;
			},
		},
		updateTools: () => { updates++; if (opts.readThrows) throw new Error("boom"); },
		now: () => now,
	});
	return { r, reads, models, cache, updates: () => updates, advance: (ms: number) => { now += ms; }, at: () => now };
}

test("only counter-bearing providers need automatic quota work; all still refresh models", async () => {
	for (const agent of ["claude", "codex", "agy", "copilot", "opencode", "pi"] as const) {
		const expected = ["claude", "codex", "agy"].includes(agent);
		expect(reportsQuotaWindows(`acp-${agent}`)).toBe(expected);
		const x = rig([{ ...base, agent }]);
		x.r.noteInterest();
		try {
			await x.r.tick();
			expect(x.reads).toEqual(expected ? [["a", true]] : []);
			expect(x.models).toEqual(["a"]);
		} finally { x.r.stop(); }
	}
});

describe("AcpRefresher", () => {
	test("no limit reads until someone asked for limits, and none a day after the last ask", async () => {
		const x = rig([base]);
		await x.r.tick();
		expect(x.reads).toEqual([]);
		x.r.noteInterest();
		await x.r.tick();
		expect(x.reads).toEqual([["a", true]]);
		x.advance(INTEREST_MS);
		x.reads.length = 0;
		await x.r.tick();
		expect(x.reads).toEqual([]);
	});

	test("an account in use is read every couple of minutes, an idle one every half hour", async () => {
		const x = rig([base, { ...base, id: "b" }]);
		x.r.noteInterest();
		await x.r.tick();
		expect(x.reads.map((r) => r[0]).sort()).toEqual(["a", "b"]);
		x.r.noteRun("a", false);
		x.reads.length = 0;
		x.advance(IN_USE_QUOTA_MS);
		await x.r.tick();
		expect(x.reads.map((r) => r[0])).toEqual(["a"]);
		// still running past the in-use window: a running account never goes idle
		x.reads.length = 0;
		x.advance(IN_USE_MS);
		await x.r.tick();
		expect(x.reads.map((r) => r[0]).sort()).toEqual(["a", "b"]);
		expect(x.r.inUse("a")).toBe(true);
		expect(x.r.inUse("b")).toBe(false);
		expect(IDLE_QUOTA_MS).toBeLessThanOrEqual(IN_USE_MS);
	});

	test("a finished run reads its account once, shortly after; repeated ends collapse into one read", async () => {
		const x = rig([base]);
		x.r.noteInterest();
		x.r.noteRun("a", false);
		x.r.noteRun("a", true);
		x.r.noteRun("a", true);
		expect(x.reads).toEqual([]);
		await Bun.sleep(AFTER_RUN_MS + 100);
		expect(x.reads).toEqual([["a", true]]);
		x.r.stop();
	}, AFTER_RUN_MS + 2000);

	test("forget and stop cancel a planned read; an empty profile id is ignored", async () => {
		const x = rig([base]);
		x.r.noteInterest();
		x.r.noteRun("a", true);
		x.r.forget("a");
		x.r.noteRun("", true);
		x.r.noteRun("a", true);
		x.r.stop();
		await Bun.sleep(AFTER_RUN_MS + 100);
		expect(x.reads).toEqual([]);
		await x.r.tick();
		expect(x.reads).toEqual([]);
	}, AFTER_RUN_MS + 2000);

	test("signed-out, switched-off accounts are never read; a failing read does not break the pass", async () => {
		const x = rig([{ ...base, loggedIn: false }, { ...base, id: "off", enabled: false }, { ...base, id: "unknown", loggedIn: null }], { readThrows: true });
		x.r.noteInterest();
		await x.r.tick();
		expect(x.reads).toEqual([["unknown", true]]);
		// a failing tool update does not break the pass either
		expect(x.updates()).toBe(1);
	});

	test("every pass asks for a tool update (the tools throttle it themselves), also with nobody looking at limits", async () => {
		const x = rig([]);
		await Promise.all([x.r.tick(), x.r.tick()]);
		expect(x.updates()).toBe(1);
		await x.r.tick();
		expect(x.updates()).toBe(2);
	});

	test("one stale model list per pass, oldest first; broken, loading, never-read or signed-out accounts are skipped", async () => {
		const x = rig([]);
		const list = [
			{ ...base, id: "new", modelsFetchedAt: x.at() },
			{ ...base, id: "old2", modelsFetchedAt: x.at() - MODELS_MS - 5 },
			{ ...base, id: "old1", modelsFetchedAt: x.at() - MODELS_MS - 10 },
			{ ...base, id: "broken", fault: true, modelsFetchedAt: 1 },
			{ ...base, id: "busy", modelsLoading: true, modelsFetchedAt: 1 },
			{ ...base, id: "never", modelsFetchedAt: null },
			{ ...base, id: "out", loggedIn: false, modelsFetchedAt: 1 },
		];
		const y = new AcpRefresher({ profiles: async () => list, refreshModels: (id) => x.models.push(id), quotas: { cached: () => undefined, read: async () => { throw new Error("x"); } }, now: x.at });
		await y.tick();
		expect(x.models).toEqual(["old1"]);
	});
});

describe("AcpQuotas.listen", () => {
	test("hears a changed reading, not the same one read again", async () => {
		let used = 10;
		let now = 0;
		const q = new AcpQuotas(
			{ command: () => ({ agent: "claude", cwd: "/", cmd: { command: "x", args: [], env: {} } }) },
			{ claude: async () => ({ status: "ok", windows: [{ id: "five_hour", label: "5-hour", usedPercent: used, windowMinutes: 300, resetsAt: null }] }), copilot: async () => ({ status: "unavailable", windows: [] }), opencode: async () => ({ status: "unavailable", windows: [] }), pi: async () => ({ status: "unavailable", windows: [] }), codex: async () => ({ status: "error", windows: [] }), agy: async () => ({ status: "error", windows: [] }) },
			() => now,
		);
		const heard: string[] = [];
		const off = q.listen((id) => heard.push(id));
		q.listen(() => { throw new Error("a broken listener"); });
		await q.read("p");
		expect(heard).toEqual(["p"]);
		now += 60_000;
		await q.read("p", true);
		expect(heard).toEqual(["p"]);
		used = 20;
		now += 60_000;
		await q.read("p", true);
		expect(heard).toEqual(["p", "p"]);
		off();
		used = 30;
		now += 60_000;
		await q.read("p", true);
		expect(heard).toEqual(["p", "p"]);
	});
});
