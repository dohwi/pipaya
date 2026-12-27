import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import Fastify from "fastify";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { openDb } from "../src/db.ts";
import { HttpError } from "../src/errors.ts";
import { EventBus } from "../src/events.ts";
import { ExtensionPolicies } from "../src/extensions/policy.ts";
import { ConnectionKeys } from "../src/connection-keys.ts";
import { SqliteCredentialStore } from "../src/credential-store.ts";
import { findSeedSource, importFromStable, inspectSeedSource, pickSeedSource, SEED_MARKER, seedFromStable } from "../src/seed.ts";
import { registerSeedRoutes } from "../src/routes/seed-routes.ts";
import { isAdminOnlyRoute, isExtensionForbiddenRoute } from "../src/auth-policy.ts";
import { makeSerializerCompiler, validatorCompiler } from "../src/typebox-provider.ts";

let root: string;
let stable: string;
let canary: string;

const setting = (db: ReturnType<typeof openDb>, key: string, data: unknown) =>
	db.query("INSERT INTO settings (key, data) VALUES ($k, $d)").run({ k: key, d: JSON.stringify(data) });

function makeStable(): void {
	mkdirSync(stable, { recursive: true });
	const db = openDb(join(stable, "pipaya.db"));
	new ConnectionKeys(db, new SqliteCredentialStore(db));
	setting(db, "default_model", { provider: "x", id: "y" });
	setting(db, "mcp_servers", [{ name: "search" }]);
	setting(db, "device_id", "stable-device");
	setting(db, "approval_mode", "off");
	setting(db, "retention_state", { at: 1 });
	setting(db, "acp_profiles", [
		{ id: "claude-1", label: "Claude", agent: "claude", enabled: true },
		{ id: "codex-1", label: "Codex", agent: "codex", enabled: true, configDir: "/elsewhere/codex" },
		{ id: "agy-1", label: "Pending", agent: "agy", enabled: true, pendingSince: 1 },
		{ id: "agy-2", label: "Never ran", agent: "agy", enabled: true },
	]);
	db.query("INSERT INTO credentials (provider_id, data) VALUES ('openai', $d)").run({ d: JSON.stringify({ type: "api_key", key: "sk-test" }) });
	db.query("INSERT INTO credentials (provider_id, data) VALUES ('anthropic', $d)").run({ d: JSON.stringify({ type: "oauth", refresh: "r" }) });
	db.query("INSERT INTO custom_providers (id, data) VALUES ('local', '{}')").run(stable);
	db.query("INSERT INTO client_settings (key, data, updated_at) VALUES ('extensions', '[\"a\"]', 1)").run(stable);
	db.query("INSERT INTO client_settings (key, data, updated_at) VALUES ('prefDisplay', '{}', 1)").run();
	db.query("INSERT INTO connection_keys (provider_id, id, position, data) VALUES ('openai', 'k2', 1, '{}')").run(stable);
	db.query("INSERT INTO device_tokens (id, name, hash, created_at) VALUES ('d', 'phone', 'h', 1)").run(stable);
	db.query("INSERT INTO sessions (id, title, cwd, provider, model, thinking_level, system_prompt, tools, created_at, updated_at) VALUES ('s1', 't', '/', 'p', 'm', 'off', '', '[]', 1, 1)").run(stable);
	db.close(); // the WAL is left in place, as with a running server
	mkdirSync(join(stable, "acp-profiles", "claude-1"), { recursive: true });
	writeFileSync(join(stable, "acp-profiles", "claude-1", ".credentials.json"), "{}");
	writeFileSync(join(stable, "token"), "stable-admin-token\n");
	mkdirSync(join(stable, "extensions", "guard", "node_modules", "dep"), { recursive: true });
	writeFileSync(join(stable, "extensions", "guard", "index.ts"), "export default () => {};");
	writeFileSync(join(stable, "extensions", "guard", "settings.json"), '{"on":true}');
	writeFileSync(join(stable, "extensions", "guard", "node_modules", "dep", "x.js"), "");
	writeFileSync(join(stable, "extensions", "single.ts"), "export default () => {};");
	symlinkSync(join(stable, "token"), join(stable, "extensions", "guard", "leak"));
	mkdirSync(join(stable, "extension-data", "guard"), { recursive: true });
	writeFileSync(join(stable, "extension-data", "guard", "peer.json"), "{}");
	mkdirSync(join(stable, "locales"), { recursive: true });
	writeFileSync(join(stable, "locales", "fr.json"), "{}");
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "pipaya-seed-"));
	stable = join(root, "stable");
	canary = join(root, "canary");
	mkdirSync(canary, { recursive: true });
	makeStable();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const run = (sources: string | undefined) => seedFromStable({ dataDir: canary, dbPath: join(canary, "pipaya.db"), sources });

/** The seed routes on a bare server, with response schemas enforced like the real one in tests. */
function seedApp(sources: string | undefined) {
	const db = openDb(":memory:");
	const server = Fastify();
	server.setValidatorCompiler(validatorCompiler);
	server.setSerializerCompiler(makeSerializerCompiler(true));
	server.setErrorHandler((error, _req, reply) => {
		if (error instanceof HttpError) return reply.status(error.status).send({ error: { code: error.code, message: error.message } });
		throw error;
	});
	registerSeedRoutes(server, { dataDir: canary, db, bus: new EventBus(db), sources: () => sources });
	return { server, db };
}

/** A folder that exists but holds no server database yet. */
const emptyDir = () => {
	const dir = join(root, "empty");
	mkdirSync(dir, { recursive: true });
	return dir;
};

describe("seedFromStable", () => {
	test("copies configuration, keeps per-server state out", () => {
		const r = run(stable);
		expect(r?.source).toBe(stable);
		const db = openDb(join(canary, "pipaya.db"));
		const keys = (db.query("SELECT key FROM settings ORDER BY key").all() as { key: string }[]).map((k) => k.key);
		expect(keys).toEqual(expect.arrayContaining(["default_model", "mcp_servers", "acp_profiles"]));
		expect(keys).not.toContain("device_id");
		expect(keys).not.toContain("approval_mode");
		expect(keys).not.toContain("retention_state");
		expect(db.query("SELECT provider_id FROM credentials").all()).toEqual([{ provider_id: "openai" }]);
		expect(r?.skippedOAuth).toEqual(["anthropic"]);
		expect(db.query("SELECT COUNT(*) AS n FROM custom_providers").get()).toEqual({ n: 1 });
		expect(db.query("SELECT key FROM client_settings").all()).toEqual([{ key: "extensions" }]);
		expect(db.query("SELECT COUNT(*) AS n FROM connection_keys").get()).toEqual({ n: 1 });
		expect(db.query("SELECT COUNT(*) AS n FROM device_tokens").get()).toEqual({ n: 0 });
		expect(db.query("SELECT COUNT(*) AS n FROM sessions").get()).toEqual({ n: 0 });
		db.close();
		expect(existsSync(join(canary, "token"))).toBe(false);
	});

	test("overwriting the tool list clears local Off and never imports per-chat restrictions", () => {
		const src = openDb(join(stable, "pipaya.db"));
		setting(src, "disabled_tools", []);
		setting(src, "cli_restriction:other", "ask");
		src.close();
		const db = openDb(join(canary, "pipaya.db"));
		try {
			setting(db, "approval_mode", "off");
			setting(db, "disabled_tools", ["ask_user"]);
			setting(db, "cli_restriction:mine", "deny");
			const value = (key: string) => db.query("SELECT data FROM settings WHERE key = ?").get(key);
			importFromStable({ dataDir: canary, db, sources: stable, mode: "merge" });
			expect(value("approval_mode")).toEqual({ data: JSON.stringify("off") });
			importFromStable({ dataDir: canary, db, sources: stable, mode: "overwrite" });
			expect(value("approval_mode")).toBeNull();
			expect(value("disabled_tools")).toEqual({ data: "[]" });
			expect(value("cli_restriction:other")).toBeNull();
			expect(value("cli_restriction:mine")).toEqual({ data: JSON.stringify("deny") });
		} finally { db.close(); }
	});

	test("agent CLI accounts point at the stable login folders; pending ones are left out", () => {
		run(stable);
		const db = openDb(join(canary, "pipaya.db"));
		const row = db.query("SELECT data FROM settings WHERE key = 'acp_profiles'").get() as { data: string };
		db.close();
		const list = JSON.parse(row.data) as { id: string; configDir?: string }[];
		expect(list.map((p) => p.id)).toEqual(["claude-1", "codex-1", "agy-2"]);
		expect(list[0]?.configDir).toBe(join(stable, "acp-profiles", "claude-1"));
		expect(list[1]?.configDir).toBe("/elsewhere/codex");
		expect(list[2]?.configDir).toBeUndefined(); // no login folder yet: the canary signs in on its own
	});

	test("copying extensions preserves exclusions but never grants replacement rights", () => {
		const src = openDb(join(stable, "pipaya.db"));
		new ExtensionPolicies(src).write({ disabled: new Set(["single"]), providers: new Map([["tool:read", "single"]]) });
		src.close();
		const dst = openDb(join(canary, "pipaya.db"));
		try {
			new ExtensionPolicies(dst).write({ disabled: new Set(["existing"]), providers: new Map() });
			importFromStable({ dataDir: canary, db: dst, sources: stable, mode: "overwrite" });
			const row = dst.query("SELECT data FROM extension_execution WHERE id = 1").get() as { data: string };
			expect(JSON.parse(row.data)).toEqual({ disabled: ["existing", "single"], providers: [] });
		} finally { dst.close(); }
	});

	test("invalid execution data skips extension files, not the rest of an import", () => {
		const src = openDb(join(stable, "pipaya.db"));
		src.exec("INSERT INTO extension_execution(id,data) VALUES (1, 'broken')");
		src.close();
		const result = run(stable);
		expect(result?.settings).toBeGreaterThan(0);
		expect(result?.errors).toContain("Skipped extensions: invalid local execution policy");
		expect(result?.extensions).toEqual([]);
	});

	test("extensions come with their settings, minus dependencies, symlinks and their per-server data", () => {
		const r = run(stable);
		expect(r?.extensions.sort()).toEqual(["guard", "single.ts"]);
		expect(readFileSync(join(canary, "extensions", "guard", "settings.json"), "utf8")).toBe('{"on":true}');
		expect(existsSync(join(canary, "extensions", "guard", "node_modules"))).toBe(false);
		expect(existsSync(join(canary, "extensions", "guard", "leak"))).toBe(false);
		expect(existsSync(join(canary, "extensions", "single.ts"))).toBe(true);
		expect(existsSync(join(canary, "extension-data"))).toBe(false);
		expect(existsSync(join(canary, "locales", "fr.json"))).toBe(true);
	});

	test("runs once: the marker stops a second import", () => {
		expect(run(stable)).toBeDefined();
		expect(existsSync(join(canary, SEED_MARKER))).toBe(true);
		expect(run(stable)).toBeUndefined();
	});

	test("what the canary already has is kept", () => {
		const db = openDb(join(canary, "pipaya.db"));
		setting(db, "default_model", { provider: "mine", id: "m" });
		setting(db, "acp_profiles", [{ id: "codex-9", label: "Mine", agent: "codex", enabled: true }]);
		db.close();
		mkdirSync(join(canary, "extensions", "guard"), { recursive: true });
		writeFileSync(join(canary, "extensions", "guard", "settings.json"), '{"on":false}');
		const r = run(stable);
		expect(r?.extensions).toEqual(["single.ts"]);
		const after = openDb(join(canary, "pipaya.db"));
		expect(JSON.parse((after.query("SELECT data FROM settings WHERE key = 'default_model'").get() as { data: string }).data)).toEqual({ provider: "mine", id: "m" });
		expect(JSON.parse((after.query("SELECT data FROM settings WHERE key = 'acp_profiles'").get() as { data: string }).data)[0].id).toBe("codex-9");
		expect(after.query("SELECT COUNT(*) AS n FROM settings WHERE key = 'mcp_servers'").get()).toEqual({ n: 1 });
		after.close();
		expect(readFileSync(join(canary, "extensions", "guard", "settings.json"), "utf8")).toBe('{"on":false}');
	});

	test("no source, a missing one, or itself: nothing happens", () => {
		expect(run(undefined)).toBeUndefined();
		expect(run("")).toBeUndefined();
		expect(run(join(root, "nope"))).toBeUndefined();
		expect(seedFromStable({ dataDir: stable, dbPath: join(stable, "pipaya.db"), sources: stable })).toBeUndefined();
		expect(existsSync(join(canary, SEED_MARKER))).toBe(false);
	});

	test("the first candidate with a database wins", () => {
		expect(pickSeedSource([join(root, "nope"), "", stable].join(delimiter), canary)).toBe(stable);
		expect(pickSeedSource(canary, canary)).toBeUndefined();
	});

	test("a stable server that is running (open handle, WAL) is read consistently", () => {
		const live = openDb(join(stable, "pipaya.db"));
		live.query("UPDATE settings SET data = '\"live\"' WHERE key = 'mcp_servers'").run(stable);
		try {
			run(stable);
		} finally {
			live.close();
		}
		const db = openDb(join(canary, "pipaya.db"));
		expect((db.query("SELECT data FROM settings WHERE key = 'mcp_servers'").get() as { data: string }).data).toBe('"live"');
		db.close();
	});

	test("inspectSeedSource previews counts, skipped OAuth and lastImportedAt without modifying anything", () => {
		expect(inspectSeedSource({ dataDir: canary, sources: undefined })).toEqual({ available: false, reason: "unset" });
		const preview = inspectSeedSource({ dataDir: canary, sources: stable });
		expect(preview.available).toBe(true);
		expect(preview.source).toBe(stable);
		expect(preview.counts).toEqual({ settings: 2, credentials: 1, customProviders: 1, extensions: 2, sharedLogins: 3 });
		expect(preview.skippedOAuth).toEqual(["anthropic"]);
		expect(preview.lastImportedAt).toBeNull();
		expect(existsSync(join(canary, "pipaya.db"))).toBe(false);
	});

	test("importFromStable overwrite creates pre-import backup and preserves excluded data and sessions", () => {
		const db = openDb(join(canary, "pipaya.db"));
		setting(db, "default_model", { provider: "mine", id: "m" });
		setting(db, "device_id", "canary-device");
		setting(db, "retention_state", { at: 99 });
		setting(db, "acp_profiles", [{ id: "codex-9", label: "Mine", agent: "codex", enabled: true }]);
		db.query("INSERT INTO credentials (provider_id, data) VALUES ('anthropic', $d)").run({ d: JSON.stringify({ type: "oauth", refresh: "canary-oauth" }) });
		db.query("INSERT INTO device_tokens (id, name, hash, created_at) VALUES ('cd1', 'canary-phone', 'ch', 1)").run();
		db.query("INSERT INTO sessions (id, title, cwd, provider, model, thinking_level, system_prompt, tools, created_at, updated_at) VALUES ('canary-s1', 'keep', '/', 'p', 'm', 'off', '', '[]', 1, 1)").run();
		writeFileSync(join(canary, "token"), "canary-admin-token\n");
		mkdirSync(join(canary, "extensions", "guard"), { recursive: true });
		writeFileSync(join(canary, "extensions", "guard", "settings.json"), '{"on":false}');
		mkdirSync(join(canary, "extension-data", "guard"), { recursive: true });
		writeFileSync(join(canary, "extension-data", "guard", "peer.json"), '{"mine":1}');

		try {
			const r = importFromStable({ dataDir: canary, db, sources: stable, mode: "overwrite" });
			expect(r.extensions.sort()).toEqual(["guard", "single.ts"]);
			expect(r.skippedOAuth).toEqual(["anthropic"]);
			expect(r.backupPath).toBeString();
			expect(existsSync(join(r.backupPath!, "pipaya.db"))).toBe(true);
			expect(readFileSync(join(r.backupPath!, "extensions", "guard", "settings.json"), "utf8")).toBe('{"on":false}');
			// Verify backed-up DB has the pre-import value.
			const bdb = openDb(join(r.backupPath!, "pipaya.db"));
			expect(JSON.parse((bdb.query("SELECT data FROM settings WHERE key = 'default_model'").get() as { data: string }).data)).toEqual({ provider: "mine", id: "m" });
			bdb.close();

			// Overwritten settings and extensions match stable.
			expect(JSON.parse((db.query("SELECT data FROM settings WHERE key = 'default_model'").get() as { data: string }).data)).toEqual({ provider: "x", id: "y" });
			expect(JSON.parse((db.query("SELECT data FROM settings WHERE key = 'acp_profiles'").get() as { data: string }).data)[0].id).toBe("claude-1");
			expect(readFileSync(join(canary, "extensions", "guard", "settings.json"), "utf8")).toBe('{"on":true}');

			// Excluded rows and per-server state must remain untouched.
			expect(JSON.parse((db.query("SELECT data FROM settings WHERE key = 'device_id'").get() as { data: string }).data)).toBe("canary-device");
			expect(JSON.parse((db.query("SELECT data FROM settings WHERE key = 'retention_state'").get() as { data: string }).data)).toEqual({ at: 99 });
			expect(JSON.parse((db.query("SELECT data FROM credentials WHERE provider_id = 'anthropic'").get() as { data: string }).data)).toEqual({ type: "oauth", refresh: "canary-oauth" });
			expect(db.query("SELECT id FROM device_tokens").all()).toEqual([{ id: "cd1" }]);
			expect(db.query("SELECT id FROM sessions").all()).toEqual([{ id: "canary-s1" }]);
			expect(readFileSync(join(canary, "token"), "utf8")).toBe("canary-admin-token\n");
			expect(readFileSync(join(canary, "extension-data", "guard", "peer.json"), "utf8")).toBe('{"mine":1}');
		} finally {
			db.close();
		}

		const after = inspectSeedSource({ dataDir: canary, sources: stable });
		expect(after.lastImportedAt).toBeString();
	});

	test("importFromStable respects include flags", () => {
		const db = openDb(join(canary, "pipaya.db"));
		try {
			const r = importFromStable({
				dataDir: canary,
				db,
				sources: stable,
				mode: "merge",
				include: { settings: true, credentials: false, extensions: false, sharedLogins: false },
			});
			expect(r.settings).toBe(2);
			expect(r.credentials).toBe(0);
			expect(r.extensions).toEqual([]);
			expect(db.query("SELECT COUNT(*) AS n FROM credentials").get()).toEqual({ n: 0 });
			expect(db.query("SELECT 1 FROM settings WHERE key = 'acp_profiles'").get()).toBeNull();
			expect(existsSync(join(canary, "extensions"))).toBe(false);
		} finally {
			db.close();
		}
	});

	test("/server/import-stable is admin-only and forbidden to extensions", () => {
		expect(isAdminOnlyRoute("GET", "/server/import-stable")).toBe(true);
		expect(isAdminOnlyRoute("POST", "/server/import-stable")).toBe(true);
		expect(isExtensionForbiddenRoute("GET", "/server/import-stable")).toBe(true);
		expect(isExtensionForbiddenRoute("POST", "/server/import-stable")).toBe(true);
	});

	test("an unusable source reports its cause: unset, missing folder, missing database, or this same folder", () => {
		const empty = emptyDir();
		const reason = (sources: string | undefined) => inspectSeedSource({ dataDir: canary, sources }).reason;
		expect(reason(undefined)).toBe("unset");
		expect(reason("")).toBe("unset");
		expect(reason(join(root, "nope"))).toBe("missing_folder");
		expect(reason(empty)).toBe("missing_db");
		expect(reason(canary)).toBe("same_dir");
		// The preview of an unavailable source never carries a path.
		expect(inspectSeedSource({ dataDir: canary, sources: join(root, "nope") }).source).toBeUndefined();
		// A working candidate anywhere in the list still wins.
		expect(reason(stable)).toBeUndefined();
	});

	test("the most specific cause wins when several candidates fail", () => {
		const empty = emptyDir();
		const list = [join(root, "nope"), canary, empty].join(delimiter);
		expect(findSeedSource(list, canary).reason).toBe("missing_db");
		expect(findSeedSource([join(root, "nope"), canary].join(delimiter), canary).reason).toBe("same_dir");
		expect(findSeedSource(join(root, "nope"), canary).reason).toBe("missing_folder");
		expect(findSeedSource(stable, canary)).toEqual({ source: stable });
	});

	test("importFromStable names the cause in its error instead of a path", () => {
		const db = openDb(":memory:");
		try {
			for (const [sources, hint] of [
				[undefined, "PIPAYA_SEED_FROM"],
				[join(root, "nope"), "does not exist"],
				[emptyDir(), "pipaya.db"],
				[canary, "own data folder"],
			] as const) {
				let message = "";
				try {
					importFromStable({ dataDir: canary, db, sources });
				} catch (e) {
					message = (e as Error).message;
				}
				expect(message).toContain(hint);
				expect(message).not.toContain(root);
			}
		} finally {
			db.close();
		}
	});

	test("GET /server/import-stable returns each cause in a validated response, without a path", async () => {
		for (const [sources, expected] of [
			[undefined, "unset"],
			[join(root, "nope"), "missing_folder"],
			[emptyDir(), "missing_db"],
			[canary, "same_dir"],
		] as const) {
			const { server, db } = seedApp(sources);
			try {
				const res = await server.inject({ method: "GET", url: "/server/import-stable" });
				expect(res.statusCode).toBe(200);
				expect(res.json()).toEqual({ available: false, reason: expected });
				expect(res.body).not.toContain(root);
			} finally {
				await server.close();
				db.close();
			}
		}
	});

	test("POST /server/import-stable explains which cause failed the 404, and imports a good source", async () => {
		for (const [sources, hint] of [
			[undefined, "PIPAYA_SEED_FROM"],
			[join(root, "nope"), "does not exist"],
			[emptyDir(), "pipaya.db"],
			[canary, "own data folder"],
		] as const) {
			const { server, db } = seedApp(sources);
			try {
				const res = await server.inject({ method: "POST", url: "/server/import-stable", payload: {} });
				expect(res.statusCode).toBe(404);
				const body = res.json() as { error: { code: string; message: string } };
				expect(body.error.code).toBe("not_found");
				expect(body.error.message).toContain(hint);
				expect(body.error.message).not.toContain(root);
			} finally {
				await server.close();
				db.close();
			}
		}

		const { server, db } = seedApp(stable);
		try {
			const preview = await server.inject({ method: "GET", url: "/server/import-stable" });
			expect(preview.json()).toMatchObject({ available: true, source: stable, counts: { settings: 2, credentials: 1 } });
			const imported = await server.inject({ method: "POST", url: "/server/import-stable", payload: { mode: "merge" } });
			expect(imported.statusCode).toBe(200);
			expect(imported.json()).toMatchObject({ source: stable, settings: 3, credentials: 1, restartRecommended: true });
			expect(db.query("SELECT COUNT(*) AS n FROM settings WHERE key = 'default_model'").get()).toEqual({ n: 1 });
		} finally {
			await server.close();
			db.close();
		}
	});
});
