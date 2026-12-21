/** In-conversation search: locate every case-insensitive occurrence of a query in the text of a DOM subtree. */

/** Text of these elements is never shown (or is not part of the conversation), so it cannot match. */
const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"]);

/** Match limit: a one-letter query in a long session would otherwise create tens of thousands of ranges. */
export const MAX_MATCHES = 2000;

/** Visit non-overlapping hits in order, stopping as soon as the consumer has enough. */
function scan(text: string, query: string, needle: string, visit: (from: number, to: number) => boolean) {
	const hay = text.toLocaleLowerCase();
	// Lower-casing can change the length (e.g. "İ"); positions would drift, so fall back to the raw text then.
	const h = hay.length === text.length ? hay : text;
	const n = hay.length === text.length ? needle : query;
	for (let i = h.indexOf(n); i !== -1; i = h.indexOf(n, i + n.length)) {
		if (!visit(i, i + n.length)) break;
	}
}

export function matchesIn(text: string, query: string): [number, number][] {
	const out: [number, number][] = [];
	if (query) scan(text, query, query.toLocaleLowerCase(), (from, to) => { out.push([from, to]); return true; });
	return out;
}

/** NodeFilter values, kept numeric: the module is also loaded where the DOM globals are not (tests). */
const SHOW_TEXT = 4;
const ACCEPT = 1;
const REJECT = 2;

export function findRanges(root: Node, query: string, limit = MAX_MATCHES): Range[] {
	const out: Range[] = [];
	if (!query.trim() || limit <= 0) return out;
	const doc = root.ownerDocument ?? document;
	const needle = query.toLocaleLowerCase();
	const walker = doc.createTreeWalker(root, SHOW_TEXT, {
		acceptNode(node) {
			const el = node.parentElement;
			if (!el || SKIP.has(el.tagName) || el.closest("[data-find-skip]")) return REJECT;
			return node.nodeValue ? ACCEPT : REJECT;
		},
	});
	// Only a <pre> needs joining: syntax highlighting can split one hit across several spans.
	// Never collect the rest of the transcript once the range budget is exhausted.
	let node = walker.nextNode();
	while (node && out.length < limit) {
		const pre = node.parentElement!.closest("pre");
		const run = [node];
		if (pre) {
			node = walker.nextNode();
			while (node && node.parentElement!.closest("pre") === pre) {
				run.push(node);
				node = walker.nextNode();
			}
		}
		const text = run.length === 1 ? run[0]!.nodeValue! : run.map(n => n.nodeValue!).join("");
		// Endpoints never move backwards. A boundary closes the old node but starts the next one.
		let i = 0, start = 0;
		scan(text, query, needle, (from, to) => {
			while (start + run[i]!.nodeValue!.length <= from) start += run[i++]!.nodeValue!.length;
			const r = doc.createRange();
			r.setStart(run[i]!, from - start);
			while (start + run[i]!.nodeValue!.length < to) start += run[i++]!.nodeValue!.length;
			r.setEnd(run[i]!, to - start);
			out.push(r);
			return out.length < limit;
		});
		if (!pre && out.length < limit) node = walker.nextNode();
	}
	return out;
}
