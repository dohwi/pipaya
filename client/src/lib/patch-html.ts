/**
 * Put sanitized HTML into `node`, touching only the nodes that differ.
 *
 * `{@html}` throws away and rebuilds every child whenever the string changes. While an answer streams that happens
 * every frame, so finished paragraphs and code blocks were re-created (re-laid-out, re-painted, selection lost, the
 * caret animation restarted) although only the last block grows.
 *
 * Keeping the unchanged *top-level* children (the first version of this) still throws away the block being written:
 * a growing list or a long paragraph was destroyed and rebuilt every frame, and WebKit re-laid out and re-painted all
 * of it (measured on a 12k-character list answer: p99 22ms against 17ms, with visible stutter). So same-kind nodes are
 * merged in place all the way down: only the text node that grew, and the list item that appeared, are touched.
 */
export type PatchInput = string | {
	html: string;
	/** Only from renderStreamingParts: complete, separately sanitized top-level blocks. */
	settled?: string;
	decorate?: (root: DocumentFragment) => void;
	/** Must change if decorating the same HTML could produce different nodes. */
	decorationKey?: string;
	after?: (node: HTMLElement) => void;
};

export function patchHtml(node: HTMLElement, input: PatchInput) {
	let prefix: { html: string; end: ChildNode; key?: string } | undefined;
	function update(next: PatchInput) {
		const { html, settled, decorate, decorationKey, after } = typeof next === "string" ? { html: next } : next;
		const parse = (source: string) => {
			const tpl = document.createElement("template");
			tpl.innerHTML = source;
			decorate?.(tpl.content);
			return Array.from(tpl.content.childNodes);
		};
		// Raw HTML/text may join the preceding text node. Only split at a block opener,
		// and never infer a safe cut from the common prefix of arbitrary HTML strings.
		const tail = settled && (!decorate || decorationKey !== undefined) ? html.slice(settled.length) : "";
		if (settled && /^<(?:p|pre|h[1-6]|div|ul|ol|hr|blockquote)(?:[ >])/.test(tail)) {
			const key = decorate ? decorationKey : undefined;
			if (prefix && prefix.html === settled && prefix.key === key && prefix.end.parentNode === node) {
				merge(node, parse(tail), prefix.end);
			} else {
				const head = parse(settled);
				merge(node, head.concat(parse(tail)));
				const end = node.childNodes[head.length - 1];
				prefix = end ? { html: settled, end, key } : undefined;
			}
		} else {
			prefix = undefined;
			merge(node, parse(html));
		}
		after?.(node);
	}
	update(input);
	return { update };
}

/** Element node type (kept numeric: the module is also loaded where the DOM globals are not). */
const ELEMENT = 1;

/** Match `next` against the children of `parent`: same-kind nodes are merged in place, the rest replaced, added or removed. */
function merge(parent: Node, next: readonly Node[], after?: ChildNode) {
	// Never enumerate the whole childNodes list just to update the node past the boundary.
	let cur = after ? after.nextSibling : parent.firstChild;
	for (const nu of next) {
		const old = cur;
		if (!old) { parent.appendChild(nu); continue; }
		cur = old.nextSibling;
		if (old.nodeType !== nu.nodeType || old.nodeName !== nu.nodeName) old.replaceWith(nu);
		else if (old.nodeType === ELEMENT) mergeElement(old as Element, nu as Element);
		else if (old.nodeValue !== nu.nodeValue) {
			// Replacing text collapses selections in the unchanged portion of a growing preview.
			if (old.nodeType === 3 && nu.nodeValue?.startsWith(old.nodeValue!)) (old as Text).appendData(nu.nodeValue.slice(old.nodeValue!.length));
			else old.nodeValue = nu.nodeValue;
		}
	}
	while (cur) {
		const old = cur;
		cur = old.nextSibling;
		old.remove();
	}
}

function mergeElement(old: Element, nu: Element) {
	for (const attr of Array.from(old.attributes)) if (!nu.hasAttribute(attr.name)) old.removeAttribute(attr.name);
	for (const attr of Array.from(nu.attributes)) if (old.getAttribute(attr.name) !== attr.value) old.setAttribute(attr.name, attr.value);
	merge(old, Array.from(nu.childNodes));
}
