import { outsideCode } from "./mention-code";

/** Round-trip the connection and the whole id (including CLI account or nested slashes) through plain-text drafts. */
const REF = /(?<![\\$])\$\[([\w.+:@-]+\/[\w.*+:@/-]+)\]/g;

export function modelMentions(text: string) {
	if (!text.includes("$[")) return [];
	const matches = [...text.matchAll(REF)];
	const allowed = outsideCode(text, matches.map(m => m.index));
	return matches.filter(m => allowed.has(m.index)).map(m => ({ start: m.index, text: m[0], ref: m[1]! }));
}

export function modelQuery(text: string, caret: number) {
	const m = /(?<![\\$])\$([\p{L}][\p{L}\p{N}.*+:@_/-]*)?$/u.exec(text.slice(0, caret));
	if (!m || /^[A-Z][A-Z0-9_]*$/.test(m[1] ?? "") || text[m.index + 1] === "[") return null;
	// A currency suffix or regexp anchor must not take over Enter. A typed search still works mid-word.
	if (!m[1] && m.index > 0 && !/(?:[\s(\[{<"'“‘,，:：]|(?![a-zA-Z])\p{L})$/u.test(text.slice(0, m.index))) return null;
	return outsideCode(text.slice(0, caret), [m.index]).has(m.index) ? { start: m.index, query: m[1] ?? "" } : null;
}
