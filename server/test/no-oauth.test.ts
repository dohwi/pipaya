import { describe, expect, test } from "bun:test";
import { MIGRATIONS, openDb } from "../src/db.ts";
import { SqliteCredentialStore } from "../src/credential-store.ts";
import { builtinProviders, createModelRegistry } from "../src/models.ts";

/** Subscription (OAuth) logins are not supported: only API keys are offered, stored and used. */
describe("API keys only", () => {
	test("built-in providers carry no OAuth login; OAuth-only ones are left out", () => {
		const providers = builtinProviders();
		expect(providers.length).toBeGreaterThan(10);
		for (const p of providers) {
			expect(p.auth.oauth).toBeUndefined();
			expect(p.auth.apiKey).toBeDefined();
		}
		const ids = providers.map((p) => p.id);
		expect(ids).toEqual(expect.arrayContaining(["anthropic", "openai", "google", "openrouter"]));
		expect(ids).not.toContain("openai-codex");
		const registry = createModelRegistry(new SqliteCredentialStore(openDb(":memory:")));
		expect(registry.models.getProviders().some((p) => p.auth.oauth)).toBe(false);
	});

	test("a stored OAuth credential reads as absent, is not listed, and cannot be written", async () => {
		const db = openDb(":memory:");
		const store = new SqliteCredentialStore(db);
		db.query("INSERT INTO credentials (provider_id, data) VALUES ('anthropic', $d)").run({ d: JSON.stringify({ type: "oauth", access: "a", refresh: "r", expires: 1 }) });
		await store.modify("openai", async () => ({ type: "api_key", key: "k" }));
		expect(await store.read("anthropic")).toBeUndefined();
		expect(await store.read("openai")).toEqual({ type: "api_key", key: "k" });
		expect(await store.list()).toEqual([{ providerId: "openai", type: "api_key" }]);
		await expect(store.modify("xai", async () => ({ type: "oauth", access: "a", refresh: "r", expires: 1 }) as never)).rejects.toThrow(/only API keys/);
		expect(db.query("SELECT provider_id FROM credentials WHERE provider_id = 'xai'").get()).toBeNull();
	});

	test("the migration removes stored OAuth credentials and their account emails, and keeps API keys", () => {
		const db = openDb(":memory:");
		db.query("INSERT INTO credentials (provider_id, data) VALUES ('anthropic', $d)").run({ d: JSON.stringify({ type: "oauth", access: "a" }) });
		db.query("INSERT INTO credentials (provider_id, data) VALUES ('openai', $d)").run({ d: JSON.stringify({ type: "api_key", key: "k" }) });
		db.query("INSERT INTO settings (key, data) VALUES ('account_email:anthropic', '\"a@b.c\"')").run();
		db.query("INSERT INTO settings (key, data) VALUES ('default_model', '{}')").run();
		const step = MIGRATIONS.find((m) => typeof m === "string" && m.includes("account_email")) as string;
		expect(step).toBeDefined();
		db.exec(step);
		expect(db.query("SELECT provider_id FROM credentials").all()).toEqual([{ provider_id: "openai" }]);
		expect(db.query("SELECT key FROM settings ORDER BY key").all()).toEqual([{ key: "default_model" }]);
	});
});
