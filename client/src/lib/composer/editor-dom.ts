/**
 * Pure DOM helpers for the contenteditable composer: serialising text + atomic inline token chips back to a plain
 * draft string, mapping plain character offsets to and from DOM Selection ranges, and reconciling token chip nodes
 * without touching the DOM during ordinary plain-text typing (preserving native undo and IME composition).
 */
import type { ComposerPart } from "../composer-text";
import { formatFileLine, splitFilePath, splitFileRef } from "../files";
import { ICON_PATHS, type IconName } from "../icons";
import type { EdgeNavTarget } from "./input-keys";

const SVG_NS = "http://www.w3.org/2000/svg";
const ZWS = /\u200b/g;

function cleanText(s: string): string {
	return s.includes("\u200b") ? s.replace(ZWS, "") : s;
}

function isTokenEl(node: Node): node is HTMLElement {
	return node.nodeType === 1 && (node as HTMLElement).dataset?.token !== undefined;
}

function isBr(node: Node): node is HTMLBRElement {
	return node.nodeType === 1 && (node as HTMLElement).tagName === "BR";
}

function isSentinelBr(node: Node): boolean {
	return isBr(node) && (node as HTMLElement).dataset?.sentinel !== undefined;
}

function isBlockWrapper(node: Node): node is HTMLElement {
	if (node.nodeType !== 1) return false;
	const tag = (node as HTMLElement).tagName;
	return tag === "DIV" || tag === "P";
}

function isIgnorableSibling(node: Node): boolean {
	if (isSentinelBr(node)) return true;
	if (node.nodeType === 3) return cleanText(node.nodeValue ?? "").length === 0;
	return false;
}

/**
 * Whether `children[index]` starts a new line relative to its preceding meaningful sibling.
 * Shared by `readEditorText`, `nodeTextLength`, `pointToOffset`, and `offsetToPoint` so DOM serialisation and caret offsets always agree.
 */
function needsLineBreakBefore(children: NodeListOf<ChildNode>, index: number): boolean {
	const child = children[index];
	if (!child || isIgnorableSibling(child)) return false;
	let j = index - 1;
	while (j >= 0 && isIgnorableSibling(children[j]!)) j -= 1;
	if (j < 0) return false;
	const prev = children[j]!;
	// A preceding bare <br> already emitted the newline ending that line.
	if (isBr(prev)) return false;
	return isBlockWrapper(child) || isBlockWrapper(prev);
}

/** Whether boundary `(parent, index)` already sits after a closed block wrapper before `children[index]`. */
function isAfterClosedBlock(children: NodeListOf<ChildNode>, index: number): boolean {
	if (!needsLineBreakBefore(children, index)) return false;
	let j = index - 1;
	while (j >= 0 && isIgnorableSibling(children[j]!)) j -= 1;
	return j >= 0 && isBlockWrapper(children[j]!);
}

/**
 * Walk `root` and reconstruct the plain draft string. Atomic chips contribute their `data-token` verbatim; `<br>`
 * contributes `\n` (except a trailing `data-sentinel` `<br>` used only so the browser renders an empty last line).
 * Handles browser-inserted `<div>`/`<p>` wrappers gracefully in case a paste or Enter creates one before reconciliation.
 */
export function readEditorText(root: HTMLElement): string {
	let out = "";
	const walk = (parent: Node) => {
		const children = parent.childNodes;
		for (let i = 0; i < children.length; i++) {
			const child = children[i]!;
			if (needsLineBreakBefore(children, i)) out += "\n";
			if (child.nodeType === 3) {
				out += cleanText(child.nodeValue ?? "");
			} else if (isTokenEl(child)) {
				out += child.dataset.token ?? "";
			} else if (isBr(child)) {
				if (isSentinelBr(child)) continue;
				// A single <br> inside an otherwise empty browser-inserted <div><br></div> represents just that line's break.
				if (isBlockWrapper(parent) && children.length === 1 && i === 0) continue;
				out += "\n";
			} else if (child.nodeType === 1) {
				walk(child);
			}
		}
	};
	walk(root);
	return out;
}

/** Plain-text length contributed by a single child subtree under `root`. */
function nodeTextLength(node: Node, parent: Node, siblingIndex: number, siblingCount: number): number {
	if (node.nodeType === 3) return cleanText(node.nodeValue ?? "").length;
	if (isTokenEl(node)) return (node.dataset.token ?? "").length;
	if (isBr(node)) {
		if (isSentinelBr(node)) return 0;
		if (isBlockWrapper(parent) && siblingCount === 1 && siblingIndex === 0) return 0;
		return 1;
	}
	if (node.nodeType === 1) {
		let total = 0;
		const kids = node.childNodes;
		for (let i = 0; i < kids.length; i++) {
			if (needsLineBreakBefore(kids, i)) total += 1;
			total += nodeTextLength(kids[i]!, node, i, kids.length);
		}
		return total;
	}
	return 0;
}

/** Plain-text start offset of `parent.childNodes[idx]`, including any implicit line break before it. */
function childStartOffset(root: HTMLElement, parent: Node, idx: number): number {
	const siblings = parent.childNodes;
	const extra = needsLineBreakBefore(siblings, idx) && !isAfterClosedBlock(siblings, idx) ? 1 : 0;
	return pointToOffset(root, parent, idx) + extra;
}

/** Convert a DOM `(container, offset)` point inside `root` into a plain-text character offset. */
function pointToOffset(root: HTMLElement, targetNode: Node, targetOffset: number): number {
	// If the point landed inside an atomic token chip, snap to its start or end.
	let cur: Node | null = targetNode;
	while (cur && cur !== root) {
		if (isTokenEl(cur)) {
			const parent = cur.parentNode!;
			const before = childStartOffset(root, parent, Array.prototype.indexOf.call(parent.childNodes, cur));
			return targetOffset === 0 && targetNode === cur ? before : before + (cur.dataset.token ?? "").length;
		}
		cur = cur.parentNode;
	}

	let offset = 0;
	let found = false;

	const walk = (parent: Node) => {
		const children = parent.childNodes;
		if (parent === targetNode) {
			const limit = Math.min(targetOffset, children.length);
			for (let i = 0; i < limit; i++) {
				if (needsLineBreakBefore(children, i)) offset += 1;
				offset += nodeTextLength(children[i]!, parent, i, children.length);
			}
			if (isAfterClosedBlock(children, limit)) offset += 1;
			found = true;
			return;
		}
		for (let i = 0; i < children.length; i++) {
			if (found) return;
			const child = children[i]!;
			if (needsLineBreakBefore(children, i)) offset += 1;
			if (child === targetNode) {
				if (child.nodeType === 3) {
					const raw = child.nodeValue ?? "";
					offset += cleanText(raw.slice(0, Math.min(targetOffset, raw.length))).length;
				} else if (isTokenEl(child)) {
					offset += targetOffset > 0 ? (child.dataset.token ?? "").length : 0;
				} else if (child.nodeType === 1) {
					const limit = Math.min(targetOffset, child.childNodes.length);
					for (let j = 0; j < limit; j++) {
						if (needsLineBreakBefore(child.childNodes, j)) offset += 1;
						offset += nodeTextLength(child.childNodes[j]!, child, j, child.childNodes.length);
					}
					if (isAfterClosedBlock(child.childNodes, limit)) offset += 1;
				}
				found = true;
				return;
			}
			if (child.nodeType === 3) {
				offset += cleanText(child.nodeValue ?? "").length;
			} else if (isTokenEl(child)) {
				offset += (child.dataset.token ?? "").length;
			} else if (isBr(child)) {
				if (!isSentinelBr(child) && !(isBlockWrapper(parent) && children.length === 1 && i === 0)) offset += 1;
			} else if (child.nodeType === 1) {
				walk(child);
			}
		}
	};

	walk(root);
	return offset;
}

/**
 * Read the current DOM Selection as plain-text `[start, end]` offsets relative to `root`.
 * Returns `null` when the selection is outside `root` (e.g. focus is elsewhere).
 */
export function getEditorSelection(root: HTMLElement): { start: number; end: number } | null {
	const sel = root.ownerDocument.getSelection();
	if (!sel || sel.rangeCount === 0) return null;
	const range = sel.getRangeAt(0);
	if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null;
	const a = pointToOffset(root, range.startContainer, range.startOffset);
	const b = range.collapsed ? a : pointToOffset(root, range.endContainer, range.endOffset);
	return a <= b ? { start: a, end: b } : { start: b, end: a };
}

function logicalToRawOffset(data: string, logical: number): number {
	const want = Math.max(0, logical);
	if (!data.includes("\u200b")) return Math.min(want, data.length);
	let seen = 0;
	for (let i = 0; i < data.length; i++) {
		if (data.charCodeAt(i) === 0x200b) continue;
		if (seen === want) return i;
		seen += 1;
	}
	return data.length;
}

/**
 * Resolve a plain-text character offset into a DOM `(node, offset)` inside `root`.
 * Walks browser-inserted block wrappers with the same `needsLineBreakBefore` rule as `readEditorText` / `pointToOffset`.
 */
function offsetToPoint(root: HTMLElement, target: number): { node: Node; offset: number } {
	let acc = 0;
	const walk = (parent: Node): { node: Node; offset: number } | null => {
		const kids = parent.childNodes;
		let lastNonSentinel = 0;
		for (let i = 0; i < kids.length; i++) {
			const child = kids[i]!;
			if (isSentinelBr(child)) continue;
			if (needsLineBreakBefore(kids, i)) {
				if (target <= acc) return { node: parent, offset: i };
				acc += 1;
				if (target === acc) {
					if (child.nodeType === 3) return { node: child, offset: logicalToRawOffset(child.nodeValue ?? "", 0) };
					if (isTokenEl(child) || isBr(child)) return { node: parent, offset: i };
					if (child.nodeType === 1) {
						const nested = walk(child);
						return nested ?? { node: child, offset: 0 };
					}
					return { node: parent, offset: i };
				}
			}
			lastNonSentinel = i + 1;
			if (child.nodeType === 3) {
				const data = child.nodeValue ?? "";
				const len = cleanText(data).length;
				if (target <= acc + len) {
					return { node: child, offset: logicalToRawOffset(data, target - acc) };
				}
				acc += len;
			} else if (isTokenEl(child)) {
				const len = (child.dataset.token ?? "").length;
				if (target <= acc) return { node: parent, offset: i };
				if (target <= acc + len) {
					const next = kids[i + 1];
					if (next && next.nodeType === 3 && !needsLineBreakBefore(kids, i + 1)) {
						return { node: next, offset: logicalToRawOffset(next.nodeValue ?? "", 0) };
					}
					return { node: parent, offset: i + 1 };
				}
				acc += len;
			} else if (isBr(child)) {
				if (isBlockWrapper(parent) && kids.length === 1 && i === 0) {
					if (target <= acc) return { node: parent, offset: 0 };
					continue;
				}
				if (target <= acc) return { node: parent, offset: i };
				if (target === acc + 1) {
					const next = kids[i + 1];
					if (next && next.nodeType === 3 && !needsLineBreakBefore(kids, i + 1)) {
						return { node: next, offset: logicalToRawOffset(next.nodeValue ?? "", 0) };
					}
					return { node: parent, offset: i + 1 };
				}
				acc += 1;
			} else if (child.nodeType === 1) {
				const nested = walk(child);
				if (nested) return nested;
				if (isBlockWrapper(child) && target <= acc) return { node: child, offset: 0 };
			}
		}
		return parent === root ? { node: root, offset: lastNonSentinel } : null;
	};
	return walk(root) ?? { node: root, offset: 0 };
}

/** Move the browser Selection inside `root` to plain-text offsets `[start, end]`. */
export function setEditorSelection(root: HTMLElement, start: number, end = start): void {
	const sel = root.ownerDocument.getSelection();
	if (!sel) return;
	const a = offsetToPoint(root, Math.max(0, start));
	const b = end === start ? a : offsetToPoint(root, Math.max(0, end));
	const range = root.ownerDocument.createRange();
	range.setStart(a.node, a.offset);
	range.setEnd(b.node, b.offset);
	sel.removeAllRanges();
	sel.addRange(range);
}

/** Which way a Backspace (Backspace / Delete) removes text. */
export type DeleteDirection = "backward" | "forward";

/** The draft string a part list spells out. */
function partsText(parts: readonly ComposerPart[]): string {
	let text = "";
	for (const part of parts) text += part.text;
	return text;
}

/** `[start, end)` plain-text ranges of the token chips in `parts`, in draft order. */
function tokenSpans(parts: readonly ComposerPart[]): Array<{ start: number; end: number }> {
	const spans: Array<{ start: number; end: number }> = [];
	let at = 0;
	for (const part of parts) {
		const end = at + part.text.length;
		if (part.kind !== "text" && end > at) spans.push({ start: at, end });
		at = end;
	}
	return spans;
}

function segmenter(): Intl.Segmenter | null {
	return typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;
}

/** The grapheme before `caret`, or the one after it; a code point when `Intl.Segmenter` is missing. */
function graphemeAt(text: string, caret: number, dir: DeleteDirection): { start: number; end: number } {
	const at = Math.max(0, Math.min(caret, text.length));
	if (dir === "forward") {
		if (at >= text.length) return { start: at, end: at };
		const seg = segmenter();
		if (!seg) return { start: at, end: stepCharEnd(text, at) };
		for (const s of seg.segment(text.slice(at))) return { start: at, end: at + s.segment.length };
		return { start: at, end: stepCharEnd(text, at) };
	}
	if (at <= 0) return { start: 0, end: 0 };
	if (text.charCodeAt(at - 1) < 0x80) return { start: at - 1, end: at }; // an ASCII character is always a whole grapheme
	const seg = segmenter();
	if (!seg) return { start: snapCharStart(text, at - 1), end: at };
	// Only the clusters near the caret matter; a window keeps a long draft cheap to edit.
	const from = Math.max(0, at - 64);
	let start = from;
	for (const s of seg.segment(text.slice(from, at))) start = from + s.index;
	return { start: start === from && from > 0 ? snapCharStart(text, at - 1) : start, end: at };
}

/**
 * The draft after a Backspace / Delete at `[start, end]` (plain-text offsets into `parts`), never touching a chip in
 * halves: a caret inside or beside a token on the deleted side removes that whole token, a selection is widened to the
 * tokens it partly covers, everything else removes one grapheme. `null` when there is nothing to delete.
 */
export function deleteRange(
	parts: readonly ComposerPart[],
	start: number,
	end: number,
	dir: DeleteDirection,
): { text: string; caret: number } | null {
	const text = partsText(parts);
	const from = Math.max(0, Math.min(start, text.length));
	const to = Math.max(from, Math.min(end, text.length));
	if (from !== to) {
		let lo = from;
		let hi = to;
		for (const span of tokenSpans(parts)) {
			if (span.start < to && span.end > from) {
				lo = Math.min(lo, span.start);
				hi = Math.max(hi, span.end);
			}
		}
		return { text: text.slice(0, lo) + text.slice(hi), caret: lo };
	}
	const hit = tokenSpans(parts).find((span) => (dir === "backward" ? span.start < from && from <= span.end : span.start <= from && from < span.end));
	if (hit) return { text: text.slice(0, hit.start) + text.slice(hit.end), caret: hit.start };
	const step = graphemeAt(text, from, dir);
	if (step.start === step.end) return null;
	return { text: text.slice(0, step.start) + text.slice(step.end), caret: step.start };
}

/**
 * Whether a Backspace / Delete is unsafe to leave to the browser: it cuts or steps over a chip, leaves the caret right
 * against one, or empties the draft (whose last line box the browser keeps as a stray `<br>`, so the placeholder never
 * comes back). Ordinary typing away from chips returns false and keeps the browser's own undo.
 */
export function needsManagedDelete(parts: readonly ComposerPart[], start: number, end: number, dir: DeleteDirection): boolean {
	const text = partsText(parts);
	const from = Math.max(0, Math.min(start, text.length));
	const to = Math.max(from, Math.min(end, text.length));
	const spans = tokenSpans(parts);
	const next = deleteRange(parts, from, to, dir);
	if (!next) return false;
	if (from !== to) {
		if (spans.some((span) => span.start < to && span.end > from)) return true;
	} else if (spans.some((span) => (dir === "backward" ? span.start < from && from <= span.end : span.start <= from && from < span.end))) {
		return true;
	}
	if (next.text === "") return true;
	// A chip that keeps its place (its end at the new caret) or slides up to it (its start where the deleted text ended).
	return spans.some((span) => span.end === next.caret || span.start === next.caret || span.start === to);
}

/**
 * A deletion never adds text, so a trailing `"\n"` that no single removed range explains is the browser's filler `<br>`
 * (it deletes the last character and leaves the empty line behind). `"a\nb"` → `"a\n"` removes `"b"` and survives.
 */
export function stripDeleteFiller(before: string, after: string): string {
	if (!after.endsWith("\n")) return after;
	const without = after.slice(0, -1);
	if (removesOneRange(before, after) || !removesOneRange(before, without)) return after;
	return without;
}

/** Whether `after` is `before` with exactly one contiguous range removed (the empty result included). */
function removesOneRange(before: string, after: string): boolean {
	const removed = before.length - after.length;
	if (removed < 0) return false;
	let shared = 0;
	while (shared < after.length && before.charCodeAt(shared) === after.charCodeAt(shared)) shared += 1;
	return before.startsWith(after.slice(shared), shared + removed);
}

/** Plain-text offset right before or right after a rendered token chip inside `root`. */
export function tokenBoundaryOffset(root: HTMLElement, chip: HTMLElement, side: "before" | "after"): number {
	const parent = chip.parentNode;
	if (!parent || !root.contains(parent)) return readEditorText(root).length;
	const idx = Array.prototype.indexOf.call(parent.childNodes, chip);
	if (idx < 0) return readEditorText(root).length;
	const before = childStartOffset(root, parent, idx);
	return side === "before" ? before : before + (chip.dataset.token ?? "").length;
}

/**
 * Remembers which side of an internal soft-wrap boundary a caret landed on (downstream `"start"` of the lower visual
 * line vs upstream `"end"` of the upper visual line), since programmatic DOM Ranges cannot set Blink's internal affinity.
 */
export interface WrapAffinity {
	pos: number;
	side: "start" | "end";
}

function setDirectionalSelection(root: HTMLElement, anchor: number, focus: number): void {
	const sel = root.ownerDocument.getSelection();
	if (!sel) return;
	const a = offsetToPoint(root, Math.max(0, anchor));
	const b = focus === anchor ? a : offsetToPoint(root, Math.max(0, focus));
	if (focus !== anchor && typeof sel.setBaseAndExtent === "function") {
		sel.setBaseAndExtent(a.node, a.offset, b.node, b.offset);
		return;
	}
	const [lo, hi] = anchor <= focus ? [a, b] : [b, a];
	const range = root.ownerDocument.createRange();
	range.setStart(lo.node, lo.offset);
	range.setEnd(hi.node, hi.offset);
	sel.removeAllRanges();
	sel.addRange(range);
}

type HardLineItem =
	| { kind: "text"; node: Text; start: number; end: number }
	| { kind: "token"; node: HTMLElement; start: number; end: number };

interface HardLine {
	start: number;
	end: number;
	items: HardLineItem[];
}

interface VisualLine {
	start: number;
	end: number;
	y: number;
}

function findHardLine(root: HTMLElement, focusPos: number): HardLine {
	const kids = root.childNodes;
	let acc = 0;
	let lineStart = 0;
	let items: HardLineItem[] = [];
	for (let i = 0; i < kids.length; i++) {
		const child = kids[i]!;
		if (isSentinelBr(child)) break;
		if (isBr(child)) {
			if (focusPos <= acc) return { start: lineStart, end: acc, items };
			acc += 1;
			lineStart = acc;
			items = [];
		} else if (child.nodeType === 3) {
			const len = cleanText(child.nodeValue ?? "").length;
			items.push({ kind: "text", node: child as Text, start: acc, end: acc + len });
			acc += len;
		} else if (isTokenEl(child)) {
			const len = (child.dataset.token ?? "").length;
			items.push({ kind: "token", node: child, start: acc, end: acc + len });
			acc += len;
		}
	}
	return { start: lineStart, end: acc, items };
}

function snapCharStart(raw: string, i: number): number {
	if (i > 0 && i < raw.length) {
		const lo = raw.charCodeAt(i);
		const hi = raw.charCodeAt(i - 1);
		if (lo >= 0xdc00 && lo <= 0xdfff && hi >= 0xd800 && hi <= 0xdbff) return i - 1;
	}
	return i;
}

function stepCharEnd(raw: string, i: number): number {
	if (i + 1 < raw.length) {
		const hi = raw.charCodeAt(i);
		const lo = raw.charCodeAt(i + 1);
		if (hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff) return i + 2;
	}
	return i + 1;
}

function charMidY(range: Range, node: Text, raw: string, idx: number): number | null {
	const s = snapCharStart(raw, idx);
	const e = stepCharEnd(raw, s);
	range.setStart(node, s);
	range.setEnd(node, e);
	const rects = range.getClientRects();
	for (let i = 0; i < rects.length; i++) {
		const r = rects[i]!;
		if (r.height > 0) return (r.top + r.bottom) / 2;
	}
	const box = range.getBoundingClientRect();
	return box.height > 0 ? (box.top + box.bottom) / 2 : null;
}

function textNodeYBounds(range: Range, node: Text, rawLen: number): { min: number; max: number } | null {
	if (rawLen <= 0) return null;
	range.setStart(node, 0);
	range.setEnd(node, rawLen);
	const rects = range.getClientRects();
	let min = Infinity;
	let max = -Infinity;
	for (let i = 0; i < rects.length; i++) {
		const r = rects[i]!;
		if (r.height <= 0) continue;
		const y = (r.top + r.bottom) / 2;
		if (y < min) min = y;
		if (y > max) max = y;
	}
	return min <= max ? { min, max } : null;
}

function splitWrappedTextNode(doc: Document, node: Text, baseOffset: number, fallbackY: number, tol: number): VisualLine[] {
	const raw = node.nodeValue ?? "";
	if (!raw.length) return [];
	const hasZws = raw.includes("\u200b");
	const plainAt = (i: number) => (hasZws ? cleanText(raw.slice(0, i)).length : i);
	const range = doc.createRange();
	const runs: VisualLine[] = [];
	let pos = 0;
	let prevY = fallbackY;

	while (pos < raw.length) {
		let lineY = charMidY(range, node, raw, pos);
		if (lineY === null) {
			for (let probe = stepCharEnd(raw, pos); probe < raw.length; probe = stepCharEnd(raw, probe)) {
				lineY = charMidY(range, node, raw, probe);
				if (lineY !== null) break;
			}
			if (lineY === null) lineY = prevY;
		}
		prevY = lineY;

		let lo = pos;
		let hi = raw.length - 1;
		let best = pos;
		while (lo <= hi) {
			const mid = snapCharStart(raw, (lo + hi) >> 1);
			let y = charMidY(range, node, raw, mid);
			if (y === null) {
				for (let p = stepCharEnd(raw, mid); p <= hi; p = stepCharEnd(raw, p)) {
					y = charMidY(range, node, raw, p);
					if (y !== null) break;
				}
			}
			if (y === null || Math.abs(y - lineY) <= tol) {
				best = mid;
				lo = stepCharEnd(raw, mid);
			} else {
				hi = mid - 1;
			}
		}

		const nextPos = stepCharEnd(raw, best);
		runs.push({ start: baseOffset + plainAt(pos), end: baseOffset + plainAt(nextPos), y: lineY });
		pos = nextPos;
	}
	return runs;
}

function measureVisualLines(root: HTMLElement, line: HardLine): VisualLine[] {
	if (line.items.length === 0) return [{ start: line.start, end: line.end, y: 0 }];
	const doc = root.ownerDocument;
	const view = doc.defaultView;
	const lh = (view ? Number.parseFloat(view.getComputedStyle(root).lineHeight) : Number.NaN) || 24;
	const tol = lh * 0.5;
	const probeRange = doc.createRange();

	// Fast check: if all items on this hard line share one visual line (or layout is unmeasured, e.g. happy-dom), skip splitting.
	let minY = Infinity;
	let maxY = -Infinity;
	const bounds: Array<{ min: number; max: number } | null> = [];
	for (const item of line.items) {
		let b: { min: number; max: number } | null = null;
		if (item.kind === "token") {
			const r = item.node.getBoundingClientRect();
			if (r.height > 0) {
				const y = (r.top + r.bottom) / 2;
				b = { min: y, max: y };
			}
		} else {
			b = textNodeYBounds(probeRange, item.node, (item.node.nodeValue ?? "").length);
		}
		bounds.push(b);
		if (b) {
			if (b.min < minY) minY = b.min;
			if (b.max > maxY) maxY = b.max;
		}
	}
	if (minY > maxY || maxY - minY <= tol) {
		return [{ start: line.start, end: line.end, y: minY <= maxY ? (minY + maxY) / 2 : 0 }];
	}

	// Hard line soft-wraps: build per-visual-line runs and merge adjacent runs sharing the same visual row.
	const runs: VisualLine[] = [];
	let lastY = minY;
	for (let i = 0; i < line.items.length; i++) {
		const item = line.items[i]!;
		const b = bounds[i];
		if (item.kind === "token") {
			const y = b ? b.min : lastY;
			lastY = y;
			runs.push({ start: item.start, end: item.end, y });
		} else {
			if (item.start === item.end) continue;
			if (!b || b.max - b.min <= tol) {
				const y = b ? (b.min + b.max) / 2 : lastY;
				lastY = y;
				runs.push({ start: item.start, end: item.end, y });
			} else {
				const split = splitWrappedTextNode(doc, item.node, item.start, lastY, tol);
				for (const r of split) {
					lastY = r.y;
					runs.push(r);
				}
			}
		}
	}
	if (runs.length === 0) return [{ start: line.start, end: line.end, y: minY }];

	const merged: VisualLine[] = [runs[0]!];
	for (let i = 1; i < runs.length; i++) {
		const cur = runs[i]!;
		const prev = merged[merged.length - 1]!;
		if (Math.abs(cur.y - prev.y) <= tol) {
			prev.end = cur.end;
		} else {
			merged.push({ ...cur });
		}
	}
	return merged;
}

function pickVisualLineIndex(
	root: HTMLElement,
	sel: Selection,
	visualLines: readonly VisualLine[],
	focusPos: number,
	wrapHint: WrapAffinity | null,
): number {
	const last = visualLines.length - 1;
	if (last <= 0) return 0;
	if (focusPos <= visualLines[0]!.start) return 0;
	if (focusPos >= visualLines[last]!.end) return last;

	for (let i = 0; i <= last; i++) {
		const v = visualLines[i]!;
		if (focusPos > v.start && focusPos < v.end) return i;
		if (focusPos === v.end && i < last && focusPos === visualLines[i + 1]!.start) {
			if (wrapHint && wrapHint.pos === focusPos) {
				return wrapHint.side === "start" ? i + 1 : i;
			}
			if (sel.focusNode && root.contains(sel.focusNode)) {
				const r = root.ownerDocument.createRange();
				r.setStart(sel.focusNode, sel.focusOffset);
				r.collapse(true);
				const cr = r.getClientRects()[0] ?? r.getBoundingClientRect();
				if (cr && cr.height > 0) {
					const cy = (cr.top + cr.bottom) / 2;
					return Math.abs(cy - visualLines[i + 1]!.y) < Math.abs(cy - v.y) ? i + 1 : i;
				}
				if (sel.focusNode === root) {
					const nextChild = root.childNodes[sel.focusOffset];
					if (nextChild && isTokenEl(nextChild)) {
						const chipRect = nextChild.getBoundingClientRect();
						if (chipRect.height > 0) {
							const cy = (chipRect.top + chipRect.bottom) / 2;
							return Math.abs(cy - visualLines[i + 1]!.y) < Math.abs(cy - v.y) ? i + 1 : i;
						}
					}
				}
			}
			return i;
		}
	}
	return last;
}

interface CaretBounds {
	top: number;
	bottom: number;
	height: number;
}

function rectToBounds(r: DOMRect | undefined | null): CaretBounds | null {
	return r && r.height > 0 ? { top: r.top, bottom: r.bottom, height: r.height } : null;
}

function measureTextCaret(doc: Document, node: Text, offset: number): CaretBounds | null {
	const raw = node.nodeValue ?? "";
	const clamped = Math.max(0, Math.min(offset, raw.length));
	const r = doc.createRange();
	r.setStart(node, clamped);
	r.collapse(true);
	const collapsed = rectToBounds(r.getClientRects()[0]) ?? rectToBounds(r.getBoundingClientRect());
	if (collapsed) return collapsed;
	// WebKit/iOS Safari can return a 0x0 rect for a collapsed Range at text boundaries; probe an adjacent character.
	if (raw.length > 0) {
		if (clamped < raw.length) {
			const s = snapCharStart(raw, clamped);
			const e = stepCharEnd(raw, s);
			r.setStart(node, s);
			r.setEnd(node, e);
		} else {
			const s = snapCharStart(raw, clamped - 1);
			r.setStart(node, s);
			r.setEnd(node, clamped);
		}
		const probed = rectToBounds(r.getClientRects()[0]) ?? rectToBounds(r.getBoundingClientRect());
		if (probed) return probed;
	}
	return null;
}

function sliceEdgeLine(bounds: CaretBounds, edge: "start" | "end", scaledLine: number): CaretBounds {
	if (bounds.height <= scaledLine) return bounds;
	return edge === "start"
		? { top: bounds.top, bottom: bounds.top + scaledLine, height: scaledLine }
		: { top: bounds.bottom - scaledLine, bottom: bounds.bottom, height: scaledLine };
}

function measureElementEdge(
	root: HTMLElement,
	el: HTMLElement,
	edge: "start" | "end",
	contentOriginTop: number,
	padTop: number,
	padBottom: number,
	lineHeight: number,
	scale: number,
): CaretBounds | null {
	const scaledLine = lineHeight * scale;
	if (el.dataset?.token === undefined && el.tagName !== "BR" && el.childNodes.length > 0) {
		const inner = measureCaretBounds(
			root,
			el,
			edge === "start" ? 0 : el.childNodes.length,
			contentOriginTop,
			padTop,
			padBottom,
			lineHeight,
			scale,
		);
		if (inner) return inner;
	}
	const box = rectToBounds(el.getBoundingClientRect());
	return box ? sliceEdgeLine(box, edge, scaledLine) : null;
}

function isEmptyRoot(root: HTMLElement): boolean {
	for (let i = 0; i < root.childNodes.length; i++) {
		const c = root.childNodes[i]!;
		if (c.nodeType !== 3 || (c.nodeValue ?? "").length > 0) return false;
	}
	return true;
}

function measureCaretBounds(
	root: HTMLElement,
	node: Node,
	offset: number,
	contentOriginTop: number,
	padTop: number,
	padBottom: number,
	lineHeight: number,
	scale: number,
): CaretBounds | null {
	const doc = root.ownerDocument;
	const scaledLine = lineHeight * scale;
	if (node.nodeType === 3) {
		const hit = measureTextCaret(doc, node as Text, offset);
		if (hit) return hit;
		const parent = node.parentElement;
		if (parent === root && isEmptyRoot(root)) {
			const top = contentOriginTop + (padTop - root.scrollTop) * scale;
			return { top, bottom: top + scaledLine, height: scaledLine };
		}
		const pBox = parent && parent !== root ? rectToBounds(parent.getBoundingClientRect()) : null;
		return pBox ? sliceEdgeLine(pBox, offset === 0 ? "start" : "end", scaledLine) : null;
	}
	if (node.nodeType !== 1) return null;

	const el = node as HTMLElement;
	const kids = el.childNodes;
	const clamped = Math.max(0, Math.min(offset, kids.length));
	const child = kids[clamped];

	// Trailing sentinel <br> marks the empty last line; derive its bounds from scrollHeight so WebKit 0x0 <br> rects still reach the bottom.
	if (el === root && child && isSentinelBr(child)) {
		const bottom = contentOriginTop + (root.scrollHeight - root.scrollTop - padBottom) * scale;
		return { top: bottom - scaledLine, bottom, height: scaledLine };
	}

	if (child) {
		if (child.nodeType === 3) {
			const hit = measureTextCaret(doc, child as Text, 0);
			if (hit) return hit;
		} else if (child.nodeType === 1) {
			const hit = measureElementEdge(root, child as HTMLElement, "start", contentOriginTop, padTop, padBottom, lineHeight, scale);
			if (hit) return hit;
		}
		const r = doc.createRange();
		r.setStart(el, clamped);
		r.collapse(true);
		const rangeHit = rectToBounds(r.getClientRects()[0]) ?? rectToBounds(r.getBoundingClientRect());
		if (rangeHit) return rangeHit;

		// WebKit fallback for a 0x0 non-sentinel <br>: use single-line wrapper box if alone, or count back to the nearest anchor.
		if (isBr(child)) {
			if (el !== root && kids.length === 1) {
				const wrapHit = rectToBounds(el.getBoundingClientRect());
				if (wrapHit) return sliceEdgeLine(wrapHit, "start", scaledLine);
			}
			let brCount = 0;
			let idx = clamped - 1;
			while (idx >= 0 && isBr(kids[idx]!)) {
				brCount += 1;
				const prevBr = rectToBounds((kids[idx] as HTMLElement).getBoundingClientRect());
				if (prevBr) {
					const top = prevBr.top + brCount * scaledLine;
					return { top, bottom: top + prevBr.height, height: prevBr.height };
				}
				idx -= 1;
			}
			if (idx < 0) {
				if (el === root) {
					const top = contentOriginTop + (padTop - root.scrollTop) * scale + brCount * scaledLine;
					return { top, bottom: top + scaledLine, height: scaledLine };
				}
				const wrapHit = rectToBounds(el.getBoundingClientRect());
				if (wrapHit) {
					const top = wrapHit.top + brCount * scaledLine;
					return { top, bottom: top + scaledLine, height: scaledLine };
				}
			} else {
				const anchor = kids[idx]!;
				const anchorBounds =
					anchor.nodeType === 3
						? measureTextCaret(doc, anchor as Text, (anchor.nodeValue ?? "").length)
						: anchor.nodeType === 1
							? measureElementEdge(root, anchor as HTMLElement, "end", contentOriginTop, padTop, padBottom, lineHeight, scale)
							: null;
				if (anchorBounds) {
					if (brCount === 0) return anchorBounds;
					const top = anchorBounds.top + brCount * scaledLine;
					return { top, bottom: top + anchorBounds.height, height: anchorBounds.height };
				}
			}
		}
	}

	// Caret after the last child of `el` (or inside an empty browser-inserted wrapper like <div>).
	const prev = clamped > 0 ? kids[clamped - 1] : undefined;
	if (prev) {
		if (prev.nodeType === 3) {
			const hit = measureTextCaret(doc, prev as Text, (prev.nodeValue ?? "").length);
			if (hit) return hit;
		} else if (prev.nodeType === 1) {
			if (isBr(prev)) {
				if (el === root) {
					const bottom = contentOriginTop + (root.scrollHeight - root.scrollTop - padBottom) * scale;
					return { top: bottom - scaledLine, bottom, height: scaledLine };
				}
				const wrapHit = rectToBounds(el.getBoundingClientRect());
				return wrapHit ? sliceEdgeLine(wrapHit, "end", scaledLine) : null;
			}
			const hit = measureElementEdge(root, prev as HTMLElement, "end", contentOriginTop, padTop, padBottom, lineHeight, scale);
			if (hit) return hit;
		}
	}
	if (el !== root) {
		const wrapHit = rectToBounds(el.getBoundingClientRect());
		return wrapHit ? sliceEdgeLine(wrapHit, clamped === 0 ? "start" : "end", scaledLine) : null;
	}
	if (isEmptyRoot(root)) {
		const top = contentOriginTop + (padTop - root.scrollTop) * scale;
		return { top, bottom: top + scaledLine, height: scaledLine };
	}
	return null;
}

/** The vertical edges of the caret's own line, in CSS px, from the measurement `scrollCaretIntoView` uses. */
export interface CaretLineRect {
	top: number;
	bottom: number;
}

/**
 * The line box the caret sits in, inside `root`'s visible box. Reading the Selection's own client rects is not enough: a
 * collapsed range reports none on an empty last line (before the sentinel `<br>`) and a chip's box beside a chip, so the
 * caret is resolved to a node and measured like `scrollCaretIntoView` does. `null` when the selection is elsewhere.
 */
export function caretLineRect(root: HTMLElement): CaretLineRect | null {
	const sel = root.ownerDocument.getSelection();
	if (!sel || sel.rangeCount === 0) return null;
	const range = sel.getRangeAt(0);
	if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null;
	const view = root.ownerDocument.defaultView;
	const cs = view ? view.getComputedStyle(root) : null;
	const padTop = Number.parseFloat(cs?.paddingTop ?? "") || 0;
	const padBottom = Number.parseFloat(cs?.paddingBottom ?? "") || 0;
	const borderTop = Number.parseFloat(cs?.borderTopWidth ?? "") || 0;
	const borderBottom = Number.parseFloat(cs?.borderBottomWidth ?? "") || 0;
	const lineHeight = Number.parseFloat(cs?.lineHeight ?? "") || 24;
	const r = root.getBoundingClientRect();
	if (r.height <= 0) return null;
	const layoutH = root.clientHeight + borderTop + borderBottom;
	const rawScale = layoutH > 0 ? r.height / layoutH : 1;
	const scale = Number.isFinite(rawScale) && rawScale > 0 ? rawScale : 1;
	const caret = measureCaretBounds(root, range.startContainer, range.startOffset, r.top + borderTop * scale, padTop, padBottom, lineHeight, scale);
	if (!caret) return null;
	return { top: caret.top, bottom: caret.bottom };
}

/**
 * Keep the active caret (or an explicit plain-text `focusPos`) inside `root`'s visible scrollport with its top/bottom
 * padding preserved, and account for visualViewport occlusion (e.g. iOS soft keyboard shrinking visualViewport without
 * resizing the layout viewport). Safe to call during IME composition when `focusPos` is omitted.
 */
export function scrollCaretIntoView(root: HTMLElement, focusPos?: number): void {
	const view = root.ownerDocument.defaultView;
	const vv = view?.visualViewport;
	const vvActive = Boolean(
		vv && vv.height > 0 && (vv.scale ?? 1) <= 1.01 && (vv.height < view!.innerHeight - 1 || vv.offsetTop > 0.5),
	);
	const canScrollRoot = root.scrollHeight > root.clientHeight;
	if (!canScrollRoot && !vvActive) return;

	const rootRect = root.getBoundingClientRect();
	if (rootRect.height <= 0) return;

	let node: Node;
	let offset: number;
	if (focusPos !== undefined) {
		const pt = offsetToPoint(root, Math.max(0, focusPos));
		node = pt.node;
		offset = pt.offset;
	} else {
		const sel = root.ownerDocument.getSelection();
		if (!sel || sel.rangeCount === 0) return;
		if (sel.focusNode && root.contains(sel.focusNode)) {
			node = sel.focusNode;
			offset = sel.focusOffset;
		} else {
			const r = sel.getRangeAt(0);
			if (!root.contains(r.endContainer)) return;
			node = r.endContainer;
			offset = r.endOffset;
		}
	}

	const cs = view ? view.getComputedStyle(root) : null;
	const padTop = Number.parseFloat(cs?.paddingTop ?? "") || 0;
	const padBottom = Number.parseFloat(cs?.paddingBottom ?? "") || 0;
	const borderTop = Number.parseFloat(cs?.borderTopWidth ?? "") || 0;
	const borderBottom = Number.parseFloat(cs?.borderBottomWidth ?? "") || 0;
	const lineHeight = Number.parseFloat(cs?.lineHeight ?? "") || 24;
	const layoutH = root.clientHeight + borderTop + borderBottom;
	const rawScale = layoutH > 0 ? rootRect.height / layoutH : 1;
	const scale = Number.isFinite(rawScale) && rawScale > 0 ? rawScale : 1;
	const contentOriginTop = rootRect.top + borderTop * scale;

	const caret = measureCaretBounds(root, node, offset, contentOriginTop, padTop, padBottom, lineHeight, scale);
	if (!caret) return;

	const scaledPadTop = (padTop + borderTop) * scale;
	const scaledPadBottom = (padBottom + borderBottom) * scale;
	const scaledLine = lineHeight * scale;
	const halfLeading = Math.max(0, (scaledLine - caret.height) / 2);
	const lineTop = caret.top - halfLeading;
	const lineBottom = caret.bottom + halfLeading;
	const vvTop = vvActive ? vv!.offsetTop : 0;
	const vvBottom = vvActive ? vv!.offsetTop + vv!.height : Number.POSITIVE_INFINITY;
	const prevScrollTop = root.scrollTop;

	if (canScrollRoot) {
		const usableH = rootRect.height - scaledPadTop - scaledPadBottom;
		let viewTop = usableH >= scaledLine ? rootRect.top + scaledPadTop : rootRect.top + borderTop * scale;
		let viewBottom = usableH >= scaledLine ? rootRect.bottom - scaledPadBottom : rootRect.bottom - borderBottom * scale;
		if (vvActive) {
			const visTop = vvTop > rootRect.top ? Math.max(viewTop, vvTop + scaledPadTop) : viewTop;
			const visBottom = vvBottom < rootRect.bottom ? Math.min(viewBottom, vvBottom - scaledPadBottom) : viewBottom;
			if (visBottom - visTop >= scaledLine) {
				viewTop = visTop;
				viewBottom = visBottom;
			} else {
				const tightTop = Math.max(rootRect.top + borderTop * scale, vvTop);
				const tightBottom = Math.min(rootRect.bottom - borderBottom * scale, vvBottom);
				if (tightBottom - tightTop >= scaledLine) {
					viewTop = tightTop;
					viewBottom = tightBottom;
				}
			}
		}
		const maxScrollTop = Math.max(0, root.scrollHeight - root.clientHeight);
		if (lineTop < viewTop) {
			root.scrollTop = Math.max(0, root.scrollTop - (viewTop - lineTop) / scale);
		} else if (lineBottom > viewBottom) {
			root.scrollTop = Math.min(maxScrollTop, root.scrollTop + (lineBottom - viewBottom) / scale);
		}
	}

	// If the caret still sits outside the visualViewport (e.g. short draft with no internal scroll, or already at maxScrollTop),
	// ask the browser to pan/scroll the composer host into view above the soft keyboard.
	if (vvActive) {
		const scrolled = root.scrollTop - prevScrollTop;
		const afterTop = lineTop - scrolled * scale;
		const afterBottom = lineBottom - scrolled * scale;
		if (afterBottom > vvBottom || afterTop < vvTop) {
			const host = root.closest<HTMLElement>('[data-part="composer.box"]') ?? root;
			host.scrollIntoView?.({ block: "nearest", inline: "nearest" });
		}
	}
}

/**
 * Move (or Shift-extend) the selection to a visual line or document edge inside `root`.
 * Runs only when `root` has a flat normalised child list containing at least one `[data-token]` chip; returns
 * `{ handled: false, affinity: null }` otherwise so plain-text editors keep native browser behaviour.
 */
export function moveEditorEdge(
	root: HTMLElement,
	target: EdgeNavTarget,
	extend: boolean,
	wrapHint: WrapAffinity | null = null,
): { handled: boolean; affinity: WrapAffinity | null } {
	if (!root.querySelector("[data-token]")) return { handled: false, affinity: null };
	const sel = root.ownerDocument.getSelection();
	if (!sel || sel.rangeCount === 0 || !sel.focusNode || !sel.anchorNode) return { handled: false, affinity: null };
	if (!root.contains(sel.focusNode) || !root.contains(sel.anchorNode)) return { handled: false, affinity: null };
	for (let i = 0; i < root.childNodes.length; i++) {
		const child = root.childNodes[i]!;
		if (child.nodeType !== 3 && !isTokenEl(child) && !isBr(child)) return { handled: false, affinity: null };
	}

	const anchorPos = pointToOffset(root, sel.anchorNode, sel.anchorOffset);
	const focusPos = sel.isCollapsed ? anchorPos : pointToOffset(root, sel.focusNode, sel.focusOffset);

	if (target === "doc-start" || target === "doc-end") {
		const nextPos = target === "doc-start" ? 0 : readEditorText(root).length;
		setDirectionalSelection(root, extend ? anchorPos : nextPos, nextPos);
		root.scrollTop = target === "doc-start" ? 0 : root.scrollHeight;
		return { handled: true, affinity: null };
	}

	const hardLine = findHardLine(root, focusPos);
	const visualLines = measureVisualLines(root, hardLine);
	const idx = pickVisualLineIndex(root, sel, visualLines, focusPos, wrapHint);
	const cur = visualLines[idx]!;
	const nextPos = target === "line-start" ? cur.start : cur.end;
	setDirectionalSelection(root, extend ? anchorPos : nextPos, nextPos);
	scrollCaretIntoView(root, nextPos);

	const affinity: WrapAffinity | null =
		target === "line-start" && idx > 0
			? { pos: nextPos, side: "start" }
			: target === "line-end" && idx < visualLines.length - 1
				? { pos: nextPos, side: "end" }
				: null;
	return { handled: true, affinity };
}

type ExpectedNode =
	| { type: "text"; value: string }
	| { type: "br"; sentinel: boolean }
	| { type: "token"; kind: Exclude<ComposerPart["kind"], "text">; token: string; label?: string };

function expectedNodes(parts: readonly ComposerPart[]): ExpectedNode[] {
	const out: ExpectedNode[] = [];
	for (const p of parts) {
		if (p.kind === "text") {
			const lines = p.text.split("\n");
			for (let i = 0; i < lines.length; i++) {
				if (i > 0) out.push({ type: "br", sentinel: false });
				if (lines[i]!) out.push({ type: "text", value: lines[i]! });
			}
		} else {
			out.push({ type: "token", kind: p.kind, token: p.text, label: p.kind === "model" ? p.name : undefined });
		}
	}
	// A trailing newline needs a sentinel <br> so the browser renders the empty last line and lets the caret sit there.
	if (out.length > 0 && out[out.length - 1]!.type === "br") {
		out.push({ type: "br", sentinel: true });
	}
	return out;
}

/** True when `root`'s current children already match the flat node sequence for `parts` (no DOM write needed). */
export function domMatchesParts(root: HTMLElement, parts: readonly ComposerPart[]): boolean {
	const expected = expectedNodes(parts);
	const kids = root.childNodes;
	if (kids.length !== expected.length) return false;
	for (let i = 0; i < expected.length; i++) {
		const exp = expected[i]!;
		const node = kids[i]!;
		if (exp.type === "text") {
			if (node.nodeType !== 3 || node.nodeValue !== exp.value) return false;
		} else if (exp.type === "br") {
			if (!isBr(node) || isSentinelBr(node) !== exp.sentinel) return false;
		} else {
			if (!isTokenEl(node) || node.dataset.token !== exp.token || node.dataset.kind !== exp.kind || node.dataset.label !== exp.label) return false;
		}
	}
	return true;
}

function makeIconSvg(doc: Document, name: IconName): SVGSVGElement {
	const svg = doc.createElementNS(SVG_NS, "svg");
	svg.setAttribute("class", "ic");
	svg.setAttribute("viewBox", "0 0 24 24");
	svg.setAttribute("aria-hidden", "true");
	const path = doc.createElementNS(SVG_NS, "path");
	path.setAttribute("d", ICON_PATHS[name]);
	svg.appendChild(path);
	return svg;
}

function makeChip(doc: Document, kind: Exclude<ComposerPart["kind"], "text">, token: string, modelLabel?: string): HTMLSpanElement {
	const chip = doc.createElement("span");
	const variant = kind === "prompt" || kind === "mcp" ? "skill" : kind;
	chip.className = `tok ${variant}`;
	chip.contentEditable = "false";
	chip.dataset.token = token;
	chip.dataset.kind = kind;

	if (kind === "model" || kind === "mention") {
		const logo = doc.createElement("span");
		logo.className = "model-logo";
		chip.appendChild(logo);
	}
	if (kind === "model") {
		chip.dataset.tip = token.slice(2, -1);
		if (modelLabel) chip.dataset.label = modelLabel;
		const label = doc.createElement("span");
		label.className = "tlabel";
		label.textContent = modelLabel ?? chip.dataset.tip;
		chip.appendChild(label);
	} else if (kind === "image" || kind === "attachment") {
		chip.appendChild(makeIconSvg(doc, kind === "image" ? "image" : "attach"));
		const label = doc.createElement("span");
		label.className = "tlabel";
		label.textContent = token.slice(1);
		chip.appendChild(label);
	} else if (kind === "file") {
		chip.appendChild(makeIconSvg(doc, "file"));
		const raw = token.slice(1);
		const ref = splitFileRef(raw);
		const suffix = formatFileLine(ref.line, ref.endLine);
		const fp = splitFilePath(ref.path);
		if (fp) {
			const wrap = doc.createElement("span");
			wrap.className = "path";
			const dir = doc.createElement("span");
			dir.className = "dir";
			dir.textContent = fp.dir;
			const base = doc.createElement("span");
			base.className = "base";
			base.textContent = `${fp.base}${suffix}`;
			wrap.appendChild(dir);
			wrap.appendChild(base);
			chip.appendChild(wrap);
		} else {
			const label = doc.createElement("span");
			label.className = "tlabel";
			label.textContent = raw;
			chip.appendChild(label);
		}
	} else if (kind === "skill" || kind === "prompt" || kind === "command" || kind === "mcp") {
		chip.appendChild(makeIconSvg(doc, kind === "mcp" ? "plug" : kind === "skill" ? "skill" : "prompt"));
		const label = doc.createElement("span");
		label.className = "tlabel";
		label.textContent = token;
		chip.appendChild(label);
	} else {
		const label = doc.createElement("span");
		label.className = "tlabel";
		label.textContent = token;
		chip.appendChild(label);
	}
	return chip;
}

/** Reconcile `root`'s child nodes to match `parts` as a flat list of Text, `<br>`, and atomic `.tok` chips. */
export function renderEditorDom(root: HTMLElement, parts: readonly ComposerPart[]): void {
	if (domMatchesParts(root, parts)) return;
	const doc = root.ownerDocument;
	const expected = expectedNodes(parts);
	const frag = doc.createDocumentFragment();
	for (const exp of expected) {
		if (exp.type === "text") {
			frag.appendChild(doc.createTextNode(exp.value));
		} else if (exp.type === "br") {
			const br = doc.createElement("br");
			if (exp.sentinel) br.dataset.sentinel = "";
			frag.appendChild(br);
		} else {
			frag.appendChild(makeChip(doc, exp.kind, exp.token, exp.label));
		}
	}
	root.replaceChildren(frag);
}
