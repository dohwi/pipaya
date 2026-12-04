import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { moveProfileData } from "../src/acp/profile-rename.ts";

function db() {
	const d = new Database(":memory:", { strict: true });
	d.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, data TEXT NOT NULL);
		CREATE TABLE sessions (id TEXT PRIMARY KEY, provider TEXT NOT NULL, model TEXT NOT NULL);
		CREATE TABLE acp_sessions (session_id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, acp_session_id TEXT NOT NULL, updated_at INTEGER NOT NULL);
		CREATE TABLE acp_tty_sessions (session_id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, conversation TEXT NOT NULL, updated_at INTEGER NOT NULL);`);
	return d;
}
const put = (d: Database, key: string, v: unknown) => d.query("INSERT INTO settings (key, data) VALUES ($k, $d)").run({ k: key, d: JSON.stringify(v) });
const get = (d: Database, key: string) => {
	const r = d.query("SELECT data FROM settings WHERE key = $k").get({ k: key }) as { data: string } | null;
	return r ? JSON.parse(r.data) : null;
};

describe("moveProfileData", () => {
	test("moves every reference to the id and nothing that only starts like it", () => {
		const d = db();
		const ins = d.query("INSERT INTO sessions (id, provider, model) VALUES ($id, $p, $m)");
		for (const [id, p, m] of <[string, string, string][]>[["s1", "acp-agy", "agy-1"], ["s2", "acp-agy", "agy-1/vendor/neon"], ["s3", "acp-agy", "agy-10"], ["s4", "acp", "agy-1"], ["s5", "openai", "agy-1"], ["s6", "acp-agy", "agy-1x/y"]]) ins.run({ id, p, m });
		d.query("INSERT INTO acp_sessions VALUES ('s1', 'agy-1', 'a', 0), ('s3', 'agy-10', 'b', 0), ('old', 'work', 'stale', 0)").run();
		d.query("INSERT INTO acp_tty_sessions VALUES ('s2', 'agy-1', 'c', 0), ('old2', 'work', 'stale', 0)").run();
		put(d, "acp_tty_started:s2:agy-1", 1);
		put(d, "acp_tty_started:s3:agy-10", 1);
		put(d, "acp_tty_started:x:work", 1);
		put(d, "acp_catalog:agy-1", { models: [1] });
		put(d, "acp_catalog:work", { models: [2] });
		put(d, `endpoint_default:${JSON.stringify(["acp-agy", "agy-1"])}`, { provider: "acp-agy", profile: "agy-1", model: "agy-1/fast" });
		put(d, `endpoint_default:${JSON.stringify(["acp-agy", "agy-10"])}`, { provider: "acp-agy", profile: "agy-10", model: "agy-10" });
		put(d, "default_model", { provider: "acp-agy", model: "agy-1/fast", serviceTier: "x" });
		put(d, "model_roles", { a: { provider: "acp-agy", model: "agy-1" }, b: { provider: "openai", model: "agy-1" } });
		put(d, "delegate_policy", { policy: "allowlist", models: ["acp-agy/agy-1/fast", "acp-agy/agy-10", "openai/agy-1"], maxCalls: 1 });

		moveProfileData(d, { from: "agy-1", to: "work", provider: "acp-agy", legacyProvider: "acp", profiles: [{ id: "work" }] });

		expect(get(d, "acp_profiles")).toEqual([{ id: "work" }]);
		expect(d.query("SELECT id, model FROM sessions ORDER BY id").all()).toEqual([
			{ id: "s1", model: "work" }, { id: "s2", model: "work/vendor/neon" }, { id: "s3", model: "agy-10" },
			{ id: "s4", model: "work" }, { id: "s5", model: "agy-1" }, { id: "s6", model: "agy-1x/y" },
		]);
		// stale rows of an earlier "work" are dropped, the moved ones take their place
		expect(d.query("SELECT session_id, profile_id FROM acp_sessions ORDER BY session_id").all()).toEqual([{ session_id: "s1", profile_id: "work" }, { session_id: "s3", profile_id: "agy-10" }]);
		expect(d.query("SELECT session_id, profile_id FROM acp_tty_sessions").all()).toEqual([{ session_id: "s2", profile_id: "work" }]);
		expect((d.query("SELECT key FROM settings WHERE key GLOB 'acp_tty_started:*' ORDER BY key").all() as { key: string }[]).map((r) => r.key))
			.toEqual(["acp_tty_started:s2:work", "acp_tty_started:s3:agy-10"]);
		expect(get(d, "acp_catalog:agy-1")).toBeNull();
		expect(get(d, "acp_catalog:work")).toEqual({ models: [1] });
		expect(get(d, `endpoint_default:${JSON.stringify(["acp-agy", "agy-1"])}`)).toBeNull();
		expect(get(d, `endpoint_default:${JSON.stringify(["acp-agy", "work"])}`)).toEqual({ provider: "acp-agy", profile: "work", model: "work/fast" });
		expect(get(d, `endpoint_default:${JSON.stringify(["acp-agy", "agy-10"])}`)).toMatchObject({ profile: "agy-10" });
		expect(get(d, "default_model")).toEqual({ provider: "acp-agy", model: "work/fast", serviceTier: "x" });
		expect(get(d, "model_roles")).toEqual({ a: { provider: "acp-agy", model: "work" }, b: { provider: "openai", model: "agy-1" } });
		expect(get(d, "delegate_policy").models).toEqual(["acp-agy/work/fast", "acp-agy/agy-10", "openai/agy-1"]);
	});

	test("a failure leaves everything as it was", () => {
		const d = db();
		d.query("INSERT INTO sessions VALUES ('s1', 'acp-agy', 'agy-1')").run();
		d.exec("DROP TABLE acp_sessions");
		expect(() => moveProfileData(d, { from: "agy-1", to: "work", provider: "acp-agy", legacyProvider: "acp", profiles: [{ id: "work" }] })).toThrow();
		expect(get(d, "acp_profiles")).toBeNull();
		expect((d.query("SELECT model FROM sessions").get() as { model: string }).model).toBe("agy-1");
	});
});
