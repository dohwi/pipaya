/**
 * MCP text content is often a pretty-printed JSON object, and the model pays for every space and newline of it in
 * context. Whitespace outside strings means nothing, so a valid whole object or array is handed back minified; anything
 * else (a malformed value, prose, a fenced block, a scalar root) is returned exactly as it arrived. Only insignificant
 * characters are dropped, never re-encoded, so duplicate keys, -0, exponents, huge integers and every escape keep the
 * spelling the server sent.
 */

/** Above this the scan is not worth the CPU it costs: a tool result may be megabytes of text. */
const MAX_COMPACT_CHARS = 512_000;

const isJsonSpace = (ch: string | undefined) => ch === " " || ch === "\t" || ch === "\n" || ch === "\r";

/** The text as a whole is one JSON value. Checked on the original: dropping a space could turn `1 2` into a number. */
function isWholeJson(text: string): boolean {
	try {
		JSON.parse(text);
		return true;
	} catch {
		return false;
	}
}

export function compactMcpJson(text: string): string {
	if (text.length > MAX_COMPACT_CHARS) return text;
	// A whole value may be any JSON root, but only objects and arrays are written pretty; everything else is left alone.
	const start = text.search(/[^ \t\n\r]/);
	const first = start < 0 ? undefined : text[start];
	if (first !== "{" && first !== "[") return text;
	const kept: string[] = [];
	let copied = 0; // start of the run of text not yet copied into `kept`
	let i = 0;
	while (i < text.length) {
		const ch = text[i];
		if (ch === '"') {
			// A string is opaque: skip to its closing quote so whitespace and brackets inside it survive as written.
			i++;
			while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
			i++;
		} else if (isJsonSpace(ch)) {
			kept.push(text.slice(copied, i));
			while (isJsonSpace(text[i])) i++;
			copied = i;
		} else i++;
	}
	// Nothing outside a string to drop: already compact, so the text is returned untouched however it is spelled.
	if (kept.length === 0) return text;
	kept.push(text.slice(copied));
	return isWholeJson(text) ? kept.join("") : text;
}

/** Deeper than any real tool schema: the walk stops there, so a cyclic or hostile schema cannot exhaust the stack. */
const MAX_SCHEMA_DEPTH = 32;

/** Keywords whose value is a subschema. Data keywords (default, const, enum, examples) are never opened. */
const SUBSCHEMA_KEYS = ["additionalItems", "additionalProperties", "contains", "contentSchema", "else", "if", "items", "not", "prefixItems", "propertyNames", "then", "unevaluatedItems", "unevaluatedProperties"];
/** Alternatives for the same field, so a nullable branch may repeat the field's own generated title. */
const BRANCH_KEYS = ["allOf", "anyOf", "oneOf"];

const SUBSCHEMA_MAP_KEYS = ["$defs", "definitions", "dependentSchemas", "patternProperties"];

const isSchemaObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** The generator turns `page_size` into `Page Size`: a title that only restates its own field name is free to drop. */
const isGeneratedTitle = (name: string, title: unknown) =>
	typeof title === "string" && title.toLowerCase() === name.replaceAll("_", " ").toLowerCase();

/** Copies are made only along changed nodes, so an unchanged schema comes back as the very object it was. */
function rewriteSchema(schema: unknown, depth: number, field?: string): unknown {
	if (!isSchemaObject(schema) || depth > MAX_SCHEMA_DEPTH) return schema;
	let out: Record<string, unknown> | undefined;
	if (field !== undefined && isGeneratedTitle(field, schema.title)) {
		out = { ...schema };
		delete out.title;
	}
	const set = (key: string, value: unknown) => {
		(out ??= { ...schema })[key] = value;
	};
	// A property map is the one place where the key itself is the field name its title may echo.
	if (isSchemaObject(schema.properties)) {
		let kept: Record<string, unknown> | undefined;
		for (const [name, child] of Object.entries(schema.properties)) {
			const next = rewriteSchema(child, depth + 1, name);
			if (next !== child) (kept ??= { ...schema.properties })[name] = next;
		}
		if (kept) set("properties", kept);
	}
	for (const key of SUBSCHEMA_KEYS) {
		const value = schema[key];
		const next = Array.isArray(value) ? rewriteList(value, depth + 1) : rewriteSchema(value, depth + 1);
		if (next !== value) set(key, next);
	}
	for (const key of BRANCH_KEYS) {
		const value = schema[key];
		if (!Array.isArray(value)) continue;
		// The branches describe the same field, so they are held to the same generated title.
		const next = rewriteList(value, depth + 1, field);
		if (next !== value) set(key, next);
	}
	for (const key of SUBSCHEMA_MAP_KEYS) {
		const value = schema[key];
		if (!isSchemaObject(value)) continue;
		const next = rewriteMap(value, depth + 1);
		if (next !== value) set(key, next);
	}
	return out ?? schema;
}

function rewriteList(list: unknown[], depth: number, field?: string): unknown[] {
	let out: unknown[] | undefined;
	for (let i = 0; i < list.length; i++) {
		const item = list[i];
		const next = rewriteSchema(item, depth, field);
		if (next !== item) (out ??= [...list])[i] = next;
	}
	return out ?? list;
}

function rewriteMap(map: Record<string, unknown>, depth: number): Record<string, unknown> {
	let out: Record<string, unknown> | undefined;
	for (const [name, child] of Object.entries(map)) {
		const next = rewriteSchema(child, depth);
		if (next !== child) (out ??= { ...map })[name] = next;
	}
	return out ?? map;
}

/**
 * Drop only generated display labels, never field names, validation rules, examples or defaults. Every property map is
 * walked, so nested objects, array items and anyOf branches lose the same redundant titles as the top level.
 */
export function compactMcpSchema(schema: Record<string, unknown>): Record<string, unknown> {
	// A reference in another branch might point at a title. Preserve that entire document, not just the referring node.
	try {
		const json = JSON.stringify(schema);
		if (!json.includes('"title":') || /"\$(?:ref|dynamicRef|recursiveRef)":/.test(json)) return schema;
	} catch {
		return schema;
	}
	return rewriteSchema(schema, 0) as Record<string, unknown>;
}
