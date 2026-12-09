import { describe, expect, test } from "bun:test";
import { toolSummary } from "../src/lib/tools";
import { acpToolLocations, formatAcpArgs, formatKvArgs, parseGrepOutput, parseLsOutput, parseReadOutput, toolEdits, tryPrettyJson } from "../src/lib/tool-view";

describe("parseGrepOutput", () => {
	test("handles empty, No matches and (no matches)", () => {
		expect(parseGrepOutput("")).toEqual({ groups: [], moreNote: "", empty: true });
		expect(parseGrepOutput("No matches")).toEqual({ groups: [], moreNote: "", empty: true });
		expect(parseGrepOutput("(no matches)")).toEqual({ groups: [], moreNote: "", empty: true });
	});

	test("groups path:line:text matches by file and extracts trailing more notes", () => {
		const out = "src/a.ts:10:const x = 1;\nsrc/a.ts:24:return x;\nsrc/b.ts:3:import { x } from './a';\n[12 more matches omitted]\n[warning: partial results (permission denied)]";
		expect(parseGrepOutput(out)).toEqual({
			groups: [
				{
					path: "src/a.ts",
					hits: [
						{ line: 10, text: "const x = 1;" },
						{ line: 24, text: "return x;" },
					],
				},
				{
					path: "src/b.ts",
					hits: [{ line: 3, text: "import { x } from './a';" }],
				},
			],
			moreNote: "12 more matches omitted · warning: partial results (permission denied)",
			empty: false,
		});
	});

	test("handles context lines (-C) and files-only (-l) output", () => {
		const ctxOut = "src/a.ts-9-before\nsrc/a.ts:10:match\n--\nsrc/b.ts:2:hit";
		expect(parseGrepOutput(ctxOut)).toEqual({
			groups: [
				{
					path: "src/a.ts",
					hits: [
						{ line: 9, text: "before" },
						{ line: 10, text: "match" },
					],
				},
				{ path: "src/b.ts", hits: [{ line: 2, text: "hit" }] },
			],
			moreNote: "",
			empty: false,
		});

		expect(parseGrepOutput("src/a.ts\nsrc/b.ts")).toEqual({
			groups: [
				{ path: "src/a.ts", hits: [] },
				{ path: "src/b.ts", hits: [] },
			],
			moreNote: "",
			empty: false,
		});
	});

	test("falls back cleanly for lines without path:line prefix", () => {
		const parsed = parseGrepOutput("plain match line");
		expect(parsed.empty).toBe(false);
		expect(parsed.groups).toEqual([{ path: "", hits: [{ line: null, text: "plain match line" }] }]);
	});
});

describe("parseLsOutput", () => {
	test("handles empty and (empty)", () => {
		expect(parseLsOutput("")).toEqual({ entries: [], moreNote: "", empty: true });
		expect(parseLsOutput("(empty)")).toEqual({ entries: [], moreNote: "", empty: true });
	});

	test("distinguishes directories, joins basePath, and extracts trailing omitted note", () => {
		expect(parseLsOutput("src/\nREADME.md\npackage.json\n[5 more entries omitted]", "client/")).toEqual({
			entries: [
				{ name: "src", fullPath: "client/src", isDir: true },
				{ name: "README.md", fullPath: "client/README.md", isDir: false },
				{ name: "package.json", fullPath: "client/package.json", isDir: false },
			],
			moreNote: "5 more entries omitted",
			empty: false,
		});
		expect(parseLsOutput("a.ts", ".")).toEqual({
			entries: [{ name: "a.ts", fullPath: "a.ts", isDir: false }],
			moreNote: "",
			empty: false,
		});
	});
});

describe("parseReadOutput", () => {
	test("returns null for empty and meta notices", () => {
		expect(parseReadOutput("")).toBeNull();
		expect(parseReadOutput("(empty file)")).toBeNull();
		expect(parseReadOutput("(file has 10 lines; offset 20 is past EOF)")).toBeNull();
	});

	test("strips server numbered-line prefixes and keeps actual line numbers", () => {
		const out = "  10│const a = 1;\n  11│const b = 2;\n[5 more lines; continue with offset=12]";
		expect(parseReadOutput(out, 1)).toEqual({
			code: "const a = 1;\nconst b = 2;",
			lines: [
				{ lineNo: 10, text: "const a = 1;" },
				{ lineNo: 11, text: "const b = 2;" },
			],
			moreNote: "5 more lines; continue with offset=12",
		});
	});

	test("falls back to sequential numbering for unnumbered legacy output", () => {
		expect(parseReadOutput("hello\nworld", 5)).toEqual({
			code: "hello\nworld",
			lines: [
				{ lineNo: 5, text: "hello" },
				{ lineNo: 6, text: "world" },
			],
			moreNote: "",
		});
	});
});

describe("formatKvArgs", () => {
	test("preserves falsy primitives, skips undefined/empty, supports omitKeys", () => {
		expect(
			formatKvArgs(
				{ action: "inspect", offset: 0, enabled: false, empty: "", missing: undefined, nil: null, patterns: ["a", "b"] },
				["action"],
			),
		).toEqual([
			{ key: "offset", value: "0", multiline: false },
			{ key: "enabled", value: "false", multiline: false },
			{ key: "nil", value: "null", multiline: false },
			{ key: "patterns", value: "a, b", multiline: false },
		]);
	});

	test("marks multiline strings and nested objects as multiline", () => {
		const rows = formatKvArgs({ content: "line1\nline2", meta: { a: 1 } });
		expect(rows[0]).toEqual({ key: "content", value: "line1\nline2", multiline: true });
		expect(rows[1]?.key).toBe("meta");
		expect(rows[1]?.multiline).toBe(true);
	});
});

describe("tryPrettyJson", () => {
	test("pretty-prints valid JSON objects and arrays, ignores primitives and plain text", () => {
		expect(tryPrettyJson('{"ok":true,"n":2}')).toBe('{\n  "ok": true,\n  "n": 2\n}');
		expect(tryPrettyJson("[1,2]")).toBe("[\n  1,\n  2\n]");
		expect(tryPrettyJson("plain text")).toBeNull();
		expect(tryPrettyJson("123")).toBeNull();
		expect(tryPrettyJson("{broken")).toBeNull();
	});
});


test("ACP fallback cards show their title and compact raw arguments, with optional file locations", () => {
	const args = { title: "Inspect symbols\nSecond line", query: "some symbol", offset: 0, exact: false };
	expect(toolSummary("acp_tool", args)).toBe("Inspect symbols");
	expect(toolSummary("acp_tool", { title: null })).toBe("");
	const withHeading = { title: "raw title", acpTitle: "CLI heading\nDetails" };
	expect(toolSummary("acp_tool", withHeading)).toBe("CLI heading");
	expect(toolSummary("acp_tool", { title: "raw title", acpTitle: "" })).toBe("");
	expect(formatAcpArgs(withHeading).rows.map(({ key, value }) => [key, value])).toEqual([["title", "raw title"]]);
	expect(formatAcpArgs(args).rows.map(({ key, value }) => [key, value])).toEqual([
		["query", "some symbol"], ["offset", "0"], ["exact", "false"],
	]);
	expect(acpToolLocations(undefined)).toEqual([]);
	expect(acpToolLocations({ acp: { locations: [{ path: "a.ts", line: 7 }, { path: "b.ts" }, { path: "c.ts", line: 0 }, null, { path: 1 }] } })).toEqual([
		{ path: "a.ts", line: 7 }, { path: "b.ts" }, { path: "c.ts" },
	]);
});


test("ACP raw argument previews bound oversized and deeply nested data", () => {
	const args = { title: "Ignored", huge: "x".repeat(40_000), nested: { a: { b: { c: { d: "hidden" } } } }, many: Array(1000).fill(7), ...Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`field${i}`, i])) };
	const { rows, omitted } = formatAcpArgs(args);
	expect(omitted).toBe(true);
	expect(rows).toHaveLength(12);
	expect(rows[0]?.value).toHaveLength(800);
	expect(rows[1]?.value).not.toContain("hidden");
	expect(rows[2]?.value).toBe("[7, 7, 7, 7, 7, 7, …]");
	expect(formatAcpArgs({ title: "Only title" })).toEqual({ rows: [], omitted: false });
});

test("edit diff entries carry their own paths when supplied and tolerate older calls", () => {
	expect(toolEdits({ edits: [{ path: "a.py", oldText: "x", newText: "y" }, { path: "b.ts", newText: "z" }, { path: false, oldText: "a" }, null] })).toEqual([
		{ path: "a.py", oldText: "x", newText: "y" }, { path: "b.ts", oldText: "", newText: "z" }, { oldText: "a", newText: "" },
	]);
	expect(toolEdits({ path: "legacy", oldText: "a", newText: "b" })).toEqual([{ oldText: "a", newText: "b" }]);
});
