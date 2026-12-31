import { outsideCode } from "./mention-code";

/** Same server IDs as McpServerBody. Allow trailing particles, but not paths or a longer identifier. */
const REF = /(?<!\S)\/mcp:([A-Za-z0-9_-]{1,32})(?![A-Za-z0-9_:/-]|\.[A-Za-z0-9_])/g;

export function mcpMentions(text: string) {
	if (!text.includes("/mcp:")) return [];
	const matches = [...text.matchAll(REF)];
	const allowed = outsideCode(text, matches.map(m => m.index));
	return matches.filter(m => allowed.has(m.index)).map(m => ({ start: m.index, text: m[0], ref: m[1]! }));
}
