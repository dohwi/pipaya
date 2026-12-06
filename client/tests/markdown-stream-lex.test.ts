import { describe, expect, test } from "bun:test";
import { Marked, type Token } from "marked";
import { BARE_URL_END, MARKED_OPTIONS, NO_INDENTED_CODE } from "../src/lib/markdown-split";
import { FAST_SETEXT, createStreamLexer } from "../src/lib/markdown-stream-lex";

const plain = new Marked(MARKED_OPTIONS, NO_INDENTED_CODE, BARE_URL_END);
const fast = new Marked(MARKED_OPTIONS, NO_INDENTED_CODE, BARE_URL_END, FAST_SETEXT);
const shape = (tokens: Token[]) => tokens.map((t) => `${t.type}:${JSON.stringify(t.raw)}`);

// Pieces that interact across blank lines and line starts: loose lists, continuations, setext underlines, lazy
// paragraphs, open fences and html blocks spanning blank lines, tables, quotes, indented blocks, definitions.
const PIECES = [
	"Para text", "more words", "\n", "\n\n", "\n\n\n", "- item", "* star", "1. one", "2) two", "  continued", "    indented",
	"\t tab", "Title\n===", "Sub\n---", "---", "***", "```ts\ncode\n\nmore", "```", "~~~", "> quote", ">", "| a | b |\n| - | - |\n| 1 | 2 |",
	"<div>", "</div>", "<!-- c", "-->", "# H1", "## H2", "[ref]: https://x.com", "see [ref]", "https://e.com/a에서", "**bold**", "`c`", " ", "\\",
];

function rng(seed: number) {
	return () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
}

function doc(seed: number, n: number) {
	const r = rng(seed);
	let s = "";
	for (let i = 0; i < n; i++) s += PIECES[Math.floor(r() * PIECES.length)]! + (r() < 0.6 ? "\n\n" : r() < 0.5 ? "\n" : "");
	return s;
}

describe("FAST_SETEXT", () => {
	test("lexes exactly like marked's own rule", () => {
		for (let seed = 1; seed <= 300; seed++) {
			const src = doc(seed, 30);
			expect(shape(fast.lexer(src))).toEqual(shape(plain.lexer(src)));
			expect(fast.parse(src)).toBe(plain.parse(src) as string);
		}
		for (const src of ["a\n===", "a\nb\n---", "a\n \n---", "a\n\t\n===", "a\n   ---  ", "a\n    ---", "- a\n---", "> a\n---", "a\r\n---"]) {
			expect(fast.parse(src)).toBe(plain.parse(src) as string);
		}
	});
});

describe("createStreamLexer", () => {
	test("every prefix of a growing text has the block shape of a full lex", () => {
		for (let seed = 1; seed <= 120; seed++) {
			const lex = createStreamLexer((s) => fast.lexer(s));
			const src = doc(seed, 25);
			const step = 1 + (seed % 5);
			for (let n = 1; n <= src.length; n += step) {
				const prefix = src.slice(0, n);
				const got = shape(lex(prefix));
				const want = shape(plain.lexer(prefix));
				if (got.join() !== want.join()) throw new Error(`seed ${seed} at ${n}: ${JSON.stringify(prefix)}\n${got.join("\n")}\n--\n${want.join("\n")}`);
			}
		}
	});

	test("several answers growing at once, a reset and unrelated text all stay exact", () => {
		const lex = createStreamLexer((s) => fast.lexer(s), 2);
		const a = doc(7, 30);
		const b = doc(8, 30);
		for (let n = 1; n <= Math.max(a.length, b.length); n += 3) {
			for (const s of [a.slice(0, n), b.slice(0, n), "x\n\ny"]) expect(shape(lex(s))).toEqual(shape(plain.lexer(s)));
		}
	});

	test("empty, blank and single-block input", () => {
		const lex = createStreamLexer((s) => fast.lexer(s));
		for (const s of ["", " ", "\n\n", "one", "one\n\n", "one\n\ntwo"]) expect(shape(lex(s))).toEqual(shape(plain.lexer(s)));
	});

	test("lexes only the end of a long growing answer", () => {
		let calls = 0;
		const lex = createStreamLexer((s) => {
			calls += s.length;
			return fast.lexer(s);
		});
		let src = "";
		for (let i = 0; i < 400; i++) {
			src += `Paragraph ${i} with some words.\n\n`;
			lex(src);
		}
		// a full lex per frame would read ~400 * 200 / 2 * 30 characters; the incremental one reads the last blocks
		expect(calls).toBeLessThan(src.length * 4);
	});
});
