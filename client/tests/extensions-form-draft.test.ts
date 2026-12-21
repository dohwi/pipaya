import { describe, expect, test } from "bun:test";
import { clientDraftKey, ExtensionDrafts, serverDraftKey } from "../src/lib/extensions/form-draft";
import { PageSettings } from "../src/lib/extensions/page-settings";
import type { ExtensionSaveResult, StoredExtensionSettings } from "../src/lib/extensions/settings-store";

const ext = { name: "example", settingsId: "example" };
const key = serverDraftKey("selected", ext);
const off = { mode: "basic", notify: false };
const on = { mode: "basic", notify: true };

describe("extension settings drafts", () => {
	test("fields and JSON belong to the selected server, kind and exact page, not just the settings id", () => {
		const drafts = new ExtensionDrafts();
		const keys = [key, serverDraftKey("open", ext), serverDraftKey("selected", { ...ext, name: "example/other" }),
			serverDraftKey("selected", { ...ext, settingsId: "other" }), clientDraftKey("selected", ext.name),
			clientDraftKey("open", ext.name), clientDraftKey("selected", "other")];
		keys.forEach((k, i) => drafts.edit(k, { fields: { i }, json: `edit ${i}` }));
		keys.forEach((k, i) => expect(drafts.get(k)).toEqual({ fields: { i }, json: `edit ${i}` }));
	});

	test("an untouched form follows live values; an edit survives until the saved value catches up", () => {
		const drafts = new ExtensionDrafts();
		const shown = (saved: typeof on) => drafts.get(key)?.fields ?? saved;
		expect(shown(on)).toEqual(on);
		drafts.edit(key, { fields: off });
		drafts.followSaved(key, shown(on), on);
		expect(shown(on)).toEqual(off);
		drafts.followSaved(key, shown(off), off);
		expect(drafts.get(key)).toBeUndefined();
		expect(shown(on)).toEqual(on);
	});

	test("a failed save leaves both drafts; success drops even a normalized or masked value and raw JSON", () => {
		const drafts = new ExtensionDrafts();
		drafts.edit(key, { fields: off, json: "" });
		const saved = drafts.onSaved(key);
		expect(drafts.get(key)).toEqual({ fields: off, json: "" });
		saved();
		expect(drafts.get(key)).toBeUndefined();
		const raw = clientDraftKey("selected", "raw");
		drafts.edit(raw, { json: "{}" });
		drafts.onSaved(raw)();
		expect(drafts.get(raw)).toBeUndefined();
	});

	test("edits to one editor do not keep the other editor's submitted value alive", () => {
		const drafts = new ExtensionDrafts();
		drafts.edit(key, { fields: off, json: "{}" });
		const first = drafts.onSaved(key);
		drafts.edit(key, { fields: on });
		first();
		expect(drafts.get(key)?.json).toBeUndefined();
		expect(drafts.get(key)?.fields).toEqual(on);
		const second = drafts.onSaved(key);
		drafts.edit(key, { json: "new" });
		second();
		expect(drafts.get(key)?.fields).toBeUndefined();
		expect(drafts.get(key)?.json).toBe("new");
	});

	test("a late save cannot clear another page or an edit made since submission", () => {
		const drafts = new ExtensionDrafts();
		const other = serverDraftKey("other", ext);
		drafts.edit(key, { fields: off });
		const saved = drafts.onSaved(key);
		drafts.edit(other, { fields: off });
		drafts.edit(key, { fields: on, json: "unfinished" });
		saved();
		expect(drafts.get(other)?.fields).toEqual(off);
		expect(drafts.get(key)).toEqual({ fields: on, json: "unfinished" });
	});
});

type Read = { settings: Record<string, StoredExtensionSettings> };
const row = (updatedAt: number) => ({ updatedAt, value: { n: updatedAt } });

describe("server page settings", () => {
	test("an older GET cannot replace a newer read or revive a removed setting", async () => {
		const first = Promise.withResolvers<Read>();
		const reads = [first.promise, Promise.resolve({ settings: { a: row(2) } })];
		const page = new PageSettings("a", { extensionSettings: () => reads.shift()!, saveExtensionSettings: async () => { throw Error(); } });
		const stale = page.load();
		await page.load();
		first.resolve({ settings: { a: row(1), b: row(1) } });
		await stale;
		expect(page.get("a")).toEqual(row(2));
		expect(page.get("b")).toBeUndefined();
	});

	test("a GET started before a save keeps the write and still updates unrelated extensions", async () => {
		const read = Promise.withResolvers<Read>();
		const page = new PageSettings("a", { extensionSettings: () => read.promise, saveExtensionSettings: async () => ({ ...row(3), applied: true }) });
		const pending = page.load();
		await page.save("a", { n: 3 }, ["n"]);
		read.resolve({ settings: { a: row(1), b: row(2) } });
		await pending;
		expect(page.get("a")?.value).toEqual(row(3).value);
		expect(page.get("b")).toEqual(row(2));
	});

	test("a delayed PUT cannot resurrect a row deleted by a later GET", async () => {
		const write = Promise.withResolvers<ExtensionSaveResult>();
		const reads: Read[] = [{ settings: { a: row(1) } }, { settings: {} }];
		const page = new PageSettings("a", {
			extensionSettings: async () => reads.shift()!, saveExtensionSettings: () => write.promise,
		});
		await page.load();
		const pending = page.save("a", { n: 2 }, ["n"]);
		await page.load();
		write.resolve({ ...row(2), applied: true });
		await pending;
		expect(page.get("a")).toBeUndefined();
		await page.save("a", { n: 2 }, ["n"]);
		expect(page.get("a")?.value).toEqual(row(2).value);
	});

	test("a late PUT stays on its original server and cannot overwrite a newer live read", async () => {
		const write = Promise.withResolvers<ExtensionSaveResult>();
		const page = (id: string, n: number) => new PageSettings(id, {
			extensionSettings: async () => ({ settings: { a: row(n) } }), saveExtensionSettings: () => write.promise,
		});
		const a = page("a", 3), b = page("b", 1);
		const pending = a.save("a", { n: 2 }, ["n"]);
		await Promise.all([a.load(), b.load()]);
		write.resolve({ ...row(2), applied: true });
		await pending;
		expect(a.get("a")).toEqual(row(3));
		expect(b.get("a")).toEqual(row(1));
	});
});
