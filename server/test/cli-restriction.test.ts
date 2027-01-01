import { expect, test } from "bun:test";
import { openDb } from "../src/db.ts";
import { SessionStore } from "../src/store.ts";

test("legacy settings never restore an execution grant and disappear with the chat", () => {
	const db = openDb(":memory:");
	try {
		const store = new SessionStore(db);
		const id = "old-chat";
		for (const [value, expected] of [["ask", "ask"], ["deny", "deny"], ["once", "deny"], ["unknown", "deny"]] as const) {
			db.query("INSERT OR REPLACE INTO settings (key, data) VALUES (?, ?)").run(`cli_restriction:${id}`, JSON.stringify(value));
			expect(store.cliRestriction(id)).toBe(expected);
		}
		store.delete(id);
		expect(store.cliRestriction(id)).toBeUndefined();
	} finally { db.close(); }
});
