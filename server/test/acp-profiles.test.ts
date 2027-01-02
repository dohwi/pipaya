import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpFailover } from "../src/acp/failover.ts";
import { AcpProfiles, type AcpProfile } from "../src/acp/profiles.ts";

/**
 * Which account an "auto" model (`*` then `/<model>`) runs on: the first in priority order (settings order) that can run
 * it. A CLI switched on for `distribute` (failover.ts) spreads new chats over the accounts that take part in switching,
 * onto one with free turns, so nothing changes while that switch is off.
 */
const root = mkdtempSync(join(tmpdir(), "pipaya-acp-profiles-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let n = 0;

const profile = (id: string, extra: Partial<AcpProfile> = {}): AcpProfile => ({ id, label: id, agent: "claude", enabled: true, ...extra });

function setup(profiles: AcpProfile[] = []) {
	const dir = join(root, String(n++));
	const bin = join(dir, "bin");
	mkdirSync(bin, { recursive: true });
	// every CLI the accounts name is installed; an empty folder has no status yet, so none is known signed out or broken
	for (const name of ["claude-agent-acp", "codex-acp", "agy"]) writeFileSync(join(bin, name), "#!/bin/sh\n", { mode: 0o755 });
	const db = new Database(":memory:", { strict: true });
	db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE sessions (id TEXT PRIMARY KEY, provider TEXT, model TEXT)");
	const acp = new AcpProfiles(db, join(dir, "data"), [bin]);
	if (profiles.length) expect(acp.set(profiles).map((p) => p.id)).toEqual(profiles.map((p) => p.id));
	return { acp, db };
}

describe("the distribute switch", () => {
	const fresh = () => {
		const db = new Database(":memory:", { strict: true });
		db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, data TEXT NOT NULL)");
		return { db, failover: new AcpFailover(db) };
	};

	test("off unless saved, per CLI, independent of enabled", () => {
		const { failover } = fresh();
		expect(failover.get().claude).toEqual({ enabled: false, onSignedOut: false });
		expect(failover.get().claude.distribute).toBeUndefined();
		// a patch that names only the switch leaves `enabled` where it was
		expect(failover.set({ claude: { distribute: true } }).claude).toEqual({ enabled: false, onSignedOut: false, distribute: true });
		expect(failover.get().claude.distribute).toBe(true);
		expect(failover.get().codex.distribute).toBeUndefined();
		// and one that names only `enabled` keeps the switch
		expect(failover.set({ claude: { enabled: true } }).claude).toEqual({ enabled: true, onSignedOut: false, distribute: true });
		// an explicit false is kept, for the CLI it names only
		expect(failover.set({ codex: { distribute: false } }).codex).toEqual({ enabled: false, onSignedOut: false, distribute: false });
		expect(failover.get().codex.distribute).toBe(false);
		expect(failover.get().agy).toEqual({ enabled: false, onSignedOut: false });
	});

	test("saved, kept across a restart, and a row from before the switch reads as off", () => {
		const { db, failover } = fresh();
		failover.set({ claude: { enabled: true, onSignedOut: true, distribute: true } });
		const saved = (db.query("SELECT data FROM settings WHERE key = 'acp_failover'").get() as { data: string }).data;
		expect(JSON.parse(saved).claude).toEqual({ enabled: true, onSignedOut: true, distribute: true });
		expect(new AcpFailover(db).get().claude.distribute).toBe(true);

		const other = fresh();
		other.db.query("INSERT INTO settings (key, data) VALUES ('acp_failover', $data)")
			.run({ data: JSON.stringify({ claude: { enabled: true, onSignedOut: true }, codex: { enabled: false, onSignedOut: false }, agy: { enabled: false, onSignedOut: false } }) });
		expect(other.failover.get().claude).toEqual({ enabled: true, onSignedOut: true });
		expect(other.failover.get().claude.distribute).toBeUndefined();
		expect(other.failover.set({ claude: { distribute: true } }).claude).toEqual({ enabled: true, onSignedOut: true, distribute: true });
	});
});

describe("pickAccount with distribute off (unchanged)", () => {
	test("the first account in priority order, full or not, one left out of switching only last", async () => {
		const { acp } = setup([profile("c1", { maxConcurrent: 1 }), profile("c2"), profile("c3", { autoSwitch: false })]);
		const held = await acp.acquireTurn("c1");
		try {
			expect(acp.pickAccount("claude", "big")?.id).toBe("c1"); // no turn free, still first
			expect(acp.pickAccount("claude", "big", { distribute: false })?.id).toBe("c1");
			expect(acp.pickAccount("claude", "big", { exclude: "c1" })?.id).toBe("c2");
			expect(acp.pickAccount("claude", "big", { keep: "c3" })?.id).toBe("c3"); // the chat's own account
		} finally {
			held();
		}
		const out = setup([profile("c1", { autoSwitch: false }), profile("c2", { autoSwitch: false })]).acp;
		expect(out.pickAccount("claude", "big")?.id).toBe("c1"); // last resort, as before
	});
});

describe("pickAccount with distribute on", () => {
	test("an all-full pool measures each reservation count once per choice", () => {
		const { acp } = setup([profile("c1", { maxConcurrent: 1 }), profile("c2", { maxConcurrent: 1 })]);
		const seen: string[] = [];
		const pending = (id: string) => { seen.push(id); return id === "c1" ? 3 : 2; };
		expect(acp.pickAccount("claude", "big", { distribute: true, pending })?.id).toBe("c2");
		expect(seen).toEqual(["c1", "c2"]);
	});

	test("a full account is passed over; running, waiting and pending turns all count", async () => {
		const { acp } = setup([profile("c1", { maxConcurrent: 2 }), profile("c2", { maxConcurrent: 2 })]);
		// two turns another session is about to start on c1: full, so the next chat goes to c2
		expect(acp.pickAccount("claude", "big", { distribute: true, pending: (id) => (id === "c1" ? 2 : 0) })?.id).toBe("c2");
		const held = [await acp.acquireTurn("c1"), await acp.acquireTurn("c1")];
		const stop = new AbortController();
		const waiting = acp.acquireTurn("c1", stop.signal).catch(() => undefined);
		try {
			// c1: two turns running and one waiting, one over its limit; c2 has room
			expect(acp.pickAccount("claude", "big", { distribute: true })?.id).toBe("c2");
			held.push(await acp.acquireTurn("c2"));
			// c1 one over, c2 with a turn left
			expect(acp.pickAccount("claude", "big", { distribute: true })?.id).toBe("c2");
			held.push(await acp.acquireTurn("c2"));
			// both full and equally over once a turn pending on c2 counts: the priority order decides
			expect(acp.pickAccount("claude", "big", { distribute: true, pending: (id) => (id === "c2" ? 1 : 0) })?.id).toBe("c1");
		} finally {
			stop.abort();
			await waiting;
			for (const release of held) release();
		}
	});

	test("after every limited account comes an unlimited one, which always has room", async () => {
		const { acp } = setup([profile("c1", { maxConcurrent: 1 }), profile("c2")]);
		expect(acp.pickAccount("claude", "big", { distribute: true })?.id).toBe("c1"); // room on the first
		const held = await acp.acquireTurn("c1");
		try {
			expect(acp.pickAccount("claude", "big", { distribute: true })?.id).toBe("c2"); // c1 full: unlimited never is
		} finally {
			held();
		}
	});

	test("all full: the least over its limit, a tie going to the priority order", () => {
		const { acp } = setup([profile("c1", { maxConcurrent: 2 }), profile("c2", { maxConcurrent: 2 }), profile("c3", { maxConcurrent: 2 })]);
		const pending = (counts: Record<string, number>) => (id: string) => counts[id] ?? 0;
		expect(acp.pickAccount("claude", "big", { distribute: true })?.id).toBe("c1"); // all empty
		expect(acp.pickAccount("claude", "big", { distribute: true, pending: pending({ c1: 2 }) })?.id).toBe("c2");
		expect(acp.pickAccount("claude", "big", { distribute: true, pending: pending({ c1: 2, c2: 2 }) })?.id).toBe("c3");
		expect(acp.pickAccount("claude", "big", { distribute: true, pending: pending({ c1: 2, c2: 2, c3: 2 }) })?.id).toBe("c1");
		expect(acp.pickAccount("claude", "big", { distribute: true, pending: pending({ c1: 3, c2: 2, c3: 4 }) })?.id).toBe("c2");
		expect(acp.pickAccount("claude", "big", { distribute: true, pending: pending({ c1: 3, c2: 4, c3: 4 }) })?.id).toBe("c1");
	});

	test("an account left out of switching is never distributed to; with none left, nothing is picked", async () => {
		const { acp } = setup([profile("c1", { autoSwitch: false }), profile("c2", { autoSwitch: false }), profile("c3", { maxConcurrent: 1 })]);
		expect(acp.pickAccount("claude", "big", { distribute: true })?.id).toBe("c3");
		expect(acp.pickAccount("claude", "big")?.id).toBe("c3"); // taking part in switching still comes first
		// full, but the only candidate: the least over its limit is taken rather than nothing (the accounts left out
		// of switching are not a fallback when distributing)
		const held = await acp.acquireTurn("c3");
		try {
			expect(acp.pickAccount("claude", "big", { distribute: true })?.id).toBe("c3");
		} finally {
			held();
		}
		const out = setup([profile("c1", { autoSwitch: false }), profile("c2", { autoSwitch: false })]).acp;
		expect(out.pickAccount("claude", "big", { distribute: true })).toBeUndefined();
		expect(out.pickAccount("claude", "big", { distribute: true, exclude: "c2" })).toBeUndefined();
		// another CLI's accounts are never candidates
		expect(out.pickAccount("codex", "big", { distribute: true })).toBeUndefined();
	});

	test("the chat's own account keeps winning while it offers the model; exclude still goes before it", async () => {
		const { acp } = setup([profile("c1", { maxConcurrent: 1 }), profile("c2", { maxConcurrent: 1 }), profile("c3", { maxConcurrent: 1 }), { id: "x1", label: "Codex A", agent: "codex", enabled: true }]);
		acp.catalogs.set("c2", { modelOption: "model", models: [{ value: "default", name: "Default" }, { value: "small", name: "Small" }], efforts: [] });
		acp.catalogs.set("c3", { modelOption: "model", models: [{ value: "default", name: "Default" }, { value: "big", name: "Big" }], efforts: [] });
		const held = await acp.acquireTurn("c1");
		try {
			// full, spent or not: keeping the account a chat is on is not distribution's business
			expect(acp.pickAccount("claude", undefined, { distribute: true, keep: "c1" })?.id).toBe("c1");
			expect(acp.pickAccount("claude", "big", { distribute: true, keep: "c1" })?.id).toBe("c1");
			// a kept account that does not offer the model is not kept: c2 has no "big", so c3 (room) is taken
			expect(acp.pickAccount("claude", "big", { distribute: true, keep: "c2" })?.id).toBe("c3");
			// `exclude` wins over every candidate
			expect(acp.pickAccount("claude", "big", { distribute: true, keep: "c2", exclude: "c3" })?.id).toBe("c1");
			// an unknown keep, or one of another CLI, is no keep at all
			expect(acp.pickAccount("claude", "big", { distribute: true, keep: "nope" })?.id).toBe("c3");
			expect(acp.pickAccount("claude", "big", { distribute: true, keep: "x1" })?.agent).toBe("claude");
		} finally {
			held();
		}
	});
});
