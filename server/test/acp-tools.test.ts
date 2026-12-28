import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { capsOf, effortFor, levelsOf, mergePerModel, readCatalog } from "../src/acp/catalog.ts";
import { AcpProfiles, agentEnv, AGENT_SPECS } from "../src/acp/profiles.ts";
import { AcpTools, AGY_UPDATE_MS, cleanEnv } from "../src/acp/tools.ts";

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "pipaya-acp-tools-")); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A release server for the Antigravity download: manifest + payload. */
function release(payload: Uint8Array, sha512 = createHash("sha512").update(payload).digest("hex")) {
	const calls: string[] = [];
	const fetcher = (async (url: string | URL) => {
		calls.push(String(url));
		if (String(url).includes("/manifests/")) return Response.json({ version: "9.9.9", url: "https://example.com/cli_linux_x64", sha512 });
		return new Response(payload);
	}) as typeof fetch;
	return { fetcher, calls };
}

describe("AcpTools", () => {
	for (const kind of ["opencode", "pi"] as const) test(`${kind} isolates account directories and inherited provider settings`, () => {
		const env = agentEnv(AGENT_SPECS[kind], dir, {
			PATH: "bin", HOME: "other", USERPROFILE: "other", XDG_DATA_HOME: "other", XDG_CONFIG_HOME: "other",
			OPENCODE_CONFIG: "other", PI_CODING_AGENT_DIR: "other", PI_ACP_PI_COMMAND: "other", OTHER_API_KEY: "other",
		});
		expect(env).toMatchObject({ HOME: dir, USERPROFILE: dir, PATH: "bin" });
		expect(Object.values(env)).not.toContain("other");
	});
	test.skipIf(process.platform === "win32")("downloads Antigravity from its release manifest and checks the SHA-512", async () => {
		const body = new TextEncoder().encode("#!/bin/sh\necho agy\n");
		const { fetcher, calls } = release(body);
		const tools = new AcpTools(join(dir, "ok"), { fetch: fetcher });
		expect(tools.installed("agy")).toBe(false);
		await tools.install("agy");
		expect(tools.installed("agy")).toBe(true);
		expect(readFileSync(tools.agyBinary()!, "utf8")).toContain("echo agy");
		expect(calls[0]).toMatch(/\/manifests\/linux_(amd64|arm64)(_musl)?\.json$|\/manifests\/darwin_/);
		expect(existsSync(join(dir, "ok", "staging"))).toBe(false);
	});

	test("a payload that does not match its checksum is refused and nothing is installed", async () => {
		const { fetcher } = release(new TextEncoder().encode("evil"), "0".repeat(128));
		const tools = new AcpTools(join(dir, "bad"), { fetch: fetcher });
		await expect(tools.install("agy")).rejects.toThrow(/checksum/);
		expect(tools.installed("agy")).toBe(false);
		expect(tools.error("agy")).toMatch(/checksum/);
		expect(tools.installing("agy")).toBe(false);
	});

	test("concurrent installs of one agent share a single run", async () => {
		let manifests = 0;
		const body = new TextEncoder().encode("x");
		const sha512 = createHash("sha512").update(body).digest("hex");
		const fetcher = (async (url: string | URL) => {
			if (String(url).includes("/manifests/")) { manifests++; await Bun.sleep(30); return Response.json({ url: "https://example.com/a", sha512 }); }
			return new Response(body);
		}) as typeof fetch;
		const tools = new AcpTools(join(dir, "once"), { fetch: fetcher });
		const a = tools.install("agy");
		expect(tools.installing("agy")).toBe(true);
		await Promise.all([a, tools.install("agy")]);
		expect(manifests).toBe(1);
	});

	test("a manifest that is not an https download is refused", async () => {
		const fetcher = (async () => Response.json({ url: "http://example.com/a", sha512: "00" })) as unknown as typeof fetch;
		await expect(new AcpTools(join(dir, "http"), { fetch: fetcher }).install("agy")).rejects.toThrow(/malformed/);
	});

	test("JS adapters run on the server's own Bun, and nothing they start inherits BUN_BE_BUN", async () => {
		const tools = new AcpTools(join(dir, "runner"), { bunPath: process.execPath });
		const r = tools.runner();
		expect(r.env).toEqual({ BUN_BE_BUN: "1" });
		expect(r.prefix).toContain("--no-env-file");
		const script = join(dir, "child.cjs");
		// a child spawned without an explicit env, the CommonJS way and the Bun way
		writeFileSync(script, `const { spawnSync } = require("node:child_process"); const sh = ["sh", "-c", "printf %s \\"\${BUN_BE_BUN:-unset}\\""];
process.stdout.write(spawnSync(sh[0], sh.slice(1)).stdout.toString() + "," + Bun.spawnSync(sh).stdout.toString());`);
		const proc = Bun.spawnSync([r.command, ...r.prefix, script], { env: { ...process.env, ...r.env } });
		expect(proc.stdout.toString()).toBe("unset,unset");
		expect(cleanEnv({ PIPAYA_TOKEN: "x", BUN_BE_BUN: "1", HOME: "/h" })).toEqual({ HOME: "/h" });
	});

	test.skipIf(process.platform === "win32")("the installed Antigravity is updated by the server, at most once a day, with its own updater off", async () => {
		const root = join(dir, "update");
		const bin = join(root, "bin");
		mkdirSync(bin, { recursive: true });
		const log = join(root, "calls.log");
		// records each run's arguments and whether agy's own updater was off; slow enough to overlap
		writeFileSync(join(bin, "agy"), `#!/bin/sh\nsleep 0.2\necho "$* $AGY_CLI_DISABLE_AUTO_UPDATE" >> ${JSON.stringify(log)}\n`, { mode: 0o755 });
		const tools = new AcpTools(root);
		const t0 = Date.now();
		const [a, b] = await Promise.all([tools.updateAgy(t0), tools.updateAgy(t0)]);
		expect([a, b]).toEqual([true, true]);
		expect(readFileSync(log, "utf8")).toBe("update true\n");
		// within a day: nothing runs, also for a new server (the stamp is on disk)
		expect(await new AcpTools(root).updateAgy(t0 + AGY_UPDATE_MS - 60_000)).toBe(false);
		expect(await tools.updateAgy(t0 + AGY_UPDATE_MS + 1000)).toBe(true);
		expect(readFileSync(log, "utf8")).toBe("update true\nupdate true\n");
	});

	test("no update runs without a server-installed Antigravity, and a failing one is not retried at once", async () => {
		expect(await new AcpTools(join(dir, "none")).updateAgy()).toBe(false);
		const root = join(dir, "broken");
		mkdirSync(join(root, "bin"), { recursive: true });
		// not executable: the spawn throws
		writeFileSync(join(root, "bin", process.platform === "win32" ? "agy.exe" : "agy"), "");
		const tools = new AcpTools(root);
		expect(await tools.updateAgy()).toBe(false);
		expect(await tools.updateAgy()).toBe(false);
		expect(existsSync(join(root, "agy-update-checked"))).toBe(true);
	});
});

describe("AcpProfiles with server-installed CLIs", () => {
	test.skipIf(!Bun.which("node"))("terminal setup and chat use the same managed binaries, never an incomplete Pi pair", () => {
		const db = new Database(":memory:", { strict: true });
		db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE sessions (id TEXT PRIMARY KEY, provider TEXT, model TEXT)");
		const data = join(dir, "terminal data");
		const profiles = new AcpProfiles(db, data);
		const tools = profiles.tools;
		const put = (...parts: string[]) => {
			const path = join(tools.dir, "node_modules", ...parts);
			mkdirSync(join(path, ".."), { recursive: true });
			writeFileSync(path, "", { mode: 0o755 });
			return path;
		};
		const exe = process.platform === "win32" ? ".exe" : "";
		const platform = process.platform === "win32" ? "windows" : process.platform;
		const adapter = put("pi-acp", "dist", "index.js");
		expect(tools.installed("pi")).toBe(false);
		const cli = put(".bin", `pi${exe}`);
		put("opencode-ai", "bin", "opencode.exe");
		expect(tools.installed("opencode")).toBe(false);
		const native = put(`opencode-${platform}-${process.arch}`, "bin", `opencode${exe}`);
		for (const agent of ["opencode", "pi"] as const) {
			const p = profiles.addPending(agent);
			const v = profiles.view(p);
			expect(v.setup).toMatchObject({ installed: true, manual: true, canInstall: true });
			expect(v.loginCommand).toContain(agent === "pi" ? cli : native);
			expect(profiles.launch(p.id)).toMatchObject(agent === "pi"
				? { command: Bun.which("node"), args: [adapter], env: { PI_ACP_PI_COMMAND: cli } }
				: { command: native, args: ["acp"] });
		}
		db.close();
	});

	test("Copilot login and ACP share one native binary and profile, never inherited credentials", () => {
		const db = new Database(":memory:", { strict: true });
		db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE sessions (id TEXT PRIMARY KEY, provider TEXT, model TEXT)");
		const data = join(dir, "copilot-data");
		const tools = new AcpTools(join(data, "acp-tools"));
		const profiles = new AcpProfiles(db, data, [], tools);
		const binary = join(tools.dir, "node_modules", "@github", `copilot-${process.platform}-${process.arch}`, process.platform === "win32" ? "copilot.exe" : "copilot");
		mkdirSync(join(binary, ".."), { recursive: true });
		writeFileSync(binary, "");
		expect(tools.installed("copilot")).toBe(true);
		profiles.set(["cp1", "cp2"].map(id => ({ id, agent: "copilot" as const, label: id, enabled: true })));
		for (const id of ["cp1", "cp2"]) {
			const home = join(data, "acp-profiles", id);
			const env = { COPILOT_HOME: home, GH_CONFIG_DIR: join(home, "gh") };
			expect(profiles.loginCommand(profiles.get(id)!)).toMatchObject({ command: binary, args: ["--headless", "--no-auto-update", "--stdio"], env });
			expect(profiles.launch(id)).toMatchObject({ command: binary, args: ["--acp", "--stdio"], env });
		}
		const inherited = { COPILOT_GITHUB_TOKEN: "stub", GH_TOKEN: "stub", github_token: "stub", COPILOT_PROVIDER_API_KEY_COMMAND: "stub", GH_HOST: "stub" };
		const clean = agentEnv(AGENT_SPECS.copilot, data, inherited);
		for (const key of Object.keys(inherited)) expect(clean[key]).toBeUndefined();
		db.close();
	});

	test("an installed adapter is started on Bun with the profile's folder; a missing one says it is not installed", () => {
		const db = new Database(":memory:", { strict: true });
		db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE sessions (id TEXT PRIMARY KEY, provider TEXT, model TEXT)");
		const data = join(dir, "data");
		const tools = new AcpTools(join(data, "acp-tools"), { bunPath: "/opt/bun" });
		const profiles = new AcpProfiles(db, data, [], tools);
		profiles.set([{ id: "c1", label: "C", agent: "claude", enabled: true }]);
		const view = profiles.view(profiles.get("c1")!);
		if (!view.setup.installed) expect(() => profiles.launch("c1")).toThrow(/not installed yet/);

		const script = join(data, "acp-tools", "node_modules", "@agentclientprotocol", "claude-agent-acp", "dist", "index.js");
		mkdirSync(join(script, ".."), { recursive: true });
		writeFileSync(script, "");
		const launch = profiles.launch("c1");
		expect(launch.command).toBe("/opt/bun");
		expect(launch.args.slice(-1)).toEqual([script]);
		expect(launch.env.BUN_BE_BUN).toBe("1");
		expect(launch.env.CLAUDE_CONFIG_DIR).toBe(join(data, "acp-profiles", "c1"));
		expect(profiles.loginCommand(profiles.get("c1")!).args.slice(-4)).toEqual(["--cli", "auth", "login", "--claudeai"]);
		expect(profiles.view(profiles.get("c1")!).setup.installed).toBe(true);
	});
});

describe("model lists", () => {
	test("Antigravity keeps only the account tier display name, never a model tier or upgrade URI", () => {
		const read = (tier: unknown) => readCatalog({ _meta: { antigravity: { tier } } });
		expect(read({ name: " Google AI Pro ", id: "pro", upgradeUri: "https://example.org" })).toEqual({ models: [], efforts: [], agyPlan: "Google AI Pro" });
		for (const tier of [true, { id: "pro" }, { name: "" }, { name: "a".repeat(41) }, { name: "a\nb" }, { name: 5 }]) expect(read(tier).agyPlan).toBeUndefined();
	});
	test("models and efforts are read from configOptions, grouped or not, and from the older models field", () => {
		const c = readCatalog({ configOptions: [
			{ id: "model", category: "model", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }, { group: "g", options: [{ value: "big", name: "Big", description: "d" }, { value: "big", name: "dup" }] }] },
			{ id: "reasoning_effort", category: "thought_level", type: "select", options: [{ value: "low" }, { value: "high", name: "High" }] },
			{ id: "mode", category: "mode", type: "select", options: [{ value: "plan" }] },
		] });
		expect(c).toEqual({ modelOption: "model", currentModel: "default", models: [{ value: "default", name: "Default" }, { value: "big", name: "Big", description: "d" }], effortOption: "reasoning_effort", efforts: [{ value: "low", name: "low" }, { value: "high", name: "High" }],
			perModel: { default: { efforts: [{ value: "low", name: "low" }, { value: "high", name: "High" }], fast: false } } });
		const old = readCatalog({ models: { currentModelId: "m1", availableModels: [{ modelId: "m1", name: "One" }, { modelId: "" }, { name: "x" }] } });
		expect(old).toEqual({ modelOption: "set_model", currentModel: "m1", models: [{ value: "m1", name: "One" }], efforts: [], perModel: { m1: { efforts: [], fast: false } } });
		expect(readCatalog({})).toEqual({ models: [], efforts: [] });
		expect(readCatalog(null as never)).toEqual({ models: [], efforts: [] });
	});

	test("the fast switch is read as a boolean or an on/off select, and nothing else counts", () => {
		const base = { id: "model", category: "model", type: "select", currentValue: "m", options: [{ value: "m" }] };
		expect(readCatalog({ configOptions: [base, { id: "fast", category: "speed", type: "boolean", currentValue: false }] }).fastOption).toEqual({ id: "fast", boolean: true });
		expect(readCatalog({ configOptions: [base, { id: "fast-mode", category: "speed", type: "select", options: [{ value: "off" }, { value: "on" }] }] }).fastOption).toEqual({ id: "fast-mode", boolean: false });
		// a speed list that is not a plain switch, or another category, is not a fast mode pipaya can drive
		expect(readCatalog({ configOptions: [base, { id: "tier", category: "speed", type: "select", options: [{ value: "slow" }, { value: "fast" }] }] }).fastOption).toBeUndefined();
		expect(readCatalog({ configOptions: [base, { id: "fast", category: "model_config", type: "boolean" }] }).fastOption).toBeUndefined();
		expect(readCatalog({ configOptions: [base, { id: "fast", category: "speed", type: "boolean" }] }).perModel).toEqual({ m: { efforts: [], fast: true } });
	});

	test("each model keeps its own efforts and speed; an old catalog falls back to the account-wide list", () => {
		const low = [{ value: "low", name: "Low" }], high = [{ value: "high", name: "High" }];
		const c = { fetchedAt: 1, models: [{ value: "a", name: "A" }, { value: "b", name: "B" }], efforts: low, defaultModel: "a", perModel: { a: { efforts: low, fast: false }, b: { efforts: [], fast: true } } };
		expect(capsOf(c, "b")).toEqual({ efforts: [], fast: true, known: true });
		expect(capsOf(c, undefined)).toEqual({ efforts: low, fast: false, known: true }); // the account's entry runs its default model
		expect(capsOf(c, "zz")).toEqual({ efforts: low, fast: false, known: false });
		expect(capsOf({ fetchedAt: 1, models: [], efforts: high }, "a")).toEqual({ efforts: high, fast: false, known: false });
		expect(capsOf(undefined, "a")).toEqual({ efforts: [], fast: false, known: false });
		// a new reading replaces what it saw, keeps the rest that is still listed, and forgets models that are gone
		expect(mergePerModel(c, { models: [{ value: "a", name: "A" }], efforts: high, perModel: { a: { efforts: high, fast: false } } })).toEqual({ a: { efforts: high, fast: false } });
		expect(mergePerModel(c, { models: c.models, efforts: [], perModel: { b: { efforts: high, fast: false } } })).toEqual({ a: { efforts: low, fast: false }, b: { efforts: high, fast: false } });
		expect(mergePerModel(undefined, { models: [], efforts: [] })).toBeUndefined();
	});

	test("pipaya strengths map to the efforts a CLI offers, and nothing else", () => {
		const efforts = ["default", "low", "medium", "high", "xhigh", "max"].map((value) => ({ value, name: value }));
		expect(levelsOf(efforts)).toEqual(["low", "medium", "high", "xhigh", "max"]);
		expect(effortFor("high", efforts)).toBe("high");
		expect(effortFor("off", efforts)).toBeUndefined();
		expect(effortFor("off", [{ value: "none", name: "None" }])).toBe("none");
		expect(effortFor("minimal", efforts)).toBeUndefined();
		expect(effortFor(undefined, efforts)).toBeUndefined();
		expect(levelsOf([])).toEqual([]);
	});

	test("sessions of the one old acp provider move to their CLI's own", () => {
		const db = new Database(":memory:", { strict: true });
		db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE sessions (id TEXT PRIMARY KEY, provider TEXT, model TEXT)");
		db.query("INSERT INTO settings (key, data) VALUES ('acp_profiles', $d)").run({ d: JSON.stringify([{ id: "c1", label: "C", agent: "claude", enabled: true }, { id: "x1", label: "X", agent: "codex", enabled: true }]) });
		const rows: [string, string, string][] = [["s1", "acp", "c1"], ["s2", "acp", "x1"], ["s3", "acp", "gone"], ["s4", "openai", "c1"]];
		for (const [id, p, m] of rows) db.query("INSERT INTO sessions VALUES ($id, $p, $m)").run({ id, p, m });
		new AcpProfiles(db, join(dir, "mig"), [], new AcpTools(join(dir, "mig", "t")));
		expect(db.query("SELECT id, provider FROM sessions ORDER BY id").all()).toEqual([
			{ id: "s1", provider: "acp-claude" }, { id: "s2", provider: "acp-codex" }, { id: "s3", provider: "acp" }, { id: "s4", provider: "openai" },
		]);
	});
});
