/** Round-trip the connection and the whole id (including CLI account or nested slashes) through plain-text drafts. */
const REF = /(?<![\\$])\$\[([\w.+:@-]+\/[\w.*+:@/-]+)\]/g;

/** Skip fenced and inline code, including a span still being typed. */
function outsideCode(text: string, positions: number[]): Set<number> {
	const allowed = new Set<number>();
	let fence = "", ticks = 0, offset = 0, i = 0;
	for (const line of text.split("\n")) {
		const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line.trimEnd());
		if (fence) {
			if (marker && marker[1]!.startsWith(fence) && !marker[2]) fence = "";
		} else if (marker) {
			fence = marker[1]!;
			ticks = 0;
		} else {
			if (!line.trim()) ticks = 0;
			for (const m of line.matchAll(/`+|\$/g)) {
				if (m[0].startsWith("`")) {
					if (!ticks || ticks === m[0].length) ticks = ticks ? 0 : m[0].length;
					continue;
				}
				const at = offset + m.index;
				while (i < positions.length && positions[i]! < at) i++;
				if (!ticks && positions[i] === at) allowed.add(at);
			}
		}
		offset += line.length + 1;
	}
	return allowed;
}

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
