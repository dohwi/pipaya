import { isMap, isScalar, isSeq, parseDocument } from "yaml";

export interface InstructionTarget { provider: string; id: string }

/** Only '*' has syntax. Anchor the ends and consume interior literals in order, without regex backtracking. */
export function matchesId(pattern: string, value: string): boolean {
	const parts = pattern.split("*");
	if (parts.length === 1) return value === pattern;
	const first = parts[0]!, last = parts.at(-1)!;
	if (!value.startsWith(first) || !value.endsWith(last)) return false;
	let offset = first.length;
	for (const literal of parts.slice(1, -1)) {
		const at = value.indexOf(literal, offset);
		if (at < 0) return false;
		offset = at + literal.length;
	}
	return offset <= value.length - last.length;
}

const fields = ["models", "providers", "excludeModels", "excludeProviders"];

/** Inspect the YAML tree directly: never expand aliases, resolve custom tags or print parser excerpts. */
export function modelInstruction(text: string, target: InstructionTarget): { body?: string; warning?: string } {
	const header = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m.exec(text);
	if (!header || header.index !== 0) return { warning: "Missing YAML frontmatter" };
	const body = text.slice(header[0].length);
	if (!body.trim()) return { warning: "Empty Markdown body" };
	const invalid = { warning: "Invalid YAML frontmatter" };
	try {
		const doc = parseDocument(header[1]!, { prettyErrors: false, schema: "core", resolveKnownTags: false });
		const root = doc.contents;
		if (doc.errors.length || doc.warnings.length || !isMap(root) || root.tag || root.anchor) return invalid;
		const matched = new Map<string, boolean>();
		let count = 0;
		for (const { key, value } of root.items) {
			if (!isScalar(key) || key.tag || key.anchor || typeof key.value !== "string" || !fields.includes(key.value)) return { warning: "Unknown frontmatter field" };
			const field = key.value;
			const badField = { warning: `Expected nonempty string array for ${field}` };
			if (!isSeq(value) || value.tag || value.anchor || !value.items.length) return badField;
			const id = field === "providers" || field === "excludeProviders" ? target.provider : target.id;
			let hit = false;
			for (const item of value.items) {
				if (++count > 64) return { warning: "Exceeded 64 patterns per file" };
				if (!isScalar(item) || item.tag || item.anchor || typeof item.value !== "string" || !item.value.trim()) return badField;
				hit ||= matchesId(item.value, id);
			}
			matched.set(field, hit);
		}
		if (!matched.has("models")) return { warning: "Missing models" };
		if (!matched.get("models") || matched.get("providers") === false || matched.get("excludeModels") || matched.get("excludeProviders")) return {};
		return { body };
	} catch { return invalid; }
}
