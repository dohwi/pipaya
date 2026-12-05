import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpQuotas, epochMs, parseAgyUsage, parseClaudeUsage, parseCodexRateLimits, readAgyQuota, readClaudeQuota, readCodexQuota, type AcpQuotaCommand, type AcpQuotaWindow } from "../src/acp/quota.ts";

const root = mkdtempSync(join(tmpdir(), "pipaya-acp-quota-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
/** A fake CLI: a Bun script run with this server's Bun. */
const script = (body: string): AcpQuotaCommand => {
	const file = join(root, `cli-${n++}.ts`);
	writeFileSync(file, body);
	return { command: process.execPath, args: [file], env: { PATH: process.env.PATH ?? "" } };
};

describe("epochMs", () => {
	test("reads ISO, epoch seconds and milliseconds; the Unix epoch and junk are no time", () => {
		expect(epochMs("2026-12-05T18:12:22Z")).toBe(Date.parse("2026-12-05T18:12:22Z"));
		expect(epochMs(1_796_494_342)).toBe(1_796_494_342_000);
		expect(epochMs(1_796_494_342_000)).toBe(1_796_494_342_000);
		for (const v of ["1970-01-01T00:00:00Z", 0, -5, "", "soon", null, undefined, false, {}]) expect(epochMs(v)).toBeNull();
	});
});

describe("parseClaudeUsage", () => {
	test("maps the plan windows and per-model weekly ones; a null window or utilization is skipped, never 0", () => {
		const r = parseClaudeUsage({
			subscription_type: "Max",
			rate_limits_available: true,
			rate_limits: {
				five_hour: { utilization: 12.5, resets_at: "2026-12-05T18:00:00Z" },
				seven_day: { utilization: 140, resets_at: null },
				seven_day_opus: null,
				seven_day_sonnet: { utilization: null, resets_at: "2026-12-09T00:00:00Z" },
				model_scoped: [{ display_name: "Fable", utilization: 0, resets_at: null }, { display_name: "", utilization: 5 }],
			},
		});
		expect(r.status).toBe("ok");
		expect(r.plan).toBe("max");
		expect(r.windows.map((w) => [w.id, w.usedPercent, w.windowMinutes])).toEqual([["five_hour", 12.5, 300], ["seven_day", 100, 10_080], ["model_0", 0, 10_080]]);
		expect(r.windows[0]!.resetsAt).toBe(Date.parse("2026-12-05T18:00:00Z"));
		expect(r.windows[2]!.label).toBe("Weekly · Fable");
	});
	test("an API key or an unknown shape has no plan limits", () => {
		expect(parseClaudeUsage({ rate_limits_available: false, rate_limits: null, subscription_type: null }).status).toBe("unavailable");
		for (const v of [null, undefined, 0, "", [], { rate_limits_available: true }]) expect(parseClaudeUsage(v)).toEqual({ status: "unavailable", windows: [] });
	});
});

describe("parseCodexRateLimits", () => {
	test("primary and secondary windows, extra metered limits grouped by name", () => {
		const r = parseCodexRateLimits({
			rateLimits: { limitId: "codex", planType: "plus", primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: 1_796_494_342 }, secondary: { usedPercent: 37, windowDurationMins: 10_080, resetsAt: null } },
			rateLimitsByLimitId: {
				codex: { primary: { usedPercent: 99, windowDurationMins: 300 } },
				images: { limitName: "GPT Image", primary: { usedPercent: 50, windowDurationMins: 1440, resetsAt: null }, secondary: null },
			},
		});
		expect(r.plan).toBe("plus");
		expect(r.windows.map((w) => [w.id, w.label, w.group, w.usedPercent])).toEqual([
			["primary", "5-hour", undefined, 0],
			["secondary", "Weekly", undefined, 37],
			["images:primary", "1-day", "GPT Image", 50],
		]);
		expect(r.windows[0]!.resetsAt).toBe(1_796_494_342_000);
	});
	test("no windows: unavailable", () => {
		expect(parseCodexRateLimits({ rateLimits: { primary: null, secondary: null }, rateLimitsByLimitId: null }).status).toBe("unavailable");
		expect(parseCodexRateLimits(undefined).status).toBe("unavailable");
	});
});

const AGY_DOC = {
	status: "SUCCESS",
	command: {
		name: "usage",
		data: {
			groups: [
				{ name: "Gemini Models", buckets: [{ id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.9965, reset_time: "2026-12-12T13:12:22Z" }, { id: "gemini-5h", window: "5h", remaining_fraction: 0, reset_time: "2026-12-05T18:12:22Z" }] },
				{ name: "Claude and GPT models", buckets: [{ id: "3p-5h", window: "5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" }, { id: "bad", remaining_fraction: 1.5 }, { id: "str", remaining_fraction: "0.25", window: "daily", name: "Daily" }] },
			],
		},
	},
};

describe("parseAgyUsage", () => {
	test("remaining fractions become used percentages per group; out-of-range buckets are dropped", () => {
		const r = parseAgyUsage(AGY_DOC);
		expect(r.status).toBe("ok");
		expect(r.windows.map((w) => [w.id, w.group, w.usedPercent, w.windowMinutes, w.label])).toEqual([
			["gemini-weekly", "Gemini Models", 0.3, 10_080, "Weekly"],
			["gemini-5h", "Gemini Models", 100, 300, "5-hour"],
			["3p-5h", "Claude and GPT models", 0, 300, "5-hour"],
			["str", "Claude and GPT models", 75, null, "Daily"],
		]);
		expect(r.windows[2]!.resetsAt).toBeNull();
	});
	test("no groups: unavailable", () => {
		for (const v of [{}, { command: { data: { groups: [] } } }, null, "x"]) expect(parseAgyUsage(v).status).toBe("unavailable");
	});
});

describe("reading from the CLI", () => {
	test("Claude: answers the get_usage control request; init and other lines are ignored", async () => {
		const cmd = script(`
			for await (const line of console) {
				const m = JSON.parse(line);
				if (m.request?.subtype === "initialize") console.log(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: {} } }));
				if (m.request?.subtype === "get_usage") {
					console.log("not json");
					console.log(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: { subscription_type: "pro", rate_limits_available: m.request.skip_behaviors === true, rate_limits: { five_hour: { utilization: 40, resets_at: null } } } } }));
				}
			}`);
		const r = await readClaudeQuota(cmd, root);
		expect(r).toEqual({ status: "ok", plan: "pro", windows: [{ id: "five_hour", label: "5-hour", usedPercent: 40, windowMinutes: 300, resetsAt: null }] });
	});
	test("Claude: a CLI that never answers times out as an error and is killed", async () => {
		const cmd = script(`setInterval(() => {}, 1000);`);
		const started = Date.now();
		const r = await readClaudeQuota(cmd, root, 300);
		expect(r.status).toBe("error");
		expect(r.error).toContain("did not answer");
		expect(Date.now() - started).toBeLessThan(5000);
	});
	test("Codex: an auth error from app-server is reported as auth, with tokens masked", async () => {
		const cmd = script(`
			for await (const line of console) {
				const m = JSON.parse(line);
				if (m.id === 1) console.log(JSON.stringify({ id: 1, result: {} }));
				if (m.method === "account/rateLimits/read") console.log(JSON.stringify({ id: 2, error: { code: -32600, message: "codex account authentication required (Bearer abcdefghijklmnop)" } }));
			}`);
		const r = await readCodexQuota(cmd, root);
		expect(r.status).toBe("auth");
		expect(r.error).not.toContain("abcdefghijklmnop");
	});
	test("Codex: the rate limits result is parsed", async () => {
		const cmd = script(`
			for await (const line of console) {
				const m = JSON.parse(line);
				if (m.id === 2) console.log(JSON.stringify({ id: 2, result: { rateLimits: { primary: { usedPercent: 3, windowDurationMins: 300, resetsAt: null } } } }));
			}`);
		expect((await readCodexQuota(cmd, root)).windows[0]?.usedPercent).toBe(3);
	});
	test("Codex: a crash before answering is an error carrying its stderr", async () => {
		const r = await readCodexQuota(script(`console.error("boom: sandbox"); process.exit(3);`), root);
		expect(r).toEqual({ status: "error", error: "boom: sandbox", windows: [] });
	});
	test("Antigravity: one JSON document; a sign-in error exits non-zero", async () => {
		expect((await readAgyQuota(script(`console.log(${JSON.stringify(JSON.stringify(AGY_DOC))});`), root)).windows).toHaveLength(4);
		const out = await readAgyQuota(script(`console.error("Error: Please sign in to view account usage."); process.exit(1);`), root);
		expect(out.status).toBe("auth");
	});
	test("a binary that cannot start rejects (AcpQuotas turns that into an error reading, below)", async () => {
		await expect(readAgyQuota({ command: join(root, "missing-binary"), args: [], env: {} }, root)).rejects.toThrow();
	});
});

describe("AcpQuotas", () => {
	type Out = { status: "ok"; windows: AcpQuotaWindow[] };
	const ok: Out = { status: "ok", windows: [] };
	const setup = (reader: () => Promise<Out>) => {
		let now = 1_000_000;
		let calls = 0;
		const q = new AcpQuotas(
			{ command: (id) => (id === "missing" ? { error: "error", message: "not installed" } : { agent: "agy", cwd: root, cmd: { command: "x", args: [], env: {} } }) },
			{ claude: reader, codex: reader, agy: async () => { calls++; return reader(); } },
			() => now,
		);
		return { q, tick: (ms: number) => { now += ms; }, calls: () => calls };
	};

	test("caches a reading; concurrent asks share one CLI run; refresh honours a short floor", async () => {
		let release!: () => void;
		const gate = new Promise<void>((r) => { release = r; });
		const t = setup(async () => { await gate; return ok; });
		const a = t.q.read("p");
		const b = t.q.read("p");
		release();
		expect(await a).toBe(await b);
		expect(t.calls()).toBe(1);
		await t.q.read("p");
		await t.q.read("p", true); // pressed twice in a row: still the same reading
		expect(t.calls()).toBe(1);
		t.tick(11_000);
		await t.q.read("p", true);
		expect(t.calls()).toBe(2);
		t.tick(4 * 60_000);
		await t.q.read("p");
		expect(t.calls()).toBe(2);
		t.tick(61_000);
		await t.q.read("p");
		expect(t.calls()).toBe(3);
	});
	test("a reader that throws or rejects becomes an error reading, retried sooner than a good one", async () => {
		let fail = true;
		const t = setup(async () => { if (fail) throw new Error("spawn failed: token=abcdefghijk"); return ok; });
		const r = await t.q.read("p");
		expect(r.status).toBe("error");
		expect(r.error).not.toContain("abcdefghijk");
		fail = false;
		t.tick(31_000);
		expect((await t.q.read("p")).status).toBe("ok");
	});
	test("readStale answers the old reading at once and refreshes it behind; with none yet it waits", async () => {
		let n = 0;
		const t = setup(async (): Promise<Out> => ({ status: "ok", windows: [{ id: "w", label: "5-hour", usedPercent: ++n, windowMinutes: 300, resetsAt: null }] }));
		expect((await t.q.readStale("p")).windows[0]!.usedPercent).toBe(1);
		t.tick(6 * 60_000);
		expect((await t.q.readStale("p")).windows[0]!.usedPercent).toBe(1); // stale, while a new read runs
		await Bun.sleep(0);
		expect(t.q.cached("p")!.windows[0]!.usedPercent).toBe(2);
		expect((await t.q.readStale("p")).windows[0]!.usedPercent).toBe(2);
		expect(t.calls()).toBe(2); // still fresh: no third run
	});
	test("at most three CLIs run at once; the rest wait their turn", async () => {
		let running = 0;
		let peak = 0;
		const t = setup(async () => {
			running++;
			peak = Math.max(peak, running);
			await Bun.sleep(5);
			running--;
			return ok;
		});
		const all = await Promise.all(["a", "b", "c", "d", "e", "f", "g"].map((id) => t.q.read(id)));
		expect(all.every((r) => r.status === "ok")).toBe(true);
		expect(peak).toBe(3);
	});
	test("a profile without a CLI reports why; forget drops the reading and an in-flight run", async () => {
		const t = setup(async () => ok);
		expect(await t.q.read("missing")).toMatchObject({ status: "error", error: "not installed", windows: [] });
		await t.q.read("p");
		t.q.forget("p");
		expect(t.q.cached("p")).toBeUndefined();
		let release!: () => void;
		const slow = setup(async () => { await new Promise<void>((r) => { release = r; }); return ok; });
		const run = slow.q.read("p");
		slow.q.forget("p"); // deleted mid-flight: the late answer is not cached
		release();
		await run;
		expect(slow.q.cached("p")).toBeUndefined();
	});
});
