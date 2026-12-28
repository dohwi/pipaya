import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpProfiles, compactionEnv, DEFAULT_ACP_COMPACTION, type AcpCompaction } from "../src/acp/profiles.ts";
import { isAdminOnlyRoute, isExtensionForbiddenRoute } from "../src/auth-policy.ts";
import { buildApp, type App } from "../src/app.ts";

/** How each agent CLI compacts its own context: saved per CLI, handed to the CLI through its own switches when it starts. */
let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "pipaya-acp-compaction-")); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const settings = (patch: { claude?: Partial<AcpCompaction["claude"]>; codex?: Partial<AcpCompaction["codex"]> } = {}): AcpCompaction => {
	const d = DEFAULT_ACP_COMPACTION();
	return { ...d, claude: { ...d.claude, ...patch.claude }, codex: { ...d.codex, ...patch.codex } };
};

describe("compactionEnv", () => {
	test("defaults leave every CLI's environment as it was", () => {
		const env = { PATH: "/bin", CODEX_CONFIG: "{\"a\":1}" };
		for (const agent of ["claude", "codex", "agy"] as const) expect(compactionEnv(agent, settings(), env)).toEqual(env);
	});

	test("Claude: off sets DISABLE_AUTO_COMPACT and drops a threshold; on with a threshold sets the percent", () => {
		expect(compactionEnv("claude", settings({ claude: { auto: false, thresholdPercent: 70 } }), {})).toEqual({ DISABLE_AUTO_COMPACT: "1" });
		expect(compactionEnv("claude", settings({ claude: { thresholdPercent: 70 } }), {})).toEqual({ CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "70" });
	});

	test("Claude: the switch wins over the server's own environment, whatever its case", () => {
		const inherited = { disable_auto_compact: "1", CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "50", HOME: "/h" };
		expect(compactionEnv("claude", settings(), inherited)).toEqual({ HOME: "/h" });
		expect(compactionEnv("claude", settings({ claude: { thresholdPercent: 80 } }), inherited)).toEqual({ HOME: "/h", CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "80" });
	});

	test("each CLI reads only its own entry", () => {
		const c = settings({ claude: { auto: false }, codex: { tokenLimit: 150_000 } });
		expect(compactionEnv("agy", c, { HOME: "/h" })).toEqual({ HOME: "/h" });
		// an entry a CLI has no switch for (only reachable through a hand-edited row) changes nothing
		expect(compactionEnv("codex", { ...c, codex: { auto: false, thresholdPercent: 50, tokenLimit: null } }, { HOME: "/h" })).toEqual({ HOME: "/h" });
		expect(compactionEnv("claude", c, {}).CODEX_CONFIG).toBeUndefined();
		expect(compactionEnv("codex", c, {}).DISABLE_AUTO_COMPACT).toBeUndefined();
	});

	test("Codex: the token limit joins CODEX_CONFIG, keeping its other keys; unreadable config is replaced", () => {
		const c = settings({ codex: { tokenLimit: 150_000 } });
		expect(JSON.parse(compactionEnv("codex", c, {}).CODEX_CONFIG!)).toEqual({ model_auto_compact_token_limit: 150_000 });
		expect(JSON.parse(compactionEnv("codex", c, { CODEX_CONFIG: "{\"model\":\"x\",\"model_auto_compact_token_limit\":1}" }).CODEX_CONFIG!)).toEqual({ model: "x", model_auto_compact_token_limit: 150_000 });
		for (const bad of ["not json", "[1]", "null", "3"]) expect(JSON.parse(compactionEnv("codex", c, { CODEX_CONFIG: bad }).CODEX_CONFIG!)).toEqual({ model_auto_compact_token_limit: 150_000 });
	});
});

describe("AcpProfiles compaction settings", () => {
	const fresh = () => {
		const db = new Database(":memory:", { strict: true });
		db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE sessions (id TEXT PRIMARY KEY, provider TEXT, model TEXT)");
		const bin = join(dir, `bin-${Math.random().toString(36).slice(2)}`);
		mkdirSync(bin, { recursive: true });
		for (const name of ["claude-agent-acp", "codex-acp", "agy"]) {
			writeFileSync(join(bin, name), "#!/bin/sh\n");
			chmodSync(join(bin, name), 0o755);
		}
		return { db, profiles: new AcpProfiles(db, join(dir, "data"), [bin]) };
	};

	test("unsaved, a broken row, or a row from another shape reads as the defaults", () => {
		const { db, profiles } = fresh();
		expect(profiles.compaction()).toEqual(DEFAULT_ACP_COMPACTION());
		for (const data of ["{", "null", "[]", "3", "{\"claude\":{\"auto\":\"yes\"},\"codex\":{\"tokenLimit\":5}}"]) {
			db.query("INSERT INTO settings (key, data) VALUES ('acp_compaction', $data) ON CONFLICT(key) DO UPDATE SET data = $data").run({ data });
			expect(profiles.compaction()).toEqual(DEFAULT_ACP_COMPACTION());
		}
		// one valid CLI is kept even when another is not
		db.query("UPDATE settings SET data = $data WHERE key = 'acp_compaction'").run({ data: JSON.stringify({ claude: { auto: false, thresholdPercent: null, tokenLimit: null }, codex: { tokenLimit: "x" } }) });
		expect(profiles.compaction()).toEqual(settings({ claude: { auto: false } }));
	});

	test("a save changes only the CLIs and fields it names and is checked as a whole", () => {
		const { profiles } = fresh();
		expect(profiles.setCompaction({ codex: { tokenLimit: 200_000 } })).toEqual(settings({ codex: { tokenLimit: 200_000 } }));
		expect(profiles.setCompaction({ claude: { auto: false } })).toEqual(settings({ claude: { auto: false }, codex: { tokenLimit: 200_000 } }));
		expect(profiles.setCompaction({ claude: { thresholdPercent: 60 } })).toEqual(settings({ claude: { auto: false, thresholdPercent: 60 }, codex: { tokenLimit: 200_000 } }));
		expect(profiles.setCompaction({ claude: undefined, codex: { tokenLimit: null } })).toEqual(settings({ claude: { auto: false, thresholdPercent: 60 } }));
		expect(() => profiles.setCompaction({ claude: { thresholdPercent: 10 } })).toThrow(/invalid compaction/);
		expect(() => profiles.setCompaction({ codex: { tokenLimit: 0 } })).toThrow(/invalid compaction/);
		expect(profiles.compaction()).toEqual(settings({ claude: { auto: false, thresholdPercent: 60 } }));
	});

	test("a setting the CLI has no switch for is refused, and nothing of that save is kept", () => {
		const { profiles } = fresh();
		expect(() => profiles.setCompaction({ claude: { tokenLimit: 100_000 } })).toThrow(/Claude Code has no setting for tokenLimit/);
		expect(() => profiles.setCompaction({ codex: { auto: false } })).toThrow(/Codex has no setting for auto/);
		expect(() => profiles.setCompaction({ codex: { tokenLimit: 100_000, thresholdPercent: 50 } })).toThrow(/thresholdPercent/);
		expect(() => profiles.setCompaction({ claude: { auto: false }, agy: { auto: false } })).toThrow(/Antigravity has no setting for auto/);
		expect(profiles.compaction()).toEqual(DEFAULT_ACP_COMPACTION());
		// the defaults themselves are always accepted (a client that sends a whole entry back)
		expect(profiles.setCompaction({ agy: { auto: true, thresholdPercent: null, tokenLimit: null } })).toEqual(DEFAULT_ACP_COMPACTION());
	});

	test("launch hands the saved settings to the CLI it starts (each CLI only its own)", () => {
		const { profiles } = fresh();
		profiles.set([{ id: "c1", label: "C", agent: "claude", enabled: true }, { id: "x1", label: "X", agent: "codex", enabled: true }, { id: "a1", label: "A", agent: "agy", enabled: true }]);
		expect(profiles.launch("c1").env.DISABLE_AUTO_COMPACT).toBeUndefined();
		profiles.setCompaction({ claude: { auto: false }, codex: { tokenLimit: 120_000 } });
		expect(profiles.launch("c1").env.DISABLE_AUTO_COMPACT).toBe("1");
		expect(profiles.launch("c1").env.CODEX_CONFIG).toBeUndefined();
		expect(JSON.parse(profiles.launch("x1").env.CODEX_CONFIG!)).toEqual({ model_auto_compact_token_limit: 120_000 });
		expect(profiles.launch("a1").env.DISABLE_AUTO_COMPACT).toBeUndefined();
		expect(profiles.launch("a1").env.CODEX_CONFIG).toBeUndefined();
	});
});

describe("PUT /acp/compaction", () => {
	let app: App;
	let base: string;
	const api = async (method: string, path: string, body?: unknown) => {
		const res = await fetch(base + path, { method, headers: { authorization: "Bearer test-token", ...(body !== undefined ? { "content-type": "application/json" } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
		const text = await res.text();
		return { status: res.status, json: text ? JSON.parse(text) : undefined };
	};
	beforeAll(async () => {
		const data = join(dir, "app");
		mkdirSync(join(data, "ws"), { recursive: true });
		app = await buildApp({ host: "0.0.0.0", port: 0, dataDir: data, dbPath: join(data, "db.sqlite"), token: "test-token", workspaceRoot: join(data, "ws"), logLevel: "silent" }, { strictResponses: true, home: join(data, "home"), acpBinDirs: [join(data, "bin")], extensionDirs: [], builtinSkills: false });
		await app.server.listen({ host: "127.0.0.1", port: 0 });
		base = `http://127.0.0.1:${(app.server.server.address() as { port: number }).port}`;
	});
	afterAll(async () => { await app.close(); });

	test("the profile list carries the settings, and a save answers with the list", async () => {
		expect((await api("GET", "/acp/profiles")).json.compaction).toEqual(DEFAULT_ACP_COMPACTION());
		const listed = (await api("GET", "/acp/profiles")).json.agents.map((a: { id: string; compaction: unknown }) => [a.id, a.compaction]);
		expect(listed).toEqual([["claude", { auto: true, percent: true, tokens: false }], ["codex", { auto: false, percent: false, tokens: true }], ["agy", { auto: false, percent: false, tokens: false }], ["copilot", { auto: false, percent: false, tokens: false }], ["opencode", { auto: false, percent: false, tokens: false }], ["pi", { auto: false, percent: false, tokens: false }]]);
		const saved = await api("PUT", "/acp/compaction", { claude: { thresholdPercent: 75 } });
		expect(saved.status).toBe(200);
		expect(saved.json.compaction).toEqual(settings({ claude: { thresholdPercent: 75 } }));
		expect((await api("GET", "/acp/profiles")).json.compaction).toEqual(settings({ claude: { thresholdPercent: 75 } }));
		expect((await api("PUT", "/acp/compaction", {})).json.compaction).toEqual(settings({ claude: { thresholdPercent: 75 } }));
	});

	test("values out of range, unknown CLIs and unknown keys are refused", async () => {
		for (const body of [
			{ claude: { auto: true, thresholdPercent: 96 } },
			{ claude: { auto: true, thresholdPercent: 50.5 } },
			{ claude: { auto: "no" } },
			{ codex: { tokenLimit: 19_999 } },
			{ codex: { tokenLimit: "150000" } },
			{ agy: { auto: false } },
			{ codex: { auto: false } },
			{ other: { auto: false } },
			{ codex: { tokenLimit: null, extra: 1 } },
		]) expect((await api("PUT", "/acp/compaction", body)).status).toBe(400);
	});

	test("only the owner may change it: devices and extensions are refused", () => {
		expect(isAdminOnlyRoute("PUT", "/acp/compaction")).toBe(true);
		expect(isExtensionForbiddenRoute("PUT", "/acp/compaction")).toBe(true);
	});
});
