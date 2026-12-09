import { describe, expect, test } from "bun:test";
import { groupTools } from "../src/lib/tool-settings";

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
