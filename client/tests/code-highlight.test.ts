import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import {
	MAX_HIGHLIGHT_CHARS,
	highlightCacheStats,
	highlightCode,
	languageFromPath,
	languageOf,
	onHighlightReady,
	preloadLanguage,
} from "../src/lib/code-highlight";

/** Resolves on the next "a grammar finished loading" signal. */
const ready = () => new Promise<void>((resolve) => { const off = onHighlightReady(() => { off(); resolve(); }); });

async function ensure(label: string) {
	while (highlightCode("x", label) === "wait") await ready();
}

/** A block well past the size worth caching (`code-highlight` keeps only bigger ones); `marker` changes its content. */
const bigTs = (marker: string) =>
	Array.from({ length: 40 }, (_, i) => `const ${marker.replace(/\W/g, "_")}${i} = "${marker} ${i}"; // filler`).join("\n");

describe("languageOf", () => {
	test("fence labels models write map to the grammar that draws them", () => {
		expect(languageOf("ts")).toBe("typescript");
		expect(languageOf("TSX")).toBe("typescript");
		expect(languageOf(" js ")).toBe("javascript");
		expect(languageOf("sh")).toBe("bash");
		expect(languageOf("py")).toBe("python");
		expect(languageOf("yml")).toBe("yaml");
		expect(languageOf("html")).toBe("xml");
		expect(languageOf("c++")).toBe("cpp");
		expect(languageOf("rust")).toBe("rust");
	});
	test("no label, an unknown one, or an inherited property name is plain text", () => {
		for (const label of ["", "   ", null, undefined, "text", "brainfuck", "constructor", "__proto__", "toString"]) expect(languageOf(label), String(label)).toBeNull();
	});
});

describe("highlightCode", () => {
	test("plain text needs nothing loaded", () => {
		expect(highlightCode("a < b", "")).toBeNull();
		expect(highlightCode("a < b", "nope")).toBeNull();
		expect(highlightCode("", "ts")).toBeNull();
	});

	test("the first block of a language waits for its grammar, then is coloured with its text escaped", async () => {
		const done = ready();
		expect(highlightCode("const a = 1;", "ts")).toBe("wait");
		// asking again while it loads does not start a second fetch, and still waits
		expect(highlightCode("const b = 2;", "typescript")).toBe("wait");
		await done;
		const html = highlightCode('const a = "<img src=x onerror=alert(1)>" & 1; // ok', "ts")!;
		expect(html).toContain('<span class="hljs-keyword">const</span>');
		expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
		expect(html).not.toContain("<img");
		// the text is all there, as written
		const dom = new Window();
		const el = dom.document.createElement("code");
		el.innerHTML = html;
		expect(el.textContent).toBe('const a = "<img src=x onerror=alert(1)>" & 1; // ok');
	});

	test("a block too big for one pass stays plain", async () => {
		preloadLanguage("json");
		await ready();
		expect(highlightCode("{\"a\": 1}", "json")).toContain("hljs-number");
		expect(highlightCode(`[${"1,".repeat(MAX_HIGHLIGHT_CHARS)}1]`, "json")).toBeNull();
	});

	test("each listener hears a load once and can stop listening", async () => {
		let calls = 0;
		const off = onHighlightReady(() => calls++);
		const done = ready();
		preloadLanguage("go");
		await done;
		expect(calls).toBe(1);
		off();
		const next = ready();
		preloadLanguage("rust");
		await next;
		expect(calls).toBe(1);
		// an already loaded grammar is not fetched again: no new signal
		preloadLanguage("go");
		expect(highlightCode("package main", "golang")).toContain("hljs-keyword");
	});
});

describe("highlight cache", () => {
	test("a repeated large block is coloured once and drawn identically from the cache", async () => {
		await ensure("ts");
		await ensure("json");
		const code = bigTs("hit");
		const first = highlightCode(code, "ts")!;
		expect(first.length).toBeGreaterThan(1024);
		const before = { ...highlightCacheStats };
		// the same code under three labels of one grammar is one entry, whatever the caller's spelling
		expect(highlightCode(code, "typescript")).toBe(first);
		expect(highlightCode(code, "TSX")).toBe(first);
		expect(highlightCacheStats.hits - before.hits).toBe(2);
		expect(highlightCacheStats.misses - before.misses).toBe(0);
		// the same code under another grammar is another entry: the key is per grammar
		expect(highlightCode(code, "json")).not.toBe(first);
	});

	test("small blocks, oversized blocks and unknown labels are never kept", async () => {
		await ensure("ts");
		const before = { ...highlightCacheStats };
		// too small to be worth keeping: colouring it again is cheaper than the lookup
		expect(highlightCode("const a = 1;", "ts")).toContain("hljs-keyword");
		expect(highlightCode("const a = 1;", "ts")).toContain("hljs-keyword");
		// too big for one pass, and a label with no grammar: both plain, nothing to keep
		expect(highlightCode(`[${"1,".repeat(MAX_HIGHLIGHT_CHARS)}1]`, "json")).toBeNull();
		expect(highlightCode("a < b", "nope")).toBeNull();
		expect(highlightCacheStats.hits).toBe(before.hits);
		expect(highlightCacheStats.misses).toBe(before.misses);
	});

	test("a block still waiting for its grammar is not kept", async () => {
		const before = { ...highlightCacheStats };
		const code = bigTs("waiting");
		const done = ready();
		// python is not loaded yet: the block waits, and is drawn again in colour once the grammar is there
		expect(highlightCode(code, "python3")).toBe("wait");
		expect(highlightCode(code, "py")).toBe("wait");
		expect(highlightCacheStats.hits).toBe(before.hits);
		expect(highlightCacheStats.misses).toBe(before.misses);
		await done;
		// once the grammar is there the same block is coloured, drawn again rather than served from a cached wait
		const coloured = highlightCode(code, "python");
		expect(coloured).not.toBeNull();
		expect(coloured).not.toBe("wait");
	});

	test("the cache keeps a bounded number of entries, letting the oldest go", async () => {
		await ensure("rust");
		const first = bigTs("evict-first");
		const html = highlightCode(first, "rust")!;
		// 39 other large blocks push the first one out of the bound
		for (let i = 0; i < 39; i++) highlightCode(bigTs(`evict-${i}`), "rust");
		const before = { ...highlightCacheStats };
		highlightCode(bigTs("evict-38"), "rust");
		expect(highlightCacheStats.hits).toBe(before.hits + 1); // the newest block is still there
		const after = { ...highlightCacheStats };
		expect(highlightCode(first, "rust")).toBe(html); // the oldest went: coloured again, drawn the same
		expect(highlightCacheStats.hits).toBe(after.hits);
		expect(highlightCacheStats.misses).toBe(after.misses + 1);
	});

	test("a grammar that arrives empties the cache, so embedded highlighting is redone", async () => {
		await ensure("markdown");
		// `xml` is not loaded yet, so the HTML in this block stays plain text
		const code = bigTs("embed") + "\n\n<div><span>embedded</span></div>";
		const plain = highlightCode(code, "markdown")!;
		expect(plain).toContain("&lt;div&gt;");
		const before = { ...highlightCacheStats };
		await ensure("xml");
		// after `xml` loads the same block is coloured again, not served from the cache
		const coloured = highlightCode(code, "markdown")!;
		expect(highlightCacheStats.misses).toBe(before.misses + 1);
		expect(coloured).not.toBe(plain);
		expect(coloured).toContain('class="hljs-tag"');
	});
});

test("Windows script paths load batch and PowerShell grammars", async () => {
	for (const [name, language, sample] of [
		["Install.CMD", "dos", "@echo off"], ["run.bat", "dos", "echo %PATH%"],
		["setup.ps1", "powershell", "$name = 'Ember'"], ["module.psm1", "powershell", "function Test {}"],
		["data.psd1", "powershell", "@{ Key = 'value' }"],
	] as const) {
		const label = languageFromPath(name);
		expect(label).toBe(language);
		if (highlightCode(sample, label) === "wait") await ready();
		expect(highlightCode(sample, label)).toContain("hljs-");
	}
});
