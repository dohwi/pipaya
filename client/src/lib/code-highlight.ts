/**
 * Syntax colours for fenced code blocks, loaded only when an answer shows code.
 *
 * highlight.js core and each language are separate chunks: nothing is downloaded until a block in a known language
 * is rendered, then that one language (and the core, once). Rendering is synchronous (marked), so the first time a
 * language is met the block is drawn plain and marked as waiting; `onHighlightReady` tells the views to draw it again.
 * No language given, or one not listed here: plain text (guessing the language would need every grammar loaded).
 */
import type { HLJSApi, LanguageFn } from "highlight.js";
import { markupCache } from "./markup-cache";

type Loader = () => Promise<{ default: LanguageFn }>;

/** One grammar per entry; the keys are the names highlight.js registers them under. */
const LOADERS: Record<string, Loader> = {
	bash: () => import("highlight.js/lib/languages/bash"),
	c: () => import("highlight.js/lib/languages/c"),
	cpp: () => import("highlight.js/lib/languages/cpp"),
	csharp: () => import("highlight.js/lib/languages/csharp"),
	css: () => import("highlight.js/lib/languages/css"),
	dart: () => import("highlight.js/lib/languages/dart"),
	diff: () => import("highlight.js/lib/languages/diff"),
	dos: () => import("highlight.js/lib/languages/dos"),
	dockerfile: () => import("highlight.js/lib/languages/dockerfile"),
	go: () => import("highlight.js/lib/languages/go"),
	graphql: () => import("highlight.js/lib/languages/graphql"),
	ini: () => import("highlight.js/lib/languages/ini"),
	java: () => import("highlight.js/lib/languages/java"),
	javascript: () => import("highlight.js/lib/languages/javascript"),
	json: () => import("highlight.js/lib/languages/json"),
	kotlin: () => import("highlight.js/lib/languages/kotlin"),
	lua: () => import("highlight.js/lib/languages/lua"),
	makefile: () => import("highlight.js/lib/languages/makefile"),
	markdown: () => import("highlight.js/lib/languages/markdown"),
	nginx: () => import("highlight.js/lib/languages/nginx"),
	php: () => import("highlight.js/lib/languages/php"),
	powershell: () => import("highlight.js/lib/languages/powershell"),
	protobuf: () => import("highlight.js/lib/languages/protobuf"),
	python: () => import("highlight.js/lib/languages/python"),
	ruby: () => import("highlight.js/lib/languages/ruby"),
	rust: () => import("highlight.js/lib/languages/rust"),
	scss: () => import("highlight.js/lib/languages/scss"),
	shell: () => import("highlight.js/lib/languages/shell"),
	sql: () => import("highlight.js/lib/languages/sql"),
	swift: () => import("highlight.js/lib/languages/swift"),
	typescript: () => import("highlight.js/lib/languages/typescript"),
	xml: () => import("highlight.js/lib/languages/xml"),
	yaml: () => import("highlight.js/lib/languages/yaml"),
};

/** Fence labels models write, to the grammar that draws them. A label that is a grammar's own name needs no entry. */
const ALIASES: Record<string, string> = {
	sh: "bash", zsh: "bash", ksh: "bash",
	console: "shell", shellsession: "shell", terminal: "shell",
	js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript", node: "javascript",
	ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
	py: "python", python3: "python", py3: "python",
	rs: "rust", golang: "go", kt: "kotlin", kts: "kotlin", rb: "ruby",
	"c++": "cpp", cc: "cpp", cxx: "cpp", hpp: "cpp", h: "c", cs: "csharp", "c#": "csharp",
	ps: "powershell", ps1: "powershell", psm1: "powershell", psd1: "powershell", pwsh: "powershell",
	bat: "dos", cmd: "dos", batch: "dos",
	yml: "yaml", toml: "ini", conf: "ini", cfg: "ini", properties: "ini", env: "bash",
	html: "xml", htm: "xml", xhtml: "xml", svg: "xml", plist: "xml", svelte: "xml", vue: "xml",
	jsonc: "json", json5: "json", jsonl: "json", ndjson: "json",
	md: "markdown", mdx: "markdown", patch: "diff", docker: "dockerfile", containerfile: "dockerfile",
	make: "makefile", mk: "makefile", proto: "protobuf", gql: "graphql", sass: "scss",
};

/** Bigger blocks stay plain: one highlight pass is linear but slow on huge pastes (40 kB of TypeScript takes ~40 ms). */
export const MAX_HIGHLIGHT_CHARS = 60_000;

/** The grammar a fence label stands for, or null when there is none to load (plain text). */
export function languageOf(label: string | undefined | null): string | null {
	const key = (label ?? "").trim().toLowerCase();
	if (!key) return null;
	const name = ALIASES[key] ?? key;
	return Object.hasOwn(LOADERS, name) ? name : null;
}

const SPECIAL_FILES: Record<string, string> = {
	dockerfile: "dockerfile",
	containerfile: "dockerfile",
	makefile: "makefile",
	gnumakefile: "makefile",
	"nginx.conf": "nginx",
	".bashrc": "bash",
	".zshrc": "bash",
	".profile": "bash",
	".bash_profile": "bash",
	".env": "bash",
};

/** Infer a highlight.js grammar name from a file path (basename or extension), or null for plain text. */
export function languageFromPath(path: string | undefined | null): string | null {
	const clean = (path ?? "").trim().replace(/[\\/]+$/, "");
	if (!clean) return null;
	const base = (clean.split(/[\\/]/).at(-1) ?? "").toLowerCase();
	if (!base) return null;
	if (Object.hasOwn(SPECIAL_FILES, base)) return SPECIAL_FILES[base]!;
	if (base.startsWith("dockerfile.")) return "dockerfile";
	if (base.startsWith(".env.")) return "bash";
	const dot = base.lastIndexOf(".");
	if (dot <= 0 || dot === base.length - 1) return null;
	return languageOf(base.slice(dot + 1));
}

/**
 * Split highlight.js HTML into per-line HTML strings, balancing any `<span ...>` tags that cross a newline
 * (e.g. multi-line comments or template literals) so each line can be placed inside its own grid row.
 */
export function splitHighlightedLines(html: string): string[] {
	const lines = html.split("\n");
	const out: string[] = [];
	const openTags: string[] = [];
	const tagRe = /<span\b[^>]*>|<\/span>/g;
	for (const raw of lines) {
		const prefix = openTags.join("");
		tagRe.lastIndex = 0;
		for (let m = tagRe.exec(raw); m; m = tagRe.exec(raw)) {
			if (m[0] === "</span>") {
				openTags.pop();
			} else {
				openTags.push(m[0]);
			}
		}
		const suffix = "</span>".repeat(openTags.length);
		out.push(`${prefix}${raw}${suffix}`);
	}
	return out;
}

// Exact keys include the grammar and copy the code out of the original message.
// markupCache charges both key and output; small, rapidly changing snippets bypass it.
const newCache = () => markupCache(24, 1_000_000);
let cache = newCache();
export const highlightCacheStats = { hits: 0, misses: 0 };

let hljs: HLJSApi | null = null;
let core: Promise<HLJSApi> | null = null;
/** Grammars by name: registered, loading, or failed (a failed one stays plain and is not fetched again). */
const state = new Map<string, "ready" | "loading" | "failed">();
const listeners = new Set<() => void>();

/** Called once each time a grammar finishes loading (or fails): blocks that were waiting can be drawn again. */
export function onHighlightReady(fn: () => void): () => void {
	listeners.add(fn);
	return () => listeners.delete(fn);
}

const loadCore = () =>
	(core ??= import("highlight.js/lib/core").then((m) => {
		hljs = m.default;
		return hljs;
	}));

/** Start fetching the grammar for `label` (and the core) if it is not there yet. No-op for plain text. */
export function preloadLanguage(label: string | undefined | null): void {
	const name = languageOf(label);
	if (!name || state.has(name)) return;
	state.set(name, "loading");
	void Promise.all([loadCore(), LOADERS[name]!()])
		.then(([api, lang]) => {
			api.registerLanguage(name, lang.default);
			state.set(name, "ready");
			// Blocks drawn plain before this grammar arrived (an embedded fence, say) may now be coloured after all.
			cache = newCache();
		})
		.catch(() => {
			state.set(name, "failed");
			// a failed core fetch may succeed for the next grammar
			if (!hljs) core = null;
		})
		.finally(() => {
			for (const fn of [...listeners]) fn();
		});
}

/**
 * The block's code as highlighted HTML (text escaped, tokens in `hljs-*` spans), "wait" when its grammar is still on its
 * way (fetching starts now), or null to draw it plain: no or unknown language, a failed fetch, or too big a block.
 */
export function highlightCode(code: string, label: string | undefined | null): string | "wait" | null {
	const name = languageOf(label);
	if (!name || !code || code.length > MAX_HIGHLIGHT_CHARS) return null;
	const s = state.get(name);
	if (s === "failed") return null;
	if (s !== "ready" || !hljs) {
		preloadLanguage(label);
		return "wait";
	}
	const key = code.length >= 512 ? JSON.stringify([name, code]) : "";
	if (key) {
		const hit = cache.get(key);
		if (hit !== undefined) {
			highlightCacheStats.hits++;
			return hit;
		}
		highlightCacheStats.misses++;
	}
	try {
		const html = hljs.highlight(code, { language: name, ignoreIllegals: true }).value;
		if (key && html.length <= 200_000) cache.set(key, html);
		return html;
	} catch {
		return null;
	}
}

/** Highlight `code` and split into balanced per-line HTML strings, or null when plain/loading. */
export function highlightLines(code: string, label: string | undefined | null): string[] | null {
	const normalized = code.replace(/\r\n?/g, "\n");
	const res = highlightCode(normalized, label);
	if (!res || res === "wait") return null;
	return splitHighlightedLines(res);
}
