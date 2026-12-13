import { schedule, unschedule } from "./frame";
import { fontSpecOf, measureTextWidth, onFontsLoaded } from "./text-measure";

/** Shared ResizeObserver so mounting many cards does not create hundreds of observer instances. */
const roCallbacks = new WeakMap<Element, Set<() => void>>();
let sharedRo: ResizeObserver | null = null;
function observeResize(el: Element, cb: () => void): () => void {
	if (typeof ResizeObserver !== "function") return () => {};
	if (!sharedRo) {
		sharedRo = new ResizeObserver((entries) => {
			for (const entry of entries) {
				const set = roCallbacks.get(entry.target);
				if (set) for (const fn of set) fn();
			}
		});
	}
	let set = roCallbacks.get(el);
	if (!set) {
		set = new Set();
		roCallbacks.set(el, set);
		sharedRo.observe(el);
	}
	set.add(cb);
	return () => {
		const cur = roCallbacks.get(el);
		if (!cur) return;
		cur.delete(cb);
		if (!cur.size) {
			roCallbacks.delete(el);
			sharedRo?.unobserve(el);
		}
	};
}

/**
 * Svelte actions that fit a line of text into its row: `tail` elides the start of a path, `marquee` lets an overlong
 * title scroll past on hover. Both re-measure when the row is resized.
 */

/** The forms of a path `tail` tries, longest first: the whole path, then `…` plus ever fewer whole folders. Never a piece of a folder name. */
export function tailCandidates(full: string): string[] {
	const out = [full];
	for (const m of full.matchAll(/[\\/]/g)) if (m.index! > 0) out.push(`…${full.slice(m.index!)}`);
	return out;
}

function splitPathSegs(p: string): string[] {
	if (!p) return [];
	if (p === "/") return ["/"];
	return p.split(/[\\/]/).filter(Boolean);
}

function endsWithSegs(segs: readonly string[], suffix: readonly string[]): boolean {
	if (segs.length < suffix.length) return false;
	const off = segs.length - suffix.length;
	for (let i = 0; i < suffix.length; i++) if (segs[off + i] !== suffix[i]) return false;
	return true;
}

/**
 * Candidate display strings for a path that has twin peers, ordered longest-first, excluding any shortened suffix that
 * would collide with a peer. With `compact` (default true, for dim parent paths beside a folder name), shared trailing
 * folders after the distinguishing segment (`~/a/sub` vs `~/b/sub`) can collapse to `a/…` vs `b/…`; with `compact: false`
 * (for primary names like a worktree subpath), it stops at the shortest unique slice (`a/sub`) so CSS ellipsis keeps both ends clear.
 */
export function twinParentCandidates(full: string, peers: readonly string[], options?: { compact?: boolean }): string[] {
	if (!full) return [""];
	const other = peers.filter(Boolean);
	if (!other.length) return tailCandidates(full);
	const compactMode = options?.compact ?? true;
	const sep = full.includes("\\") ? "\\" : "/";
	const segs = splitPathSegs(full);
	const peerSegs = other.map(splitPathSegs);
	const peerTails = new Set<string>();
	for (const p of other) for (const c of tailCandidates(p)) peerTails.add(c);
	const unique = tailCandidates(full).filter((c) => {
		if (peerTails.has(c)) return false;
		if (c.startsWith("…/") || c.startsWith("…\\")) {
			const tailSegs = splitPathSegs(c.slice(2));
			if (tailSegs.length && peerSegs.some((ps) => endsWithSegs(ps, tailSegs))) return false;
		}
		return true;
	});
	if (!unique.length) return [full];
	const out = [...unique];
	const push = (s: string) => {
		if (s && !out.includes(s)) out.push(s);
	};
	// Find the shortest trailing segment slice unique among peers.
	let start = -1;
	for (let i = segs.length - 1; i >= 0; i--) {
		const slice = segs.slice(i);
		if (!peerSegs.some((ps) => endsWithSegs(ps, slice))) {
			start = i;
			break;
		}
	}
	if (start >= 0) {
		// When the distinguishing segment is the very first segment, `full` is already in `out` (with its leading `/` or `\\`).
		if (start > 0) {
			const bare = segs.slice(start).join(sep);
			if (!other.includes(bare)) push(bare);
		}
		// If peers share trailing folders after the distinguishing segment (`~/a/sub` vs `~/b/sub`), elide that shared tail.
		// Never emit `seg/…` if any peer also contains `seg` before its last segment (e.g. `~/a/y/x` vs `~/a/x`, or `~/a/b` vs `~/b`).
		if (compactMode && start < segs.length - 1) {
			const seg = segs[start]!;
			const compact = `${seg}${sep}…`;
			const collides = peerSegs.some((ps) => ps.slice(0, -1).includes(seg)) || other.includes(compact);
			if (!collides) push(compact);
		}
	}
	return out;
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}

/**
 * A path too long for its row keeps its end and drops whole folders from the start: `…/pipaya`. When not even the last folder
 * fits, the row shows nothing: half a folder name (`…rkspace`) says less than no name (the full path stays in the tooltip).
 */
export function tail(node: HTMLElement, text: string) {
	return fitTail(node, text, false);
}

/** Like `tail`, but the last folder always shows: when even it is too wide the row ends it with the CSS ellipsis instead of going blank. */
export function tailKeepLast(node: HTMLElement, text: string | readonly string[]) {
	return fitTail(node, text, true);
}

const pxNum = (v: string | null | undefined) => {
	const n = Number.parseFloat(v ?? "");
	return Number.isFinite(n) ? n : 0;
};

/**
 * Update a text-only element in place by mutating its existing `Text` node's `.data` instead of replacing
 * `textContent`. Assigning `textContent` destroys and re-inserts a `#text` node, which triggers `childList`
 * MutationObservers and Chromium's ancestor `:has()` invalidation cascade during live resizes.
 */
function setText(node: HTMLElement, text: string) {
	if (node.childNodes.length === 1 && node.firstChild?.nodeType === 3) {
		const t = node.firstChild as Text;
		if (t.data !== text) t.data = text;
		return;
	}
	if (node.textContent !== text) node.textContent = text;
}

/**
 * Available content width for `node` in px without mutating its `textContent`.
 * Flex-grow / block boxes already report their full budget in `clientWidth`; shrink-to-fit boxes
 * (e.g. `.wp` inside inline-flex `.where`, or `flex: 0 1 auto` `.dname` inside `.dlabel`) derive their
 * maximum width from their parent / grandparent so shortened text can expand again when the container widens.
 */
function availableWidth(node: HTMLElement, cs: CSSStyleDeclaration = getComputedStyle(node)): number {
	const parent = node.parentElement;
	if (!parent) return node.clientWidth;
	const parentCs = getComputedStyle(parent);
	const parentDisplay = parentCs.display;
	const isFlexParent = parentDisplay === "flex" || parentDisplay === "inline-flex";
	const isInlineShrinkParent = parentDisplay === "inline-flex" || parentDisplay === "inline-grid" || parentDisplay === "inline-block";

	// Fast path: flex-grow child inside a non-inline-shrink flex container (e.g. `.dparent`, `.path`) already fills its budget.
	if (isFlexParent && !isInlineShrinkParent && pxNum(cs.flexGrow) > 0) {
		return node.clientWidth;
	}
	if (!isFlexParent && !isInlineShrinkParent) {
		return node.clientWidth;
	}

	const selfInset = Math.max(0, node.offsetWidth - node.clientWidth);
	const grand = parent.parentElement;
	const grandCs = grand ? getComputedStyle(grand) : null;
	const isColumnFlexGrand =
		grandCs !== null &&
		(grandCs.display === "flex" || grandCs.display === "inline-flex") &&
		grandCs.flexDirection.startsWith("column");
	const parentAlign = parentCs.alignSelf === "auto" ? (grandCs?.alignItems ?? "stretch") : parentCs.alignSelf;
	// A child of a column flex container with `align-self: flex-start` (e.g. Header `.where`) blockifies `inline-flex`
	// to `flex` while still shrinking to fit its content width up to the grandparent's width.
	const parentShrinksToContent =
		isInlineShrinkParent || (isColumnFlexGrand && parentAlign !== "stretch" && parentAlign !== "normal");

	if (parentShrinksToContent) {
		if (!grand || !grandCs) return node.clientWidth;
		const grandInner = grand.clientWidth - pxNum(grandCs.paddingLeft) - pxNum(grandCs.paddingRight);
		const negMargin = -Math.min(0, pxNum(parentCs.marginLeft)) - Math.min(0, pxNum(parentCs.marginRight));
		let maxParent = grandInner + negMargin;
		if (parentCs.maxWidth && parentCs.maxWidth.endsWith("px")) {
			const mw = pxNum(parentCs.maxWidth);
			if (mw > 0) maxParent = Math.min(maxParent, mw);
		}
		const other = Math.max(0, parent.offsetWidth - node.offsetWidth);
		return Math.max(0, maxParent - other - selfInset);
	}

	// Block-level flex parent where `node` is shrink-to-fit (`flex: 0 1 auto`, e.g. `.dname` beside `.dparent`).
	const parentInner = parent.clientWidth - pxNum(parentCs.paddingLeft) - pxNum(parentCs.paddingRight);
	const gap = pxNum(parentCs.columnGap && parentCs.columnGap !== "normal" ? parentCs.columnGap : parentCs.gap);
	let visibleCount = 0;
	let sibMin = 0;
	for (let i = 0; i < parent.children.length; i++) {
		const child = parent.children[i] as HTMLElement;
		const childCs = getComputedStyle(child);
		if (childCs.display === "none" || childCs.position === "absolute" || childCs.position === "fixed") continue;
		visibleCount++;
		if (child === node) {
			sibMin += pxNum(childCs.marginLeft) + pxNum(childCs.marginRight);
			continue;
		}
		const w = childCs.flexShrink === "0" ? child.offsetWidth : Math.max(0, pxNum(childCs.minWidth));
		sibMin += w + pxNum(childCs.marginLeft) + pxNum(childCs.marginRight);
	}
	const gaps = visibleCount > 1 ? gap * (visibleCount - 1) : 0;
	return Math.max(0, parentInner - gaps - sibMin - selfInset);
}

function fitTail(node: HTMLElement, input: string | readonly string[], keepLast: boolean) {
	const toList = (v: string | readonly string[]) => (typeof v === "string" ? tailCandidates(v) : v.length ? [...v] : [""]);
	let candidates = toList(input);
	let rendered = "";
	const fitRead = (): (() => void) | void => {
		const cs = getComputedStyle(node);
		const maxW = availableWidth(node, cs);
		const spec = fontSpecOf(node, undefined, cs);
		const firstW = measureTextWidth(candidates[0] ?? "", spec);
		if (firstW !== null) {
			if (maxW <= 0 && !node.offsetParent) return;
			let chosen = keepLast ? candidates[candidates.length - 1]! : "";
			if (maxW > 0) {
				for (let i = 0; i < candidates.length; i++) {
					const c = candidates[i]!;
					const w = i === 0 ? firstW : measureTextWidth(c, spec)!;
					if (w <= maxW + 0.5) {
						chosen = c;
						break;
					}
				}
			}
			if (chosen === rendered && node.textContent === chosen) return;
			return () => {
				rendered = chosen;
				setText(node, chosen);
			};
		}
		// Fallback when Canvas 2D is unavailable (e.g. happy-dom tests).
		for (const c of candidates) {
			setText(node, c);
			if (node.scrollWidth <= node.clientWidth) {
				rendered = c;
				return;
			}
		}
		const fallback = keepLast ? candidates[candidates.length - 1]! : "";
		rendered = fallback;
		setText(node, fallback);
	};
	const later = () => schedule(node, fitRead);
	const stopSelf = observeResize(node, later);
	// a shrink-to-fit pill/button (e.g. header `.where`) does not grow back by itself once shortened: watch its ancestors too
	const stopParent = node.parentElement ? observeResize(node.parentElement, later) : () => {};
	const stopGrand = node.parentElement?.parentElement ? observeResize(node.parentElement.parentElement, later) : () => {};
	const stopFonts = onFontsLoaded(later);
	// Seed initial text immediately so first paint is never empty, then batch the layout measurement into the next frame.
	rendered = keepLast ? candidates[candidates.length - 1]! : "";
	setText(node, rendered);
	later();
	return {
		update(next: string | readonly string[]) {
			const list = toList(next);
			if (sameList(candidates, list)) return;
			candidates = list;
			later();
		},
		destroy: () => (stopSelf(), stopParent(), stopGrand(), stopFonts(), unschedule(node)),
	};
}

/**
 * A title too long for its row flows past (hover/focus), looping back to its start, so the whole name can be read.
 * Idle rows keep the plain ellipsis. Only measures; the animation itself is CSS (see `.title:global([data-over])`).
 */
export function marquee(node: HTMLElement, _text: string) {
	let mq: HTMLElement | null = null;
	let lastOver: boolean | undefined;
	let lastDuration = "";
	/** Reads in the frame's read phase, writes in its write phase (lib/frame.ts), so a row that mounts or changes does not force a layout of its own. */
	const measure = (): (() => void) | void => {
		if (!mq || !mq.isConnected) mq = node.querySelector<HTMLElement>(".mq");
		if (!mq) return;
		// measured idle (inline, clipped): the text overflows its box only when it really does not fit
		// (or the whole text waits unseen beside a shortened one: the graph's ids, `.cut` + an absolute `.track`)
		const over = node.scrollWidth > node.clientWidth + 1 || mq.offsetWidth > node.clientWidth + 1;
		const duration = over ? `${Math.max(6, (mq.offsetWidth + 32) / 40)}s` : "";
		if (over === lastOver && (!over || duration === lastDuration)) return;
		return () => {
			lastOver = over;
			lastDuration = duration;
			if (over) {
				node.dataset.over = "";
				// ~40px per second, never frantic for a title that only just overflows
				node.style.setProperty("--mq-d", duration);
			} else delete node.dataset.over;
		};
	};
	const later = () => schedule(node, measure);
	// Rows mount in bulk when a conversation appears (a send, a list reload): each measured at once, every one of them forced
	// a layout of the page. The first fit lands in the next frame instead, together with the other rows'.
	const stop = observeResize(node, later);
	const stopFonts = onFontsLoaded(later);
	later();
	return { update: later, destroy: () => (stop(), stopFonts(), unschedule(node)) };
}

/** `text` cut to `keep` characters with "…" in the middle: the start (a family, a host) and the end (a size, a port) stay. */
export function middleCut(text: string, keep: number): string {
	const chars = [...text];
	if (keep >= chars.length) return text;
	if (keep <= 1) return "…";
	const head = Math.ceil((keep - 1) / 2);
	const tail = keep - 1 - head;
	return `${chars.slice(0, head).join("")}…${tail ? chars.slice(-tail).join("") : ""}`;
}

/**
 * An id too long for its row (a model id, a host, a role name) loses its middle, not its end: `qwen3-coder…fp8-instruct`
 * still tells two variants apart where `qwen3-coder-480b-a…` does not. The whole id belongs in the row's tooltip.
 */
export function middle(node: HTMLElement, text: string) {
	let full = text;
	const fitRead = (): (() => void) | void => {
		const cs = getComputedStyle(node);
		const spec = fontSpecOf(node, undefined, cs);
		const fullW = measureTextWidth(full, spec);
		if (fullW !== null) {
			const maxW = availableWidth(node, cs);
			if (maxW <= 0) return;
			if (fullW <= maxW + 0.5) return node.textContent !== full ? () => setText(node, full) : undefined;
			let lo = 1, hi = [...full].length - 1;
			while (lo < hi) {
				const mid = Math.ceil((lo + hi) / 2);
				const mw = measureTextWidth(middleCut(full, mid), spec)!;
				if (mw <= maxW) lo = mid;
				else hi = mid - 1;
			}
			const out = middleCut(full, lo);
			return node.textContent !== out ? () => setText(node, out) : undefined;
		}
		// Fallback when Canvas 2D is unavailable (e.g. happy-dom tests).
		setText(node, full);
		if (node.scrollWidth <= node.clientWidth) return;
		let lo = 1, hi = [...full].length - 1;
		while (lo < hi) {
			const mid = Math.ceil((lo + hi) / 2);
			setText(node, middleCut(full, mid));
			if (node.scrollWidth <= node.clientWidth) lo = mid;
			else hi = mid - 1;
		}
		setText(node, middleCut(full, lo));
	};
	const later = () => schedule(node, fitRead);
	const stopSelf = observeResize(node, later);
	// a box sized by its own text (a host in a facts line) does not grow back by itself: watch the line it sits in too
	const stopParent = node.parentElement ? observeResize(node.parentElement, later) : () => {};
	const stopFonts = onFontsLoaded(later);
	setText(node, full);
	later();
	return {
		update(next: string) {
			if (next === full) return;
			full = next;
			setText(node, full);
			later();
		},
		destroy: () => (stopSelf(), stopParent(), stopFonts(), unschedule(node)),
	};
}
