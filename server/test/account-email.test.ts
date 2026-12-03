import { describe, expect, test } from "bun:test";
import { openDb } from "../src/db.ts";
import { AccountEmails, emailFromJwt, lookupEmail } from "../src/account-email.ts";

const jwt = (claims: object) => `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;

describe("account email", () => {
	test("reads the email from a JWT, including OpenAI's profile claim", () => {
		expect(emailFromJwt(jwt({ email: "a@b.com" }))).toBe("a@b.com");
		expect(emailFromJwt(jwt({ "https://api.openai.com/profile": { email: "o@b.com" } }))).toBe("o@b.com");
	});
	test("opaque, malformed or oversized tokens give nothing", () => {
		expect(emailFromJwt("sk-ant-opaque")).toBeUndefined();
		expect(emailFromJwt("a.!!!.c")).toBeUndefined();
		expect(emailFromJwt(jwt({ email: "x".repeat(400) }))).toBeUndefined();
		expect(emailFromJwt(jwt({ email: 5 }))).toBeUndefined();
	});
	test("API keys have no account", async () => {
		expect(await lookupEmail("openai", { type: "api_key", key: "k" })).toBeUndefined();
		expect(await lookupEmail("openai", undefined)).toBeUndefined();
	});
	test("an OAuth credential with a JWT access token yields its email", async () => {
		expect(await lookupEmail("openai", { type: "oauth", access: jwt({ email: "a@b.com" }), refresh: "r", expires: 0 })).toBe("a@b.com");
	});
	test("the persisted email is scoped to its credential and a failed lookup only runs once for that revision", async () => {
		const db = openDb(":memory:");
		const save = (access: string) => {
			const credential = { type: "oauth" as const, access, refresh: "r", expires: 0 };
			db.query("INSERT OR REPLACE INTO credentials VALUES (?, ?)").run("openai", JSON.stringify(credential));
			return credential;
		};
		const old = save(jwt({ email: "a@b.com" }));
		const e = new AccountEmails(db);
		expect(await e.backfill("openai", old)).toBe("a@b.com");
		expect(await new AccountEmails(db).backfill("openai")).toBe("a@b.com");
		save("opaque");
		expect(await e.backfill("openai", old)).toBeUndefined();
		let calls = 0;
		const other = new AccountEmails(db, async () => { calls++; return undefined; });
		expect(await other.backfill("openai")).toBeUndefined();
		expect(await other.backfill("openai")).toBeUndefined();
		expect(calls).toBe(1);
		db.close();
	});

	for (const operation of ["delete", "replace", "delete and re-add"] as const) {
		test(`a late lookup after ${operation} does not return or save the old email`, async () => {
			const db = openDb(":memory:");
			const id = "openai";
			const save = (access: string) => db.query("INSERT OR REPLACE INTO credentials VALUES (?, ?)")
				.run(id, JSON.stringify({ type: "oauth", access, refresh: "r", expires: 0 }));
			save("first");
			const gate = Promise.withResolvers<string>();
			const e = new AccountEmails(db, async (_id, c) => c?.type === "oauth" && c.access === "first" ? gate.promise : "new@example.com");
			const late = e.backfill(id);
			const concurrent = e.backfill(id);
			if (operation === "replace") {
				save("second");
				expect(await e.backfill(id)).toBe("new@example.com");
			} else {
				db.query("DELETE FROM credentials WHERE provider_id = ?").run(id);
				e.clear(id);
				if (operation === "delete and re-add") save("first");
			}
			gate.resolve("stale@example.com");
			expect(await late).toBeUndefined();
			expect(await concurrent).toBeUndefined();
			const saved = JSON.stringify(db.query("SELECT data FROM settings WHERE key = 'account_email:openai'").get());
			expect(saved).not.toContain("stale@example.com");
			if (operation === "replace") expect(saved).toContain("new@example.com");
			db.close();
		});
	}
});
