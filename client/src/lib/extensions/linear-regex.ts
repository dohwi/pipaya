/**
 * Linear-time PikeVM regular expression engine for `sdk.messages.setHeader`.
 *
 * JavaScript's built-in `RegExp` uses a backtracking engine where nested quantifiers or
 * overlapping adjacent repetitions (`(a+)+$`, `(\w+\s*)+$`, `([a-z]+)*$`) can stall the UI thread.
 * This compiler validates syntax with `RegExp`, rejects backreferences/lookarounds, compiles to a
 * bounded NFA (`<= 1024` instructions), and runs Thompson/PikeVM state-set simulation so every
 * input index visits each instruction at most once (`O(|prog| * |line|)`).
 */

type Inst =
	| { op: "char"; test: (code: number) => boolean }
	| { op: "jmp"; x: number }
	| { op: "split"; x: number; y: number }
	| { op: "save"; slot: number }
	| { op: "bol" }
	| { op: "eol" }
	| { op: "wb"; neg: boolean }
	| { op: "match" };

type Ast =
	| { kind: "empty" }
	| { kind: "bol" }
	| { kind: "eol" }
	| { kind: "wb"; neg: boolean }
	| { kind: "char"; test: (code: number) => boolean }
	| { kind: "seq"; items: Ast[] }
	| { kind: "alt"; left: Ast; right: Ast }
	| { kind: "group"; index: number; body: Ast }
	| { kind: "rep"; body: Ast; min: number; max: number | null; lazy: boolean };

const MAX_PATTERN_LEN = 200;
const MAX_REPEAT = 20;
const MAX_INST = 1024;

const isDigit = (c: number) => c >= 0x30 && c <= 0x39;
const isWord = (c: number) =>
	(c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c === 0x5f;
const isSpace = (c: number) =>
	c === 0x20 ||
	(c >= 0x09 && c <= 0x0d) ||
	c === 0xa0 ||
	c === 0x1680 ||
	(c >= 0x2000 && c <= 0x200a) ||
	c === 0x2028 ||
	c === 0x2029 ||
	c === 0x202f ||
	c === 0x205f ||
	c === 0x3000 ||
	c === 0xfeff;
const isDot = (c: number) => c !== 0x0a && c !== 0x0d && c !== 0x2028 && c !== 0x2029;

export function compileHeaderPattern(source: string): (line: string) => string | null {
	if (typeof source !== "string" || source.length === 0 || source.length > MAX_PATTERN_LEN) {
		throw new Error("invalid pattern");
	}
	// Validate standard JS RegExp syntax first.
	new RegExp(source);

	let pos = 0;
	let nextGroup = 1;

	const parseHex = (len: number): number => {
		if (pos + len > source.length) throw new Error("invalid hex escape");
		const sub = source.slice(pos, pos + len);
		if (!/^[0-9a-fA-F]+$/.test(sub)) throw new Error("invalid hex escape");
		pos += len;
		return Number.parseInt(sub, 16);
	};

	const parseEscapeChar = (inClass: boolean): { kind: "single"; code: number } | { kind: "pred"; test: (c: number) => boolean } | { kind: "wb"; neg: boolean } => {
		if (pos >= source.length) throw new Error("trailing backslash");
		const ch = source[pos++]!;
		switch (ch) {
			case "d": return { kind: "pred", test: isDigit };
			case "D": return { kind: "pred", test: (c) => !isDigit(c) };
			case "w": return { kind: "pred", test: isWord };
			case "W": return { kind: "pred", test: (c) => !isWord(c) };
			case "s": return { kind: "pred", test: isSpace };
			case "S": return { kind: "pred", test: (c) => !isSpace(c) };
			case "t": return { kind: "single", code: 0x09 };
			case "n": return { kind: "single", code: 0x0a };
			case "r": return { kind: "single", code: 0x0d };
			case "f": return { kind: "single", code: 0x0c };
			case "v": return { kind: "single", code: 0x0b };
			case "0": {
				if (pos < source.length && isDigit(source.charCodeAt(pos))) throw new Error("octal escape not supported");
				return { kind: "single", code: 0x00 };
			}
			case "b": return inClass ? { kind: "single", code: 0x08 } : { kind: "wb", neg: false };
			case "B": {
				if (inClass) throw new Error("invalid \\B in class");
				return { kind: "wb", neg: true };
			}
			case "x": return { kind: "single", code: parseHex(2) };
			case "u": return { kind: "single", code: parseHex(4) };
			default: {
				if (ch >= "1" && ch <= "9") throw new Error("backreferences not supported");
				if (ch === "k" || ch === "p" || ch === "P" || ch === "c") throw new Error("escape not supported");
				return { kind: "single", code: ch.charCodeAt(0) };
			}
		}
	};

	const parseCharClass = (): Ast => {
		let neg = false;
		if (source[pos] === "^") {
			neg = true;
			pos++;
		}
		const preds: ((c: number) => boolean)[] = [];
		const singles = new Set<number>();
		const ranges: [number, number][] = [];

		const readClassAtom = (): { kind: "single"; code: number } | { kind: "pred"; test: (c: number) => boolean } => {
			if (pos >= source.length) throw new Error("unterminated character class");
			const ch = source[pos++]!;
			if (ch === "\\") {
				const esc = parseEscapeChar(true);
				if (esc.kind === "wb") throw new Error("invalid boundary in class");
				return esc;
			}
			return { kind: "single", code: ch.charCodeAt(0) };
		};

		let first = true;
		while (pos < source.length && (first || source[pos] !== "]")) {
			first = false;
			if (source[pos] === "]" && preds.length === 0 && singles.size === 0 && ranges.length === 0) {
				singles.add(0x5d);
				pos++;
				continue;
			}
			const start = readClassAtom();
			if (start.kind === "single" && source[pos] === "-" && pos + 1 < source.length && source[pos + 1] !== "]") {
				const saved = pos;
				pos++; // consume '-'
				const end = readClassAtom();
				if (end.kind === "single") {
					if (start.code > end.code) throw new Error("invalid character range");
					ranges.push([start.code, end.code]);
					continue;
				}
				// Shorthand after `-` (e.g. `[a-\d]`): treat start and `-` as literals.
				pos = saved;
			}
			if (start.kind === "single") singles.add(start.code);
			else preds.push(start.test);
		}
		if (source[pos] !== "]") throw new Error("unterminated character class");
		pos++;
		return {
			kind: "char",
			test: (c: number) => {
				let hit = singles.has(c);
				if (!hit) {
					for (let i = 0; i < ranges.length; i++) {
						const [lo, hi] = ranges[i]!;
						if (c >= lo && c <= hi) { hit = true; break; }
					}
				}
				if (!hit) {
					for (let i = 0; i < preds.length; i++) {
						if (preds[i]!(c)) { hit = true; break; }
					}
				}
				return neg ? !hit : hit;
			},
		};
	};

	const parseDisjunction = (): Ast => {
		let left = parseSequence();
		while (source[pos] === "|") {
			pos++;
			left = { kind: "alt", left, right: parseSequence() };
		}
		return left;
	};

	const parseSequence = (): Ast => {
		const items: Ast[] = [];
		while (pos < source.length && source[pos] !== "|" && source[pos] !== ")") {
			items.push(parseQuantified());
		}
		if (items.length === 0) return { kind: "empty" };
		return items.length === 1 ? items[0]! : { kind: "seq", items };
	};

	const parseQuantified = (): Ast => {
		const atom = parseAtom();
		if (pos >= source.length) return atom;
		let min = -1;
		let max: number | null = null;
		const ch = source[pos]!;
		if (ch === "*") { min = 0; max = null; pos++; }
		else if (ch === "+") { min = 1; max = null; pos++; }
		else if (ch === "?") { min = 0; max = 1; pos++; }
		else if (ch === "{") {
			const m = /^\{(\d+)(?:,(\d*))?\}/.exec(source.slice(pos));
			if (m) {
				min = Number.parseInt(m[1]!, 10);
				max = m[2] === undefined ? min : m[2] === "" ? null : Number.parseInt(m[2], 10);
				if (min > MAX_REPEAT || (max !== null && (max < min || max > MAX_REPEAT))) {
					throw new Error("quantifier bound exceeds limit");
				}
				pos += m[0].length;
			}
		}
		if (min < 0) return atom;
		if (atom.kind === "bol" || atom.kind === "eol" || atom.kind === "wb") {
			throw new Error("cannot quantify anchor");
		}
		let lazy = false;
		if (source[pos] === "?") { lazy = true; pos++; }
		return { kind: "rep", body: atom, min, max, lazy };
	};

	const parseAtom = (): Ast => {
		const ch = source[pos++]!;
		if (ch === "^") return { kind: "bol" };
		if (ch === "$") return { kind: "eol" };
		if (ch === ".") return { kind: "char", test: isDot };
		if (ch === "[") return parseCharClass();
		if (ch === "(") {
			let groupIdx = 0;
			if (source[pos] === "?") {
				if (source[pos + 1] === ":") {
					pos += 2;
				} else {
					throw new Error("unsupported group syntax");
				}
			} else {
				groupIdx = nextGroup++;
			}
			const body = parseDisjunction();
			if (source[pos] !== ")") throw new Error("unterminated group");
			pos++;
			return groupIdx > 0 ? { kind: "group", index: groupIdx, body } : body;
		}
		if (ch === "\\") {
			const esc = parseEscapeChar(false);
			if (esc.kind === "wb") return { kind: "wb", neg: esc.neg };
			if (esc.kind === "pred") return { kind: "char", test: esc.test };
			const code = esc.code;
			return { kind: "char", test: (c) => c === code };
		}
		if (ch === "*" || ch === "+" || ch === "?" || ch === ")") {
			throw new Error("unexpected quantifier or paren");
		}
		const code = ch.charCodeAt(0);
		return { kind: "char", test: (c) => c === code };
	};

	const ast = parseDisjunction();
	if (pos !== source.length) throw new Error("unexpected trailing pattern");

	// Compile AST into bounded PikeVM instructions.
	const prog: Inst[] = [];
	const emit = (inst: Inst): number => {
		if (prog.length >= MAX_INST) throw new Error("pattern too complex");
		prog.push(inst);
		return prog.length - 1;
	};

	// Unanchored search prefix: `L0: SPLIT(3, 1); 1: CHAR(any); 2: JMP(0); 3: SAVE(0)`
	emit({ op: "split", x: 3, y: 1 });
	emit({ op: "char", test: () => true });
	emit({ op: "jmp", x: 0 });
	emit({ op: "save", slot: 0 });

	let compileSteps = 0;
	const compile = (node: Ast): void => {
		if (++compileSteps > MAX_INST * 2) throw new Error("pattern too complex");
		switch (node.kind) {
			case "empty": return;
			case "bol": emit({ op: "bol" }); return;
			case "eol": emit({ op: "eol" }); return;
			case "wb": emit({ op: "wb", neg: node.neg }); return;
			case "char": emit({ op: "char", test: node.test }); return;
			case "seq":
				for (const item of node.items) compile(item);
				return;
			case "group":
				if (node.index === 1) emit({ op: "save", slot: 2 });
				compile(node.body);
				if (node.index === 1) emit({ op: "save", slot: 3 });
				return;
			case "alt": {
				const splitIdx = emit({ op: "split", x: 0, y: 0 });
				const leftStart = prog.length;
				compile(node.left);
				const jmpIdx = emit({ op: "jmp", x: 0 });
				const rightStart = prog.length;
				compile(node.right);
				const after = prog.length;
				prog[splitIdx] = { op: "split", x: leftStart, y: rightStart };
				prog[jmpIdx] = { op: "jmp", x: after };
				return;
			}
			case "rep": {
				const emitZeroOrOne = () => {
					const splitIdx = emit({ op: "split", x: 0, y: 0 });
					const bodyStart = prog.length;
					compile(node.body);
					const after = prog.length;
					prog[splitIdx] = node.lazy
						? { op: "split", x: after, y: bodyStart }
						: { op: "split", x: bodyStart, y: after };
				};
				const emitZeroOrMore = () => {
					const splitIdx = emit({ op: "split", x: 0, y: 0 });
					const bodyStart = prog.length;
					compile(node.body);
					emit({ op: "jmp", x: splitIdx });
					const after = prog.length;
					prog[splitIdx] = node.lazy
						? { op: "split", x: after, y: bodyStart }
						: { op: "split", x: bodyStart, y: after };
				};
				const emitOneOrMore = () => {
					const bodyStart = prog.length;
					compile(node.body);
					const splitIdx = emit({ op: "split", x: 0, y: 0 });
					const after = prog.length;
					prog[splitIdx] = node.lazy
						? { op: "split", x: after, y: bodyStart }
						: { op: "split", x: bodyStart, y: after };
				};
				if (node.max === null) {
					if (node.min === 0) {
						emitZeroOrMore();
					} else {
						for (let i = 0; i < node.min - 1; i++) compile(node.body);
						emitOneOrMore();
					}
				} else {
					for (let i = 0; i < node.min; i++) compile(node.body);
					for (let i = node.min; i < node.max; i++) emitZeroOrOne();
				}
				return;
			}
		}
	};

	compile(ast);
	emit({ op: "save", slot: 1 });
	emit({ op: "match" });

	const visited = new Int32Array(prog.length);
	let epoch = 1;

	return (line: string): string | null => {
		const len = line.length;
		type Thread = { pc: number; s0: number; s1: number; s2: number; s3: number };
		let clist: Thread[] = [];
		let nlist: Thread[] = [];
		let matched: Thread | null = null;

		const nextEpoch = (): number => {
			epoch = (epoch + 1) | 0;
			if (epoch <= 0) {
				visited.fill(0);
				epoch = 1;
			}
			return epoch;
		};

		const isBoundary = (idx: number): boolean => {
			const left = idx > 0 && isWord(line.charCodeAt(idx - 1));
			const right = idx < len && isWord(line.charCodeAt(idx));
			return left !== right;
		};

		const addThread = (list: Thread[], t: Thread, idx: number, mark: number): void => {
			const stack: Thread[] = [t];
			while (stack.length > 0) {
				const cur = stack.pop()!;
				if (visited[cur.pc] === mark) continue;
				visited[cur.pc] = mark;
				const inst = prog[cur.pc]!;
				switch (inst.op) {
					case "jmp":
						stack.push({ ...cur, pc: inst.x });
						break;
					case "split":
						// Push lower-priority branch first so higher-priority branch is popped first (LIFO).
						stack.push({ ...cur, pc: inst.y });
						stack.push({ ...cur, pc: inst.x });
						break;
					case "save": {
						const next = { ...cur, pc: cur.pc + 1 };
						if (inst.slot === 0) next.s0 = idx;
						else if (inst.slot === 1) next.s1 = idx;
						else if (inst.slot === 2) next.s2 = idx;
						else if (inst.slot === 3) next.s3 = idx;
						stack.push(next);
						break;
					}
					case "bol":
						if (idx === 0) stack.push({ ...cur, pc: cur.pc + 1 });
						break;
					case "eol":
						if (idx === len) stack.push({ ...cur, pc: cur.pc + 1 });
						break;
					case "wb":
						if (isBoundary(idx) !== inst.neg) stack.push({ ...cur, pc: cur.pc + 1 });
						break;
					default:
						list.push(cur);
						break;
				}
			}
		};

		addThread(clist, { pc: 0, s0: -1, s1: -1, s2: -1, s3: -1 }, 0, nextEpoch());

		for (let i = 0; i <= len && clist.length > 0; i++) {
			const code = i < len ? line.charCodeAt(i) : -1;
			const stepMark = nextEpoch();
			for (let j = 0; j < clist.length; j++) {
				const t = clist[j]!;
				const inst = prog[t.pc]!;
				if (inst.op === "match") {
					matched = t;
					// Higher-priority thread matched; discard all lower-priority threads at this step.
					break;
				}
				if (i < len && inst.op === "char" && inst.test(code)) {
					// Once we have a leftmost match, do not spawn new unanchored starts past it (`pc === 1`).
					if (matched !== null && t.pc === 1) continue;
					addThread(nlist, { ...t, pc: t.pc + 1 }, i + 1, stepMark);
				}
			}
			clist = nlist;
			nlist = [];
		}

		if (!matched || matched.s2 < 0 || matched.s3 < matched.s2) return null;
		const group1 = line.slice(matched.s2, matched.s3);
		return group1 ? group1 : null;
	};
}
