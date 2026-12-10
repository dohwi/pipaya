import { expect, test } from "bun:test";
import { accountModelsFor, autoModelFor, keepAccount, sameChoice } from "../src/lib/acp-auto";
import { applyDraftPatch } from "../src/lib/store/draft-model";
import type { ModelInfo } from "../src/lib/types";

const m = (id: string, extra: Partial<ModelInfo> = {}) => ({ provider: "acp-agy", id, name: id, configured: true, available: true, ...extra }) as ModelInfo;
const models = [m("*/neon", { acpAuto: true }), m("agy-1"), m("agy-1/neon"), m("agy-2"), m("agy-2/neon"), m("agy-3/neon", { available: false }), m("agy-2/carbon"), { ...m("x"), provider: "proxy" } as ModelInfo];

test("an account's model finds its any-account row; the accounts that offer it come in the server's order", () => {
	expect(autoModelFor(models, { provider: "acp-agy", model: "agy-2/neon" })?.id).toBe("*/neon");
	expect(autoModelFor(models, { provider: "acp-agy", model: "agy-2/carbon" })).toBeUndefined();
	expect(autoModelFor(models, { provider: "acp-agy", model: "agy-2" })).toBeUndefined(); // an account's default
	expect(autoModelFor(models, { provider: "proxy", model: "x" })).toBeUndefined();
	// unusable accounts are no choice
	expect(accountModelsFor(models, { provider: "acp-agy", id: "*/neon" }).map((x) => x.id)).toEqual(["agy-1/neon", "agy-2/neon"]);
});

test("any account, in a chat on an account of that CLI, stays on that account; elsewhere it goes as it is", () => {
	const on2 = { provider: "acp-agy", model: "agy-2/carbon" };
	expect(keepAccount(models, on2, { provider: "acp-agy", model: "*/neon" })).toBe("agy-2/neon");
	// the account does not offer it: the server picks one
	expect(keepAccount(models, { provider: "acp-agy", model: "agy-3/neon" }, { provider: "acp-agy", model: "*/neon" })).toBe("*/neon");
	expect(keepAccount(models, { provider: "proxy", model: "x" }, { provider: "acp-agy", model: "*/neon" })).toBe("*/neon");
	expect(keepAccount(models, undefined, { provider: "acp-agy", model: "*/neon" })).toBe("*/neon");
	expect(keepAccount(models, on2, { provider: "acp-agy", model: "agy-1/neon" })).toBe("agy-1/neon");
});

test("a session made for any account is that choice when it runs the same CLI model", () => {
	expect(sameChoice({ provider: "acp-agy", model: "agy-2/neon" }, { provider: "acp-agy", model: "*/neon" })).toBe(true);
	expect(sameChoice({ provider: "acp-agy", model: "agy-2/carbon" }, { provider: "acp-agy", model: "*/neon" })).toBe(false);
	expect(sameChoice({ provider: "acp-agy", model: "agy-2/neon" }, { provider: "acp-agy", model: "agy-1/neon" })).toBe(false);
});

test("a draft's kept account goes with its model", () => {
	const d = { provider: "acp-agy", model: "agy-1/neon", thinkingLevel: "medium" as const, accountPinned: true };
	expect(applyDraftPatch(d, { thinkingLevel: "high" }, models, null).accountPinned).toBe(true);
	expect(applyDraftPatch(d, { model: "*/neon" }, models, null).accountPinned).toBeUndefined();
	expect(applyDraftPatch(d, { model: "agy-2/neon", accountPinned: true }, models, null).accountPinned).toBe(true);
	expect(applyDraftPatch(d, { accountPinned: false }, models, null).accountPinned).toBeUndefined();
});
