import { describe, expect, test } from "bun:test";
import { MIGRATIONS, openDb } from "../src/db.ts";
import { SqliteCredentialStore } from "../src/credential-store.ts";
import { createModelRegistry } from "../src/models.ts";

/** PI SDK subscription (OAuth) logins are offered next to API keys again (they were dropped for a while, #592). */
describe("PI SDK logins", () => {
	test("built-in providers keep their OAuth logins, OAuth-only ones included", () => {
		const registry = createModelRegistry(new SqliteCredentialStore(openDb(":memory:")));
		const providers = registry.models.getProviders();
		const ids = providers.map((p) => p.id);
		expect(ids).toEqual(expect.arrayContaining(["anthropic", "openai", "openai-codex", "google", "openrouter"]));
		expect(providers.find((p) => p.id === "openai-codex")?.auth.oauth).toBeDefined();
		expect(providers.find((p) => p.id === "anthropic")?.auth.oauth).toBeDefined();
		expect(providers.find((p) => p.id === "anthropic")?.auth.apiKey).toBeDefined();
	});

	test("an OAuth credential is stored, read and listed like an API key", async () => {
		const store = new SqliteCredentialStore(openDb(":memory:"));
		await store.modify("anthropic", async () => ({ type: "oauth", access: "a", refresh: "r", expires: 1 }) as never);
		await store.modify("openai", async () => ({ type: "api_key", key: "k" }));
		expect((await store.read("anthropic"))?.type).toBe("oauth");
		expect([...(await store.list())].sort((a, b) => a.providerId.localeCompare(b.providerId))).toEqual([
			{ providerId: "anthropic", type: "oauth" },
			{ providerId: "openai", type: "api_key" },
		]);
	});

	test("enterprise Copilot rows are not used, listed or newly stored", async () => {
		const db = openDb(":memory:");
		try {
			const id = "github-copilot";
			const store = new SqliteCredentialStore(db);
			const publicLogin = { type: "oauth" as const, access: "a", refresh: "r", expires: 1 };
			const enterprise = { ...publicLogin, enterpriseUrl: "example.test" };
			db.query("INSERT INTO credentials VALUES (?, ?)").run(id, JSON.stringify(enterprise));
			expect(await store.read(id)).toBeUndefined();
			expect(await store.list()).toEqual([]);
			await expect(store.modify(id, async () => enterprise)).rejects.toThrow("not supported");
			await store.modify(id, async () => publicLogin);
			expect(await store.read(id)).toEqual(publicLogin);
		} finally { db.close(); }
	});

	test("an aborted SDK write cannot commit, whether queued or already computing", async () => {
		const db = openDb(":memory:");
		try {
			const id = "openai";
			const store = new SqliteCredentialStore(db);
			const first = Promise.withResolvers<void>();
			const entered = Promise.withResolvers<void>();
			const abort = new AbortController();
			const previous = store.modify(id, async () => { entered.resolve(); await first.promise; return undefined; }, { signal: abort.signal });
			await entered.promise;
			const queued = store.modify(id, async () => { throw new Error("must not start"); }, { signal: abort.signal });
			const logout = store.delete(id);
			abort.abort(new Error("cancelled"));
			first.resolve();
			await expect(previous).rejects.toThrow("cancelled");
			await expect(queued).rejects.toThrow("cancelled");
			await logout;
			expect(await store.read(id)).toBeUndefined();
		} finally { db.close(); }
	});

	test("the old step that deleted OAuth logins no longer deletes anything", () => {
		// a database opened now has run every step: an OAuth login stored afterwards must survive re-running them
		const db = openDb(":memory:");
		db.query("INSERT INTO credentials (provider_id, data) VALUES ('anthropic', $d)").run({ d: JSON.stringify({ type: "oauth", access: "a" }) });
		db.query("INSERT INTO settings (key, data) VALUES ('account_email:anthropic', '\"a@b.c\"')").run();
		for (const step of MIGRATIONS) {
			if (typeof step === "string") expect(step).not.toContain("account_email");
		}
		expect(MIGRATIONS.some((m) => typeof m === "string" && /DELETE FROM credentials/.test(m))).toBe(false);
		expect(db.query("SELECT provider_id FROM credentials").all()).toEqual([{ provider_id: "anthropic" }]);
	});
});
