import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AcpCatalogs, type AcpCatalog, type AcpProbeHealth } from "../src/acp/catalog.ts";

/**
 * A probe reads a throwaway session while a live chat may read the same CLI: whichever finishes last must not overwrite
 * the newer reading. The fake CLI below answers ACP; with `GATE` set it stops before answering `session/new` until the
 * test opens the gate, which makes the race deterministic (no real CLI, no sleeps that decide the outcome).
 */
const FAKE_AGENT = `
case "$*" in *"auth status"*) exit 0;; esac
while IFS= read -r line; do
	id=$(printf '%s' "$line" | sed -n 's/.*"id":\\([0-9]*\\).*/\\1/p')
	case "$line" in
		*'"initialize"'*) printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{}}}\\n' "$id";;
		*'"session/new"'*)
			if [ -n "$GATE" ]; then : > "$GATE/asked"; while [ ! -f "$GATE/go" ]; do sleep 0.05; done; fi
			printf '{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"s1","configOptions":[{"id":"model","name":"Model","category":"model","type":"select","currentValue":"probe-model","options":[{"value":"probe-model","name":"Probe Model"}]},{"id":"effort","name":"Effort","category":"thought_level","type":"select","options":[{"value":"low","name":"Low"}]}]}}\\n' "$id";;
		*'"session/close"'*) printf '{"jsonrpc":"2.0","id":%s,"result":{}}\\n' "$id";;
	esac
done`;

/** The reading a live chat reported: a model the probe's throwaway session does not know. */
const LIVE = { modelOption: "model", models: [{ value: "live-model", name: "Live Model" }], efforts: [], perModel: { "live-model": { efforts: [], fast: false } } };

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
/** The probes below spawn `sh` as the fake CLI; the rest of the file needs no process. */
const noShell = process.platform === "win32";

function setup(opts: { gate?: boolean } = {}) {
	const root = join(import.meta.dir, "../../tmp");
	mkdirSync(root, {recursive:true});
	const dir = mkdtempSync(join(root, "pipaya-acp-catalog-race-"));
	dirs.push(dir);
	const script = join(dir, "fake-agent.sh");
	writeFileSync(script, FAKE_AGENT, { mode: 0o755 });
	const db = new Database(":memory:", { strict: true });
	db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, data TEXT NOT NULL)");
	const catalogs = new AcpCatalogs(db);
	const launch = { command: "sh", args: [script], env: { PATH: process.env.PATH ?? "", GATE: opts.gate ? dir : "" } };
	return { dir, db, catalogs, launch };
}

async function until(fn: () => boolean, ms = 5000) {
	for (let t = 0; t < ms && !fn(); t += 10) await Bun.sleep(10);
	expect(fn()).toBe(true);
}

describe("a probe racing a live session's catalog", () => {
	// `fresh` is both values a live session can pass: either way its reading is newer than a probe already running.
	for (const fresh of [true, false]) test.skipIf(noShell)(`a probe that started first publishes nothing after a live reading (fresh=${fresh})`, async () => {
		const { dir, db, catalogs, launch } = setup({ gate: true });
		const health: AcpProbeHealth[] = [];
		try {
			const run = catalogs.probe("acc", launch, dir, (h) => health.push(h));
			expect(catalogs.probing("acc")).toBe(true);
			await until(() => existsSync(join(dir, "asked")));

			// the live chat reports its own session's models while the probe waits for the CLI
			catalogs.set("acc", LIVE, fresh);
			const live = catalogs.get("acc")!;
			expect(live.models.map((m) => m.value)).toEqual(["live-model"]);
			writeFileSync(join(dir, "go"), "");

			expect(await run).toBeNull();
			expect(health).toEqual([]);
			expect(catalogs.probing("acc")).toBe(false);
			// nothing of the probe (catalog or CLI default) reached the cache
			expect(catalogs.get("acc")).toEqual(live);
			expect(live.models.map((m) => m.value)).toEqual(["live-model"]);
			if (!fresh) {
				expect(live.defaultModel).toBeUndefined();
				expect(live.defaultCheckedAt).toBeUndefined();
			}
		} finally {
			await catalogs.close();
			db.close();
		}
	});

	for (const reset of ["delete", "cancel"] as const) test.skipIf(noShell)(`retiring sessions cannot replace a new login after ${reset}`, async () => {
		const { dir, db, catalogs, launch } = setup({ gate: true });
		try {
			const old = catalogs.bind("acc");
			catalogs[reset]("acc");
			const current = catalogs.bind("acc");
			const run = catalogs.probe("acc", launch, dir);
			await until(() => existsSync(join(dir, "asked")));
			expect(old()).toBe(false);
			if (old()) catalogs.set("acc", LIVE, true);
			expect(current()).toBe(true);
			writeFileSync(join(dir, "go"), "");
			expect((await run)?.defaultModel).toBe("probe-model");
		} finally { await catalogs.close(); db.close(); }
	});

	test.skipIf(noShell)("a probe can still fill a missing default without replacing live choices", async () => {
		const { dir, db, catalogs, launch } = setup({ gate: true });
		try {
			const run = catalogs.probe("acc", launch, dir);
			await until(() => existsSync(join(dir, "asked")));
			const live = catalogs.set("acc", { ...LIVE, currentModel: "live-model", models: [...LIVE.models, {value:"probe-model", name:"Current label"}] });
			writeFileSync(join(dir, "go"), "");
			expect(await run).toMatchObject({ defaultModel: "probe-model", currentModel: "live-model", models: live.models, fetchedAt: live.fetchedAt });
		} finally { await catalogs.close(); db.close(); }
	});

	test.skipIf(noShell)("a probe nobody raced still stores its catalog and reports ok", async () => {
		const { dir, db, catalogs, launch } = setup();
		const health: AcpProbeHealth[] = [];
		try {
			const stored = await catalogs.probe("acc", launch, dir, (h) => health.push(h));
			expect(health).toEqual([{ kind: "ok" }]);
			expect(stored?.models.map((m) => m.value)).toEqual(["probe-model"]);
			const cached = catalogs.get("acc") as AcpCatalog;
			expect(cached.models.map((m) => m.value)).toEqual(["probe-model"]);
			expect(cached.defaultModel).toBe("probe-model");
			expect(typeof cached.defaultCheckedAt).toBe("number");
			expect(catalogs.probing("acc")).toBe(false);
		} finally {
			await catalogs.close();
			db.close();
		}
	});
});

describe("storing a catalog", () => {
	test("one write reads the cache once and still merges per-model caps", () => {
		const { db, catalogs } = setup();
		const big = { value: "big", name: "Big" }, small = { value: "small", name: "Small" };
		const get = spyOn(catalogs, "get");
		try {
			catalogs.set("acc", { modelOption: "model", models: [big, small], efforts: [], currentModel: "big", perModel: { big: { efforts: [], fast: false } } }, true);
			catalogs.set("acc", { models: [big, small], efforts: [], perModel: { small: { efforts: [{ value: "low", name: "Low" }], fast: true } } });
			// the second write must not fetch the cache a second time for the same decision
			expect(get).toHaveBeenCalledTimes(2);
			get.mockRestore();
			const stored = catalogs.get("acc")!;
			expect(stored.perModel).toEqual({ big: { efforts: [], fast: false }, small: { efforts: [{ value: "low", name: "Low" }], fast: true } });
			// a live session keeps the default a probe found, and its `currentModel` stays its own selection
			expect(stored.defaultModel).toBe("big");
			expect(stored.currentModel).toBeUndefined();
		} finally {
			get.mockRestore();
			db.close();
		}
	});
});
