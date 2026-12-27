import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import Fastify from "fastify";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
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
	setting(db, "events_pruned_through", 54321);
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

/** A real 1×1 PNG, the same bytes tool-icons.test.ts uses. */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
/** The automatic item icons of a data folder: an MCP server, a built-in tool and a client extension. */
const SEED_ICONS = ["icons/mcp/search.png", "icons/tools/bash.png", "icons/client/paper.png"];
const iconFiles = (data: string | Buffer) => Object.fromEntries(SEED_ICONS.map((p) => [p, data]));

/** Writes files below `base`, creating their folders. */
function put(base: string, files: Record<string, string | Buffer>): void {
	for (const [path, data] of Object.entries(files)) {
		mkdirSync(dirname(join(base, path)), { recursive: true });
		writeFileSync(join(base, path), data);
	}
}

describe("seedFromStable", () => {
	test("copies configuration, keeps per-server state out", () => {
		const r = run(stable);
		expect(r?.source).toBe(stable);
		const db = openDb(join(canary, "pipaya.db"));
		const keys = (db.query("SELECT key FROM settings ORDER BY key").all() as { key: string }[]).map((k) => k.key);
		expect(keys).toEqual(expect.arrayContaining(["default_model", "mcp_servers", "acp_profiles"]));
		expect(keys).not.toContain("events_pruned_through");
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

	test("automatic item icons come with the first seed, once; a manual merge repairs only the missing ones", () => {
		put(stable, iconFiles(PNG));
		expect(run(stable)?.icons).toEqual({ copied: 3, skipped: 0, errors: 0 });
		for (const path of SEED_ICONS) expect(readFileSync(join(canary, path))).toEqual(PNG);
		// The marker stops the automatic import, so a file deleted afterwards stays gone until a manual import.
		rmSync(join(canary, "icons", "mcp", "search.png"));
		expect(run(stable)).toBeUndefined();
		expect(existsSync(join(canary, "icons", "mcp", "search.png"))).toBe(false);
		// A manual merge adds the missing icon and keeps the canary's own artwork.
		put(canary, { "icons/tools/bash.png": "mine" });
		const db = openDb(join(canary, "pipaya.db"));
		try {
			expect(importFromStable({ dataDir: canary, db, sources: stable, mode: "merge" }).icons).toEqual({ copied: 1, skipped: 2, errors: 0 });
		} finally { db.close(); }
		expect(readFileSync(join(canary, "icons", "mcp", "search.png"))).toEqual(PNG);
		expect(readFileSync(join(canary, "icons", "tools", "bash.png"), "utf8")).toBe("mine");
	});

	test("overwrite backs the canary's icons up at the same paths, replaces them and deletes nothing", () => {
		put(stable, { "icons/tools/bash.png": PNG });
		put(canary, { "icons/tools/bash.png": "mine", "icons/client/mine.png": "keep" });
		const db = openDb(join(canary, "pipaya.db"));
		try {
			const r = importFromStable({ dataDir: canary, db, sources: stable, mode: "overwrite" });
			expect(r.icons).toEqual({ copied: 1, skipped: 0, errors: 0 });
			expect(readFileSync(join(r.backupPath!, "icons", "tools", "bash.png"), "utf8")).toBe("mine");
		} finally { db.close(); }
		expect(readFileSync(join(canary, "icons", "tools", "bash.png"))).toEqual(PNG);
		expect(readFileSync(join(canary, "icons", "client", "mine.png"), "utf8")).toBe("keep");
	});

	test.skipIf(process.platform === "win32")("an unusable icon is counted and skipped without stopping the import or following a link", () => {
		put(stable, { "icons/tools/bash.png": PNG, "icons/tools/read.png": "invalid", "icons/tools/grep.png": Buffer.alloc(65537) });
		symlinkSync(join(stable, "icons/tools/bash.png"), join(stable, "icons/tools/edit.png"));
		const r = run(stable);
		expect(r?.icons.copied).toBe(1);
		expect(r?.icons.errors).toBe(3);
		expect(r?.settings).toBeGreaterThan(0); // the rest of the import still runs
		expect(readFileSync(join(canary, "icons/tools/bash.png"))).toEqual(PNG);
		expect(existsSync(join(canary, "icons/tools/read.png"))).toBe(false);
		expect(existsSync(join(canary, "icons/tools/grep.png"))).toBe(false);
		expect(existsSync(join(canary, "icons/tools/edit.png"))).toBe(false);
		// A link in the canary's own folder is never written through either.
		const outside = join(root, "outside.png");
		writeFileSync(outside, "keep me");
		rmSync(join(canary, "icons"), { recursive: true, force: true });
		mkdirSync(join(canary, "icons", "tools"), { recursive: true });
		symlinkSync(outside, join(canary, "icons", "tools", "bash.png"));
		const db = openDb(join(canary, "pipaya.db"));
		try {
			importFromStable({ dataDir: canary, db, sources: stable, mode: "overwrite" });
		} finally { db.close(); }
		expect(readFileSync(outside, "utf8")).toBe("keep me");
	});

	test.skipIf(process.platform === "win32")("linked icon directories never redirect reads, writes or backups", () => {
		put(stable, { "icons/mcp/search.png": PNG, "icons/tools/bash.png": PNG });
		put(root, { "outside/paper.png": PNG });
		symlinkSync(join(root, "outside"), join(stable, "icons/client"));
		mkdirSync(join(canary, "icons"));
		symlinkSync(join(root, "outside"), join(canary, "icons/mcp"));
		expect(run(stable)?.icons).toEqual({ copied: 1, skipped: 0, errors: 2 });
		expect(existsSync(join(root, "outside/search.png"))).toBe(false);
		symlinkSync(join(root, "outside"), join(canary, "backup"));
		const db = openDb(join(canary, "pipaya.db"));
		try {
			expect(() => importFromStable({ dataDir: canary, db, sources: stable, mode: "overwrite" })).toThrow("Unsafe import directory");
		} finally { db.close(); }
	});

	test("truncated PNGs and failed backups leave the original artwork intact", () => {
		put(stable, { "icons/mcp/search.png": PNG.subarray(0, -12), "icons/tools/bash.png": PNG });
		put(canary, { "icons/mcp/search.png": "mine", "icons/tools/bash.png": Buffer.alloc(65537) });
		const db = openDb(join(canary, "pipaya.db"));
		try {
			const r = importFromStable({ dataDir: canary, db, sources: stable, mode: "overwrite" });
			expect(r.icons).toEqual({ copied: 0, skipped: 0, errors: 2 });
			expect(readFileSync(join(canary, "icons/mcp/search.png"), "utf8")).toBe("mine");
			expect(readFileSync(join(canary, "icons/tools/bash.png"))).toHaveLength(65537);
		} finally { db.close(); }
	});

	test("include.settings false leaves the canary without item icons", () => {
		put(stable, iconFiles(PNG));
		expect(inspectSeedSource({ dataDir: canary, sources: stable }).counts?.icons).toBe(3);
		const db = openDb(join(canary, "pipaya.db"));
		try {
			expect(importFromStable({ dataDir: canary, db, sources: stable, include: { settings: false } }).icons).toEqual({ copied: 0, skipped: 0, errors: 0 });
		} finally { db.close(); }
		expect(existsSync(join(canary, "icons"))).toBe(false);
	});

	test("model icons come along, and the canary's own uploads survive an overwrite", () => {
		const srcDb = openDb(join(stable, "pipaya.db"));
		srcDb.query("INSERT INTO model_icons (id, mime, data, created_at) VALUES ('from-stable', 'image/png', 'a', 1)").run();
		srcDb.close();
		const db = openDb(join(canary, "pipaya.db"));
		db.query("INSERT INTO model_icons (id, mime, data, created_at) VALUES ('mine', 'image/png', 'b', 2)").run();
		try {
			importFromStable({ dataDir: canary, db, sources: stable, mode: "overwrite" });
			expect(db.query("SELECT id, data FROM model_icons ORDER BY id").all()).toEqual([{ id: "from-stable", data: "a" }, { id: "mine", data: "b" }]);
		} finally { db.close(); }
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
		expect(preview.counts).toEqual({ settings: 2, credentials: 1, customProviders: 1, extensions: 2, sharedLogins: 3, icons: 0 });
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

	test("GET and POST /server/import-stable carry the icon counts through the response schemas", async () => {
		put(stable, iconFiles(PNG));
		const { server, db } = seedApp(stable);
		try {
			const preview = (await server.inject({ method: "GET", url: "/server/import-stable" })).json();
			expect(preview.counts.icons).toBe(3);
			const imported = await server.inject({ method: "POST", url: "/server/import-stable", payload: { mode: "merge" } });
			expect(imported.statusCode).toBe(200);
			expect(imported.json().icons).toEqual({ copied: 3, skipped: 0, errors: 0 });
		} finally {
			await server.close();
			db.close();
		}
	});
});
