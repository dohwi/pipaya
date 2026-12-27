/**
 * Incremental block lexing for text that grows at its end (a streaming answer).
 *
 * Lexing the whole answer again on every frame costs O(length) per frame, so O(length²) for a reply, and the split
 * helpers in markdown-split.ts lex it up to four times a frame. Here the tokens of a settled prefix are kept, and
 * only the text from the last two blocks on is lexed again.
 *
 * Why the kept prefix cannot change. It ends with a blank-line separator ("space" token) followed by block W, then
 * possibly more blocks, then the last block X. Whether W joins the block before the blank line (a loose list item,
 * an indented continuation) depends only on W's first line. That line is complete, because X starts on a later
 * line, and it is pinned by `anchor`, the text up to X. So any text that starts with `anchor` lexes to the same
 * tokens before W. W, X and everything after them are lexed fresh.
 */
import type { Token } from "marked";

type Entry = {
	/** Text up to the last block of the lex that made this entry; a reuse must start with it. */
	anchor: string;
	/** Where the kept tokens end: the start of the second-to-last block (or of the blocks glued to it). */
	at: number;
	/** The tokens of `anchor.slice(0, at)`. */
	tokens: Token[];
};

export type StreamLexer = (src: string) => Token[];

/** Wraps a block lexer (`marked.lexer`) with a prefix cache. `capacity` is how many answers can stream at once. */
export function createStreamLexer(lex: (src: string) => Token[], capacity = 8): StreamLexer {
	// newest first
	const entries: Entry[] = [];

	const remember = (src: string, tokens: Token[]) => {
		// Marked normalises \r\n, so if the raws do not add up to the input, keep nothing
		let size = 0;
		for (const token of tokens) size += token.raw.length;
		if (size !== src.length) return;
		const real = (i: number) => tokens[i]!.type !== "space";
		let e = tokens.length - 1;
		while (e >= 0 && !real(e)) e--;
		let d = e - 1;
		while (d >= 0 && !real(d)) d--;
		if (d < 0) return;
		// blocks with no blank line between them can merge (a paragraph and what interrupts it): take them as one
		let k = d;
		while (k > 0 && real(k - 1)) k--;
		if (k === 0) return;
		let end = size;
		for (let i = tokens.length - 1; i >= e; i--) end -= tokens[i]!.raw.length;
		const anchor = src.slice(0, end);
		// While typing in one block, avoid copying every earlier token on every frame.
		const same = entries.findIndex(x => x.anchor === anchor);
		if (same === 0) return;
		if (same > 0) { entries.unshift(...entries.splice(same, 1)); return; }
		let at = end;
		for (let i = e - 1; i >= k; i--) at -= tokens[i]!.raw.length;
		const entry: Entry = { anchor, at, tokens: tokens.slice(0, k) };
		entries.unshift(entry);
		entries.length = Math.min(entries.length, capacity);
	};

	return (src) => {
		let best: Entry | undefined;
		for (const e of entries) if ((!best || e.anchor.length > best.anchor.length) && src.startsWith(e.anchor)) best = e;
		const tokens = best ? best.tokens.concat(lex(src.slice(best.at))) : [...lex(src)];
		remember(src, tokens);
		return tokens;
	};
}

const SETEXT_UNDERLINE = /\n {0,3}(?:=+|-+)[ \t]*(?:\n|$)/;
const BLANK_LINE = /\n[ \t]*\n/;

/**
 * A setext heading (`Title\n===`) needs its underline before the paragraph's first blank line. marked's `lheading`
 * rule finds that out with one large regex that runs at every block and backtracks through the rest of the text:
 * about half of all lexing time in Bun/Safari (JavaScriptCore), where it is quadratic. When no underline can follow,
 * say "no setext heading" at once; otherwise (or when unsure) the original rule decides.
 *
 * The region searched here is never smaller than marked's: its paragraph stops at a line of `\s` only, which also
 * covers every line of spaces and tabs only that `BLANK_LINE` matches.
 */
export const FAST_SETEXT = {
	tokenizer: {
		lheading(src: string) {
			const blank = BLANK_LINE.exec(src);
			const region = blank ? src.slice(0, blank.index + 1) : src;
			// undefined: no token here; false: let marked's own rule decide
			return SETEXT_UNDERLINE.test(region) ? false : undefined;
		},
	},
} as const;
