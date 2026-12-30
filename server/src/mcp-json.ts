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

/** Drop only generated display labels, never field names, validation rules, examples or defaults. */
export function compactMcpSchema(schema: Record<string, unknown>): Record<string, unknown> {
	// A reference could target even a title. Keep reference-bearing or nonstandard schemas verbatim.
	if (!schema.properties || Array.isArray(schema.properties) || typeof schema.properties !== "object") return schema;
	const properties = Object.entries(schema.properties);
	let changed = false;
	for (const entry of properties) {
		const [name, field] = entry;
		if (!field || typeof field !== "object" || Array.isArray(field)) continue;
		const { title, ...rest } = field;
		if (typeof title !== "string" || title.toLowerCase() !== name.replaceAll("_", " ").toLowerCase()) continue;
		entry[1] = rest;
		changed = true;
	}
	if (!changed || JSON.stringify(schema).includes('"$')) return schema;
	return { ...schema, properties: Object.fromEntries(properties) };
}
