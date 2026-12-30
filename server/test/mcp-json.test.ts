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
