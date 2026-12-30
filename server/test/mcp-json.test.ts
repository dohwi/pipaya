import { describe, expect, test } from "bun:test";
import { formatMcpToolResult, MAX_RESULT_CHARS } from "../src/mcp.ts";
import { compactMcpJson, compactMcpSchema } from "../src/mcp-json.ts";

describe("compactMcpJson", () => {
	test("a pretty object loses only the whitespace outside its strings", () => {
		const pretty = `{
  "name": "demo",
  "items": [1, 2, 3],
  "nested": { "ok": true }
}`;
		expect(compactMcpJson(pretty)).toBe('{"name":"demo","items":[1,2,3],"nested":{"ok":true}}');
		expect(JSON.parse(compactMcpJson(pretty))).toEqual(JSON.parse(pretty));
	});

	test("tabs, CRLF and whitespace at both ends of a value are dropped with the rest", () => {
		expect(compactMcpJson(' \r\n\t[ 1 ,\t{ "a" : "b" } ]\r\n ')).toBe('[1,{"a":"b"}]');
	});

	test("whitespace, brackets and escapes inside a string stay as they are", () => {
		// Every `\t`, `\n`, `\\` and `\"` below is a two-character JSON escape, not a real tab/newline/quote.
		const text = String.raw`{
  "spaces": "two  spaces \t and \n a newline",
  "brackets": " ] } { , ",
  "path": "C:\\temp\\",
  "quote": "a \" b"
}`;
		expect(compactMcpJson(text)).toBe(String.raw`{"spaces":"two  spaces \t and \n a newline","brackets":" ] } { , ","path":"C:\\temp\\","quote":"a \" b"}`);
		// A string that ends in an escaped backslash: the closing quote after it must not be read as an escaped one.
		expect(compactMcpJson(String.raw`{
  "end": "back\\\\"
}`)).toBe(String.raw`{"end":"back\\\\"}`);
	});

	test("every token keeps its spelling: duplicate keys, -0, exponents, huge integers, unicode escapes", () => {
		const text = String.raw`{
  "a": 1,
  "a": 2,
  "zero": -0,
  "small": 1e-7,
  "big": 1E+300,
  "huge": 123456789012345678901234567890,
  "escaped": "\u00e9",
  "raw": "한 글"
}`;
		const out = compactMcpJson(text);
		expect(out).toBe(String.raw`{"a":1,"a":2,"zero":-0,"small":1e-7,"big":1E+300,"huge":123456789012345678901234567890,"escaped":"\u00e9","raw":"한 글"}`);
		expect(out).toContain('"a":1,"a":2'); // a re-serialised object would keep only the last one
		expect(Object.is((JSON.parse(out) as { zero: number }).zero, -0)).toBe(true);
	});

	test("already compact text is handed back as it is, even when its strings hold spaces", () => {
		const compact = '{"a":[1,2],"b":"x y","c":{}}';
		expect(compactMcpJson(compact)).toBe(compact);
	});

	test("a root that is not an object or array is not rewritten", () => {
		for (const text of ['  "a  b"  ', " 42 ", "  true  ", "", "   "]) expect(compactMcpJson(text)).toBe(text);
	});

	test("malformed JSON, prose and a fenced block are returned untouched", () => {
		const inputs = [
			'{\n  "a": 1,\n}', // trailing comma
			'{"a": 1 "b": 2}', // missing comma
			'{\n  "a": [1, 2},\n}', // unclosed
			'Here you go:\n{\n  "a": 1\n}',
			'```json\n{\n  "a": 1\n}\n```',
			'{\n  "a": "unterminated\n}',
		];
		for (const text of inputs) expect(compactMcpJson(text)).toBe(text);
	});

	test("a value at the CPU bound is compacted, one character over it is returned as it is", () => {
		// `{\n  "a": "` is 10 characters and `"\n}` is 3, so this text is exactly 512000 characters long.
		const atLimit = `{\n  "a": "${"x".repeat(511_987)}"\n}`;
		expect(atLimit.length).toBe(512_000);
		expect(compactMcpJson(atLimit)).toBe(`{"a":"${"x".repeat(511_987)}"}`);

		const overLimit = `{\n  "a": "${"x".repeat(511_988)}"\n}`;
		expect(overLimit.length).toBe(512_001);
		expect(compactMcpJson(overLimit)).toBe(overLimit);
	});
});

test("compact MCP text before applying the shared result cap; leave resources verbatim", async () => {
	const pretty = JSON.stringify(Array.from({ length: 3500 }, () => ({ id: 1 })), null, 2);
	expect(pretty.length).toBeGreaterThan(MAX_RESULT_CHARS);
	const result = await formatMcpToolResult("example", "items", { content: [
		{ type: "text", text: pretty }, { type: "resource", resource: { text: "[ 1, 2 ]" } },
	] });
	expect(result.content).toEqual([
		{ type: "text", text: JSON.stringify(JSON.parse(pretty)) }, { type: "text", text: "[ 1, 2 ]" },
	]);
});

test("schema compaction only removes redundant titles on direct fields, not data or validation", () => {
	const field = { type: "integer", minimum: 1, default: 2, description: "Number of items" };
	const labelled = { type: "string", title: "File path, not a URL" };
	const schema = { type: "object", required: ["page_size"], properties: {
		page_size: { ...field, title: "Page Size" }, title: labelled, nested: { type: "object", default: { title: "Nested" } },
	} };
	expect(compactMcpSchema(schema)).toEqual({ ...schema, properties: { ...schema.properties, page_size: field } });
	expect(schema.properties.page_size.title).toBe("Page Size");
	const ref = { ...schema, $defs: { item: { $ref: "#/properties/page_size" } } };
	expect(compactMcpSchema(ref)).toBe(ref);
});

test("every nested property map loses its generated titles, through objects, arrays and nullable branches", () => {
	const schema = { type: "object", properties: {
		page_size: { type: "integer", title: "Page Size" },
		filters: { type: "object", title: "Filters", properties: { sort_by: { type: "string", title: "Sort By" } } },
		rows: { type: "array", items: { type: "object", properties: { row_id: { type: "string", title: "Row Id" } } } },
		pair: { type: "array", prefixItems: [{ type: "string", title: "Pair" }, { type: "null" }] },
		value: { anyOf: [{ type: "string", title: "Value" }, { type: "null" }] },
		label: { type: "string", title: "A human label" },
	} };
	expect(compactMcpSchema(schema)).toEqual({ type: "object", properties: {
		page_size: { type: "integer" },
		filters: { type: "object", properties: { sort_by: { type: "string" } } },
		rows: { type: "array", items: { type: "object", properties: { row_id: { type: "string" } } } },
		// A tuple position is not the field itself, so its title is left alone.
		pair: { type: "array", prefixItems: [{ type: "string", title: "Pair" }, { type: "null" }] },
		// A nullable branch describes the same field, so its copy of the generated title goes too.
		value: { anyOf: [{ type: "string" }, { type: "null" }] },
		label: { type: "string", title: "A human label" },
	} });
	// The input is never touched.
	expect(schema.properties.page_size.title).toBe("Page Size");
	expect(schema.properties.rows.items.properties.row_id.title).toBe("Row Id");
});

test("data keywords hold values rather than schemas, so the titles inside them stay", () => {
	const data = { enum: ["Mode", { title: "Mode" }], default: { title: "Mode" }, const: { title: "Mode" }, examples: [{ title: "Mode" }] };
	const mode = { type: "string", title: "Mode", description: "Mode", ...data };
	const schema = { type: "object", properties: { mode } };
	expect(compactMcpSchema(schema)).toEqual({ type: "object", properties: { mode: { type: "string", description: "Mode", ...data } } });
	// Only the schema's own redundant title goes; the values it holds are handed back as they were.
	expect(mode).toEqual({ type: "string", title: "Mode", description: "Mode", ...data });
});

test("$ref, $dynamicRef and $recursiveRef schemas are handed back exactly as they were", () => {
	const named = { type: "object", properties: { page_size: { type: "integer", title: "Page Size" } } };
	for (const key of ["$ref", "$dynamicRef", "$recursiveRef"]) {
		const schema = { ...named, $defs: { item: { [key]: "#/properties/page_size/title" } } };
		expect(compactMcpSchema(schema)).toBe(schema);
	}
	expect(compactMcpSchema({ $schema: "https://json-schema.org/draft/2020-12/schema", ...named })).toEqual({ $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", properties: { page_size: { type: "integer" } } });
});

test("an unchanged schema is handed back as the very object it was", () => {
	const schema = { type: "object", properties: { page_size: { type: "integer", title: "Items per page" }, nested: { type: "object" } } };
	expect(compactMcpSchema(schema)).toBe(schema);
	expect(compactMcpSchema({ type: "object" })).toEqual({ type: "object" });
});

test("a cyclic schema or one deeper than the bound stops instead of overflowing the stack", () => {
	const cyclic: Record<string, any> = { type: "object", properties: {} };
	cyclic.properties.node = cyclic;
	expect(compactMcpSchema(cyclic)).toBe(cyclic);
	const nest = (levels: number) => {
		let node: Record<string, unknown> = { type: "string", title: "Leaf" };
		for (let i = 0; i < levels; i++) node = { type: "object", properties: { leaf: node } };
		return node;
	};
	expect(JSON.stringify(compactMcpSchema(nest(8)))).not.toContain('"Leaf"');
	// Past the bound the walk stops, so a title far below the surface is kept rather than costing the stack.
	expect(JSON.stringify(compactMcpSchema(nest(500)))).toContain('"Leaf"');
});
