import { mcpMentions } from "@shared/mcp-mentions";
import { modelMentions } from "@shared/model-mentions";
import { splitQuote } from "./quote";

/**
 * Text logic of the composer, kept free of components so it can be unit-tested: which mention the caret is in
 * (#file or #imageN, @mention), replacing that token with a pick, and the highlight layer drawn under the textarea.
 */

export interface Mention {
	/** What was typed after the sigil */
	query: string;
	/** Index of the sigil in the text */
	start: number;
}

export interface SlashToken extends Mention {
	/** Only whitespace (or nothing) precedes the `/`, so whole-message commands like `/prompt:` or `/compact` apply. */
	atStart: boolean;
	/** Non-whitespace text follows the caret, so picking must splice rather than clear or run an argument-less command. */
	hasTrailing: boolean;
}

const PATTERNS = {
	file: /(?:^|\s)#([^\s#]*)$/,
	at: /(?:^|\s)@([^\s@]*)$/,
	image: /(?:^|\s)#([a-z0-9]*)$/,
} as const;
export type MentionKind = keyof typeof PATTERNS;

const SLASH_PATTERN = /(?:^|\s)\/([a-z][a-z0-9_-]*(?::[A-Za-z0-9_.-]*)?|)$/i;

/** The mention of `kind` that ends at the caret, e.g. "look at #src/comp|" → { query: "src/comp", start: 8 }. */
export function mentionAt(kind: MentionKind, text: string, caret: number): Mention | null {
	const m = PATTERNS[kind].exec(text.slice(0, caret));
	return m ? { query: m[1]!, start: caret - m[1]!.length - 1 } : null;
}

/**
 * The `/command` or `/skill:` token that ends at the caret, whether at the start of the draft or after whitespace
 * (e.g. "fix this /orch|" or "/s|fix this"). Paths (`/a/b`, `/README.md`) and mid-word slashes (`a/b`, `http://`) do not match.
 */
export function slashAt(text: string, caret: number): SlashToken | null {
	const pos = Math.max(0, Math.min(caret, text.length));
	const head = text.slice(0, pos);
	const m = SLASH_PATTERN.exec(head);
	if (!m) return null;
	const query = m[1]!;
	const tail = text.slice(pos);
	// Don't split an ASCII command/skill word in half (e.g. clicking inside `/mo|del gpt` or `/skill:or|chestrate`),
	// while still allowing `/` right before existing text (`/|fix this`) or before non-ASCII text (`/orch|추가적으로`).
	if (query.length > 0 && /^[A-Za-z0-9_:-]/.test(tail)) return null;
	const start = pos - query.length - 1;
	return {
		query,
		start,
		atStart: head.slice(0, start).trim().length === 0,
		hasTrailing: tail.trim().length > 0,
	};
}

/**
 * Put `insert` where the mention starts, up to the caret. A following space is folded into the insert's own trailing
 * space; `keepSpace` keeps it (a folder pick leaves the menu open to keep drilling down). Returns the new text and caret.
 */
export function replaceMention(text: string, caret: number, mention: Mention, insert: string, keepSpace = false): { text: string; caret: number } {
	const before = text.slice(0, mention.start);
	const after = text.slice(caret);
	return { text: before + insert + after.replace(/^ /, keepSpace ? " " : ""), caret: before.length + insert.length };
}

/** Put `token` at `pos`, with a space on each side where it would otherwise touch a word. */
export function insertToken(text: string, pos: number, token: string): { text: string; caret: number } {
	const before = text.slice(0, pos);
	const after = text.slice(pos);
	const pre = before && !/\s$/.test(before) ? " " : "";
	const post = /^[ \t]/.test(after) ? "" : " ";
	// Past the space, so the finished token does not reopen its suggestion menu.
	return { text: before + pre + token + post + after, caret: (before + pre + token).length + 1 };
}

const esc = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The known `@name` a token starts with: the longest name, not cut out of a longer ASCII word (`@미나랑` is `@미나` plus a particle). */
export function knownMention(token: string, names: readonly string[]): string | null {
	const low = token.toLowerCase();
	let best: string | null = null;
	for (const n of names) {
		const l = n.toLowerCase();
		if (!low.startsWith(l) || (best && n.length <= best.length)) continue;
		// A qualified @server/name must not resolve to a local prefix.
		if (!l.includes("/") && /^[\p{L}\p{N}_.-]+\//u.test(low)) continue;
		if (/[a-z0-9_-]$/.test(l) && /^[a-z0-9_-]/.test(low.slice(l.length))) continue;
		best = n;
	}
	return best;
}

/** A run of message text: plain, or a token the chat draws as a chip (`@name` of a known session or group, `#imageN`, `#fileN`, `#path`, `/skill:name`, `/prompt:name`). */
export type TextPart = { text: string; kind?: "model" | "mention" | "image" | "attachment" | "file" | "skill" | "prompt"; name?: string };

/** A `#` token that reads as a file path (optional `:line` / `:line-end`): has a `/` or ends in a letter-led extension (`#src/a.ts:42`, `#README.md`), not `#96`, `#v1.5`, or `#main`. */
export const FILE_TOKEN = /^(?=[^\s#]*[A-Za-z])[^\s#]*(?:\/[^\s#]*|\.[A-Za-z][A-Za-z0-9]{0,7})(?::\d+(?:-\d+)?)?$/;

/**
 * A sent message cut into plain runs and the tokens the composer marks: `@name` for a known session or group (at the
 * start, after whitespace, or after opening/delimiter punctuation like `(@서아, ...)` — never inside an email or path),
 * `#imageN` for an attached image (1..images), `#fileN` for an attached file (1..files), `#path` when it reads as a path
 * (with optional `:line`), `/skill:name` for a skill the server confirmed it injected (`<pipaya-hint>`), and
 * `/prompt:name` for prompt templates. Trailing particles and punctuation stay text.
 */
export function splitTokens(text: string, known: { names: readonly string[]; images?: number; files?: number; skills?: readonly string[] }): TextPart[] {
	const refs = modelMentions(text);
	if (!refs.length) return splitTokensPlain(text, known);
	const parts: TextPart[] = [];
	let pos = 0;
	for (const { start, text: token, ref } of refs) {
		if (pos < start) parts.push(...splitTokensPlain(text.slice(pos, start), known));
		parts.push({ kind: "model", text: token, name: ref });
		pos = start + token.length;
	}
	if (pos < text.length) parts.push(...splitTokensPlain(text.slice(pos), known));
	return parts;
}

function splitTokensPlain(text: string, known: { names: readonly string[]; images?: number; files?: number; skills?: readonly string[] }): TextPart[] {
	const hasSkills = !!known.skills?.length && text.includes("/skill:");
	const hasPrompts = text.includes("/prompt:");
	if (!/[@#]/.test(text) && !hasSkills && !hasPrompts) return [{ text }];
	const out: TextPart[] = [];
	let plain = "";
	let last = 0;
	const push = (at: number, part: TextPart) => {
		plain += text.slice(last, at);
		if (plain) out.push({ text: plain });
		plain = "";
		out.push(part);
		last = at + part.text.length;
	};
	const re = /(?<![\p{L}\p{N}_.%+\-@/])@([^\s@#]+)|(?:^|(?<=\s))#([^\s@#]+)|(?<![\p{L}\p{N}_./-])\/(skill|prompt):([a-z0-9]+(?:-[a-z0-9]+)*)(?![A-Za-z0-9_/-])/gu;
	for (let m = re.exec(text); m; m = re.exec(text)) {
		const at = m.index;
		if (m[3]) {
			const slug = m[4]!;
			if (m[3] === "prompt") push(at, { text: `/prompt:${slug}`, kind: "prompt", name: slug });
			else if (known.skills?.includes(slug)) push(at, { text: `/skill:${slug}`, kind: "skill", name: slug });
			continue;
		}
		if (m[1]) {
			const hit = knownMention(m[1], known.names);
			if (hit) {
				push(at, { text: `@${m[1].slice(0, hit.length)}`, kind: "mention", name: hit });
				re.lastIndex = last;
			} else {
				re.lastIndex = at + 1;
			}
			continue;
		}
		const body = m[2]!;
		const img = /^(image|file)(\d+)(?![\w./-])/.exec(body);
		if (img) {
			const n = Number(img[2]);
			const isImage = img[1] === "image";
			if (n >= 1 && n <= ((isImage ? known.images : known.files) ?? 0)) push(at, { text: `#${img[0]}`, kind: isImage ? "image" : "attachment", name: img[2] });
			continue;
		}
		const path = body.replace(/[.,;:!?)\]}'"]+$/, "");
		if (FILE_TOKEN.test(path)) push(at, { text: `#${path}`, kind: "file", name: path });
	}
	plain += text.slice(last);
	if (plain) out.push({ text: plain });
	return out;
}

export interface Known {
	modelLabel?: (ref: string) => string;
	/** `prefix:name` of the command-family entries (`/snip:review`) that exist */
	commands: readonly string[];
	skills: readonly { name: string }[];
	mcpServers?: readonly { name: string }[];
	/** Tokens an extension offers after `@` (without the `@`) */
	mentions: readonly string[];
	/** How many images are attached (#image1..#imageN are valid) */
	images: number;
	/** How many files are attached (#file1..#fileN are valid) */
	files?: number;
	/** Paths picked from the # menu: only these exact tokens are marked */
	paths: readonly string[];
	/** Lowercased active slash command names and aliases (`goal`, `rm`): a leading `/name` becomes a chip */
	slashCommands?: readonly string[];
	/** Finite argument values of the leading command (`/model` → model ids): a matching first argument becomes a chip too */
	slashArgs?: readonly string[];
}

/** A run of composer text: plain, or a token drawn as an inline chip matching TokenText. */
export type ComposerPart = {
	kind: "text" | "model" | "mention" | "image" | "attachment" | "file" | "skill" | "prompt" | "command" | "mcp";
	text: string;
	name?: string;
};

const MIRROR_TOKEN = /(^|\s)(#(image|file)(\d+)(?=\s|$)|#[^\s#]+|@[^\s@]+|\/(?:skill|prompt):[^\s]+|\/[a-z][a-z0-9-]*:[A-Za-z0-9_.-]+)(?=\s|$)/g;
const LEADING_SLASH = /^(\s*)(\/([a-z][a-z0-9-]*))(?=\s|$)/i;
const MIRROR_CALL = /^\/(?:skill|prompt):([a-z0-9]+(?:-[a-z0-9]+)*)(?![A-Za-z0-9_/-])(.*)$/;

/**
 * Cut composer draft text into plain runs and known inline tokens (`#imageN`, `#fileN`, `#path`, `@name`, `/skill:name`,
 * `/prompt:name`, `/prefix:name`). Adjacent plain runs are merged so the DOM renderer sees minimal text nodes.
 */
export function tokenizeComposer(text: string, known: Known): ComposerPart[] {
	const refs: { start: number; text: string; ref: string; mcp?: boolean }[] = modelMentions(text);
	if (known.mcpServers?.length && text.includes("/mcp:")) {
		const names = new Set(known.mcpServers.map(s => s.name));
		for (const m of mcpMentions(text)) if (names.has(m.ref)) refs.push({ ...m, mcp: true });
		refs.sort((a, b) => a.start - b.start);
	}
	if (!refs.length) return tokenizeComposerPlain(text, known);
	const parts: ComposerPart[] = [];
	let pos = 0;
	for (const { start, text: token, ref, mcp } of refs) {
		if (pos < start) parts.push(...tokenizeComposerPlain(text.slice(pos, start), known, pos === 0));
		parts.push(mcp ? { kind: "mcp", text: token, name: ref } : { kind: "model", text: token, name: known.modelLabel?.(ref) ?? ref });
		pos = start + token.length;
	}
	if (pos < text.length) parts.push(...tokenizeComposerPlain(text.slice(pos), known, pos === 0));
	return parts;
}

function tokenizeComposerPlain(text: string, known: Known, leading = true): ComposerPart[] {
	if (!text) return [];
	if (!text.includes("#") && !text.includes("@") && !text.includes("/")) return [{ kind: "text", text }];
	let commandSet: Set<string> | undefined;
	let skillSet: Set<string> | undefined;
	let pathSet: Set<string> | undefined;

	const out: ComposerPart[] = [];
	const pushText = (s: string) => {
		if (!s) return;
		const prev = out[out.length - 1];
		if (prev?.kind === "text") prev.text += s;
		else out.push({ kind: "text", text: s });
	};

	let last = 0;
	if (leading && known.slashCommands?.length) {
		const lm = LEADING_SLASH.exec(text);
		if (lm && new Set(known.slashCommands.map((c) => c.toLowerCase())).has(lm[3]!.toLowerCase())) {
			pushText(lm[1]!);
			// `/model big-model-2`: a known value that is the whole argument joins the command in one chip
			// (`/goal clear the bugs` is an objective, so `clear` stays text there).
			const am = known.slashArgs?.length ? /^([ \t]+)(\S+)(?=\s*$)/.exec(text.slice(lm[0].length)) : null;
			const withArg = !!am && known.slashArgs!.some((v) => v.toLowerCase() === am[2]!.toLowerCase());
			const chip = withArg ? lm[2]! + am![0] : lm[2]!;
			out.push({ kind: "command", text: chip, name: lm[3]!.toLowerCase() });
			last = lm[1]!.length + chip.length;
		}
	}
	for (const m of text.matchAll(MIRROR_TOKEN)) {
		const index = m.index ?? 0;
		if (index < last || (!leading && index === 0 && !m[1])) continue;
		const full = m[0]!;
		const lead = m[1]!;
		const tok = m[2]!;
		const numbered = m[3];
		const n = m[4];

		let matched: ComposerPart | null = null;
		let tail = "";

		if (tok.startsWith("/prompt:")) {
			commandSet ??= new Set(known.commands);
			const pm = MIRROR_CALL.exec(tok);
			if (pm && commandSet.has(`prompt:${pm[1]}`)) {
				matched = { kind: "prompt", text: `/prompt:${pm[1]}`, name: pm[1] };
				tail = pm[2] ?? "";
			}
		} else if (tok.startsWith("/") && !tok.startsWith("/skill:")) {
			commandSet ??= new Set(known.commands);
			const body = tok.slice(1);
			if (commandSet.has(body)) {
				matched = { kind: "skill", text: tok, name: body };
			}
		} else if (tok.startsWith("/skill:")) {
			const sm = MIRROR_CALL.exec(tok);
			if (sm) {
				skillSet ??= new Set(known.skills.map((k) => k.name));
				if (skillSet.has(sm[1]!)) {
					matched = { kind: "skill", text: `/skill:${sm[1]}`, name: sm[1] };
					tail = sm[2] ?? "";
				}
			}
		} else if (tok.startsWith("@")) {
			const rest = tok.slice(1);
			const hit = knownMention(rest, known.mentions);
			if (hit) {
				matched = { kind: "mention", text: `@${rest.slice(0, hit.length)}`, name: hit };
				tail = rest.slice(hit.length);
			}
		} else if (n !== undefined && Number(n) >= 1 && Number(n) <= (numbered === "image" ? known.images : (known.files ?? 0))) {
			matched = { kind: numbered === "image" ? "image" : "attachment", text: tok, name: n };
		} else if (n !== undefined) {
			// `#image3` / `#file3` past what is attached is plain text, never a path.
		} else if (tok.startsWith("#")) {
			pathSet ??= new Set(known.paths.map((p) => `#${p}`));
			const rawPath = tok.slice(1);
			if (pathSet.has(tok) || FILE_TOKEN.test(rawPath)) {
				matched = { kind: "file", text: tok, name: rawPath };
			}
		}

		if (matched) {
			pushText(text.slice(last, index) + lead);
			out.push(matched);
			if (tail) pushText(tail);
			last = index + full.length;
		}
	}
	pushText(text.slice(last));
	return out;
}

/**
 * The text as HTML for a highlight mirror: escaped, with tokens that refer to something real wrapped in a
 * `<mark>` of their kind. Kept for compatibility with tests and callers expecting plain HTML.
 */
export function mirrorHtml(text: string, known: Known): string {
	const parts = tokenizeComposer(text, known);
	if (!parts.length) return "\n";
	return (
		parts
			.map((p) => {
				const body = esc(p.text);
				if (p.kind === "text") return body;
				const cls = p.kind === "image" ? "img" : p.kind === "prompt" ? "skill" : p.kind;
				return `<mark class="${cls}">${body}</mark>`;
			})
			.join("") + "\n"
	);
}

/** `#image1` / `#file1` reserved words refer to attachments by position (1-based). */
export type AttachmentTokenKind = "image" | "file";
/** Ends where `splitTokens` ends it: `#file1.ts` and `#image2/x` are paths, not attachment tokens. */
const TOKEN_END = String.raw`(?![\w./-])`;

/** The attachment of `kind` at 1-based position `gone` was removed: drop its token (and the space before it) and renumber the later ones. */
export function dropAttachmentToken(text: string, kind: AttachmentTokenKind, gone: number): string {
	if (!text.includes(`#${kind}`)) return text;
	return text.replace(new RegExp(`([ \\t]?)#${kind}(\\d+)${TOKEN_END}`, "g"), (m, lead: string, nStr: string) => {
		const n = Number(nStr);
		if (n === gone) return "";
		if (n > gone) return `${lead}#${kind}${n - 1}`;
		return m;
	});
}

/** The image at 1-based position `gone` was removed: drop its token (and the space before it) and renumber the later ones. */
export const dropImageToken = (text: string, gone: number): string => dropAttachmentToken(text, "image", gone);

/** `#{kind}1..#{kind}{count}` move up by `by` (the attachments already there come first); others stay as written. */
export function shiftAttachmentTokens(text: string, kind: AttachmentTokenKind, by: number, count: number): string {
	if (!by || !text.includes(`#${kind}`)) return text;
	return text.replace(new RegExp(`#${kind}(\\d+)${TOKEN_END}`, "g"), (m, n: string) => (Number(n) >= 1 && Number(n) <= count ? `#${kind}${Number(n) + by}` : m));
}

/**
 * A message handed back to the input after it was not sent (its run was stopped), merged with what is typed now: the
 * returned text goes first (it was written first), what is typed follows. Pictures and files are added after the ones
 * already attached, so the message's `#imageN` / `#fileN` tokens are renumbered to their new places.
 */
export function mergeReturned(current: string, imagesBefore: number, back: { text: string; images: number; files?: number }, filesBefore = 0): string {
	const shifted = shiftAttachmentTokens(shiftAttachmentTokens(back.text, "image", imagesBefore, back.images), "file", filesBefore, back.files ?? 0);
	return current.trim() ? `${shifted.replace(/\s+$/, "")}\n${current}` : shifted;
}

export type RestoredReply = { text: string; who?: string };
export type RestoredItem = {
	text: string;
	images: number;
	files?: number;
	reply?: RestoredReply | null;
	replyBody?: string;
};

/**
 * Combine one or more restored messages (already sorted in written order) ahead of the current composer draft,
 * shifting `#imageN` / `#fileN` tokens past any already-attached images and files and restoring `reply` only when the
 * composer has none set (so a new reply the user started is never overwritten).
 */
export function applyRestoredMessages(
	currentText: string,
	currentImages: number,
	currentReply: RestoredReply | null,
	list: readonly RestoredItem[],
	currentFiles = 0,
): { text: string; reply: RestoredReply | null } {
	let nextReply = currentReply;
	let back = "";
	let pictures = 0;
	let files = 0;
	for (const m of list) {
		let itemText = m.text;
		if (m.reply && !nextReply) {
			nextReply = { ...m.reply };
			itemText = m.replyBody ?? splitQuote(m.text).rest;
		}
		const own = mergeReturned("", pictures, { text: itemText, images: m.images, files: m.files ?? 0 }, files);
		if (own.trim()) back = back ? `${back.replace(/\s+$/, "")}\n${own}` : own;
		pictures += m.images;
		files += m.files ?? 0;
	}
	const nextText = back ? mergeReturned(currentText, currentImages, { text: back, images: pictures, files }, currentFiles) : currentText;
	return { text: nextText, reply: nextReply };
}

const SKILL_TOKEN_RE = /(?:^|\s)\/skill:([a-z0-9]+(?:-[a-z0-9]+)*)(?![A-Za-z0-9_/-])/g;

/** Names written as `/skill:name` in a message, in order of appearance, without repeats. Matches the server's parser. */
export function extractSkillNames(text: string, knownNames?: readonly string[]): string[] {
	if (!text.includes("/skill:")) return [];
	const out: string[] = [];
	for (const m of text.matchAll(SKILL_TOKEN_RE)) {
		const name = m[1]!;
		if (knownNames && !knownNames.includes(name)) continue;
		if (!out.includes(name)) out.push(name);
	}
	return out;
}

/** Advertised CLI commands bypass normal prompt trimming. */
export const promptInputText = (text: string, verbatim = false): string => verbatim ? text : text.trim();

// Rewind may already have removed the message. A lock blocks focus, not draft recovery.
export function recoverPrefill(draft: string, incoming: string, locked: boolean) {
	const text = draft.trim() ? `${draft.trimEnd()}\n${incoming}` : incoming;
	return { text, caret: text.length, focus: !locked };
}
