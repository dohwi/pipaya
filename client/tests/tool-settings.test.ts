import { modelRows } from "../src/lib/model-mentions";
import { describe, expect, test } from "bun:test";
import type { DelegatePolicy, ModelInfo } from "../src/lib/types";
import { groupTools, roleModelPreview, usableDelegateModel } from "../src/lib/tool-settings";

describe("settings tool groups", () => {
	test("built-ins have a fixed order, regardless of catalog order or checked state", () => {
		const toggleable = ["ext_z", "goal", "sidebar", "ask_user", "mcp_skill", "ext_a", "glob", "schedule", "peer", "delegate", "mcp", "generate_image"];
		const expected = [
			["basic", ["glob"]],
			["collaboration", ["peer", "delegate", "ask_user"]],
			["automation", ["schedule", "goal"]],
			["connections", ["mcp", "mcp_skill", "generate_image"]],
			["app", ["sidebar"]],
			["extensions", ["ext_a", "ext_z"]],
		];
		for (const disabled of [[], ["peer", "ext_a"], toggleable]) {
			const groups = groupTools({ locked: [], toggleable: [...toggleable].reverse(), disabled });
			expect(groups.map(({ id, rows }) => [id, rows.map((r) => r.name)])).toEqual(expected);
			for (const { rows } of groups) {
				for (const { name, on } of rows) expect(on).toBe(!disabled.includes(name));
			}
		}
	});

	test("the basic group contains the locked summary and the file search toggle", () => {
		expect(groupTools({ locked: ["bash", "read", "custom", "read"], toggleable: ["read", "glob", "sidebar", "sidebar"], disabled: ["read", "gone", "glob"] })).toMatchObject([
			{ id: "basic", locked: ["read", "bash", "custom"], rows: [{ name: "glob", on: false }] },
			{ id: "app", locked: [], rows: [{ name: "sidebar", on: true }] },
		]);
	});

	test("a locked-only basic group remains visible and empty groups disappear", () => {
		expect(groupTools({ locked: ["read"], toggleable: [], disabled: [] })).toMatchObject([
			{ id: "basic", locked: ["read"], rows: [] },
		]);
		expect(groupTools({ locked: [], toggleable: [], disabled: [] })).toEqual([]);
	});
});

describe("subagent model previews", () => {
	const model = { provider: "proxy", id: "vendor/flash", name: "Flash", configured: true, available: true } as ModelInfo;
	test("matches the complete provider and id, and waits for the catalog", () => {
		const preview = (ref?: string, ready = true) => roleModelPreview(ref, [model], [], ready);
		expect(preview("proxy/vendor/flash")).toEqual({ name: "Flash", hint: "proxy/vendor/flash", invalid: false });
		expect(preview("local/vendor/flash")).toEqual({ name: "local/vendor/flash", hint: "local/vendor/flash", invalid: true });
		expect(preview("local/vendor/flash", false).invalid).toBe(false);
		expect(preview().invalid).toBe(false);
		expect(preview("flash")).toMatchObject({ name: "flash", invalid: false });
	});
	test("the roles and allowlist reject unusable choices without exposing CLI profile ids", () => {
		for (const patch of [{ available: false }, { configured: false }, { imageGeneration: true }]) {
			expect(roleModelPreview("proxy/vendor/flash", [{ ...model, ...patch }], [], true).invalid).toBe(true);
		}
		expect(usableDelegateModel(model, [{ id: "proxy", name: "Proxy", configured: false, storedCredential: null }])).toBe(false);
		const cli = { ...model, provider: "acp-agy", id: "profile-1/flash" };
		expect(roleModelPreview("acp-agy/profile-1/flash", [cli], [], true)).toEqual({ name: "Flash", hint: "Flash", invalid: true });
		expect(usableDelegateModel({ ...cli, cliDelegate: true }, [])).toBe(true);
	});
});

test("model mentions put favorites first, distinguish duplicate names and reject unavailable models", () => {
	const model = { provider: "api", id: "vendor/flash", name: "Flash", configured: true, available: true } as ModelInfo;
	const models = [model, { ...model, provider: "proxy" }, { ...model, available: false }, { ...model, imageGeneration: true }];
	const rows = (q: string) => modelRows(q, models, [], ["proxy\0vendor/flash"], undefined, true).map(m => m.id);
	expect(modelRows("flash", models, [], [], undefined, true).map(m => m.text)).toEqual(["Flash", "Flash"]);
	expect(rows("flash")).toEqual(["$[proxy/vendor/flash]", "$[api/vendor/flash]"]);
	expect(rows("API")).toEqual(["$[api/vendor/flash]"]);
});

test("unsupported CLI models can be mentioned but never become delegate targets", () => {
	const codex = { provider: "acp-codex", id: "codex-2/gpt-6.3-astra", name: "6.3 Astra", configured: true, available: true } as ModelInfo;
	const copilot = { ...codex, provider: "acp-copilot", id: "copilot-5/auto", name: "Auto", cliDelegate: false };
	const models = [codex, copilot, { ...codex, configured: false }, { ...copilot, available: false }];
	const rows = modelRows("", models, [], ["acp-copilot\0copilot-5/auto"], undefined, true);
	expect(rows.map(r => [r.id, r.badge])).toEqual([
		["$[acp-copilot/copilot-5/auto]", "위임 미지원"],
		["$[acp-codex/codex-2/gpt-6.3-astra]", "위임 미지원"],
	]);
	expect(modelRows("codex", models, [], [], undefined, false).map(r => r.id)).toEqual([rows[1].id]);
	expect(models.some(m => usableDelegateModel(m, []))).toBe(false);
});

test("mentions sort within favorites and regular models by eligibility, provider, model and account", () => {
	const api = { provider: "api", id: "10", name: "Flash 10", configured: true } as ModelInfo;
	const models = [
		{ ...api, provider: "acp-codex", id: "cli/auto" },
		{ ...api, id: "1", name: "Flash 1" },
		{ ...api, provider: "proxy", name: "Alpha" }, api,
		{ ...api, id: "b", name: "Flash 2", account: "Z" },
		{ ...api, id: "c", name: "Flash 2", account: "A" },
		{ ...api, provider: "acp-copilot", id: "cli/auto" },
		{ ...api, id: "fav" },
	];
	const policy: DelegatePolicy = { roles: "any", policy: "allowlist", models: ["api/10", "api/b", "api/c", "proxy/10", "api/fav"], maxConcurrent: 1, maxCalls: 1, maxTurns: 1 };
	const ids = () => modelRows("", models, [], ["acp-copilot\0cli/auto", "api\0fav"], policy, true).map(r => r.id);
	const expected = ["api/fav", "acp-copilot/cli/auto", "api/c", "api/b", "api/10", "proxy/10", "api/1", "acp-codex/cli/auto"].map(ref => `$[${ref}]`);
	expect(ids()).toEqual(expected);
	models.reverse();
	expect(ids()).toEqual(expected);
});

describe("CLI model mentions", () => {
	const provider = "acp-claude";
	const model = { provider, api: "acp", name: "Opus", configured: true, available: true, cliDelegate: true } as ModelInfo;
	const work = { ...model, id: "a/vendor/opus", accountName: "Work", account: "Claude - Work" };
	const personal = { ...model, id: "b/vendor/opus", accountName: "Personal", account: "Claude - Personal" };
	const auto = { ...model, id: "*/vendor/opus", acpAuto: true };
	const models = [work, { ...model, id: "a" }, personal, auto];
	const now = 10000;
	const rows = (query = "", spent: string[] = [], list: ModelInfo[] = models) => modelRows(query, list, [], [`${provider}\0${personal.id}`], undefined, true,
		new Map(spent.map(profileId => [`${provider}\0${profileId}`, { profileId, agent: "claude", status: "ok" as const, windows: [{ label: "Weekly · Opus", usedPercent: 100, windowMinutes: 10080, resetsAt: now + 1 }] }])), now);

	test("one wildcard per CLI value, with searchable, favoritable exact account choices", () => {
		for (const query of ["", "opus", "work", "a/vendor"]) {
			const found = rows(query);
			expect(found).toHaveLength(1);
			expect(found[0]).toMatchObject({ id: "$[acp-claude/*/vendor/opus]", group: "즐겨찾기" });
			expect(found[0]!.accounts?.map(r => r.id)).toEqual(["$[acp-claude/a/vendor/opus]", "$[acp-claude/b/vendor/opus]"]);
		}
		expect(rows("", [], [...models, { ...auto, provider: "acp-agy" }])).toHaveLength(2);
	});

	test("only full accounts disappear; all spent keeps one disabled model", () => {
		const [one] = rows("", ["a"]);
		expect(one!.model?.id).toBe(auto.id);
		expect(one!.accounts?.map(r => r.text)).toEqual(["Personal"]);
		const [none] = rows("", ["a", "b"]);
		expect(none).toMatchObject({ badge: "잔량 없음", disabledReason: "잔량 없음" });
		expect(none!.accounts).toBeUndefined();
	});

	test("disabled favorites follow even reference-only models and return to favorites after reset", () => {
		const regular = { ...model, id: "a/haiku", name: "Haiku" };
		const reference = { ...model, id: "a/sonnet", name: "Sonnet", cliDelegate: false };
		const signedOut = { ...model, id: "c/foo", name: "Other", accountSpent: { reason: "auth" as const, until: now + 1 } };
		const list = [...models, regular, reference, signedOut];
		const unavailable = rows("", ["a", "b"], list);
		expect(unavailable.map(r => [r.text, r.group, r.badge])).toEqual([
			["Haiku", "모델", undefined], ["Sonnet", "모델", "위임 미지원"],
			["Opus", "모델", "잔량 없음"], ["Other", "모델", "로그인 필요"],
		]);
		expect(rows("", [], list)[0]).toMatchObject({ text: "Opus", group: "즐겨찾기" });
	});

	test("respects server cooldowns, including with no wildcard or usage feed", () => {
		const cooling = { ...work, accountSpent: { reason: "limit" as const, until: now + 1 } };
		expect(rows("", [], [cooling, personal])[0]!.model?.id).toBe(personal.id);
		expect(rows("", [], [cooling])[0]!.badge).toBe("잔량 없음");
		expect(rows("", [], [{ ...cooling, accountSpent: { reason: "limit", until: now } }])[0]!.badge).toBeUndefined();
		expect(rows("", [], [work])[0]!.accounts).toBeUndefined();
	});
});
