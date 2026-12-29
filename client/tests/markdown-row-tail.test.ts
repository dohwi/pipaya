import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { largeRowTail } from "../src/lib/markdown-split";
import { patchHtml } from "../src/lib/patch-html";

const dom = new Window();
Object.assign(globalThis, { window: dom, document: dom.document });
const { parseRuns, renderMarkdown, renderStreamingParts } = await import("../src/lib/markdown");
const table = "| one | two |\n|-----|-----|\n" + "| 2 | three |\n".repeat(3000);
const list = "- task marked **finished** with `code`\n".repeat(1100);

describe("large streaming row blocks", () => {
	for (const [name, source, selector] of [["table", table, "td"], ["list", list, "li strong"]] as const) {
		test(`${name}: only the overflow grows, even across partial markers`, () => {
			const head = `## ${name}\n\n`;
			const first = renderStreamingParts(head + source.slice(0, 40832));
			const el = dom.document.createElement("div");
			const patch = patchHtml(el, first);
			const stable = el.querySelector(selector);
			expect(stable).not.toBeNull();
			const preview = el.querySelector("pre")!;
			const text = preview.firstChild!;
			const range = dom.document.createRange();
			range.setStart(text, 2);
			range.setEnd(text, 7);
			const selected = range.toString();
			preview.scrollLeft = 17;
			const before = parseRuns.n;
			for (let n = 40836; n <= 40960; n += 4) {
				const src = head + source.slice(0, n);
				const frame = renderStreamingParts(src);
				expect(frame.settled).toBe(first.settled);
				patch.update(frame);
				expect(preview.textContent).toBe(src.slice(-frame.tailChars));
			}
			expect(parseRuns.n).toBe(before);
			expect(el.querySelector(selector)).toBe(stable);
			expect(el.querySelector("pre")?.firstChild).toBe(text);
			expect(range.toString()).toBe(selected);
			expect(preview.scrollLeft).toBe(17);
		});
	}

	test("literal overflow cannot inject markup; stop and resume render the original source", () => {
		const src = list.slice(0, list.indexOf("\n", 13_000) + 1) + '- </pre><img src="x"> &amp; <b>literal</b> `copy me`';
		const el = dom.document.createElement("div");
		const frame = renderStreamingParts(src);
		const patch = patchHtml(el, frame);
		expect(el.querySelector("img,b")).toBeNull();
		expect(el.querySelector("pre")?.textContent).toBe(src.slice(-frame.tailChars));
		const finished = renderMarkdown(src);
		const full = dom.document.createElement("div");
		full.innerHTML = finished;
		patch.update(finished);
		expect(el.innerHTML).toBe(full.innerHTML);
		expect(el.querySelector("pre")).toBeNull();
		expect([...el.querySelectorAll("code")].at(-1)?.textContent).toBe("copy me");
		patch.update(renderStreamingParts(src + " and more"));
		expect(el.querySelector("pre")?.textContent).toEndWith(" and more");
	});

	test("small, nested, loose, fenced, invalid and reference-dependent blocks keep the normal parser", () => {
		for (const src of [list.slice(0, 500), table.slice(0, 500), `- parent\n\n${list}`, `\`\`\`md\n\n${table}`,
			table.replace("|-----|-----|", "|---|"), `${list}  - nested`, `${list}- --`, `${list}\nnext`,
			`[ref]: https://example.org\n\n${table}`, `${list}- [ref]: https://example.org`, `${list}\n[ref]: https://example.org`]) {
			expect(largeRowTail(src)).toBeUndefined();
		}
		const ref = "- [see][r]\n" + list.slice(0, 12500) + "\n\n[r]: https://example.org";
		expect(renderStreamingParts(ref).html).toBe(renderMarkdown(ref));
		expect(renderMarkdown(ref)).toContain('href="https://example.org"');
	});

	test("interleaved panes keep separate prefixes and restore table formatting on a new block", () => {
		const a = renderStreamingParts(table);
		const b = renderStreamingParts(list);
		expect(renderStreamingParts(table + "| next").settled).toBe(a.settled);
		expect(renderStreamingParts(list + "- next").settled).toBe(b.settled);
		const small = table.slice(0, table.indexOf("\n", 13_000) + 1);
		const done = renderStreamingParts(small + "\nnext paragraph");
		expect(done.settled).not.toContain("<pre>");
		expect(done.settled.match(/<tr>/g)?.length).toBe(small.split("\n").length - 2);
	});
});

for (const separator of [".", ")"]) test(`numbered stream stays in the same preview through a partial marker ${separator}`, () => {
	const list = Array.from({ length: 560 }, (_, i) => `${i + 1}${separator} a moderately long item with **text**\n`).join("");
	const settled = largeRowTail(list);
	expect(settled).toBeGreaterThan(0);
	const next = `561${separator} a new item`;
	for (let i = 1; i <= next.length; i++) expect(largeRowTail(list + next.slice(0, i))).toBe(settled);
	expect(largeRowTail(list + "561\ntext")).toBeUndefined();
	expect(largeRowTail(list + "1234567890")).toBeUndefined();
	expect(largeRowTail("- item\n".repeat(2400) + "123")).toBeUndefined();
});

test("dense lists keep a stable formatted prefix through both row and character limits", () => {
	const row = "- hello **world** 12345\n";
	expect(largeRowTail(row.repeat(100))).toBeUndefined();
	const src = row.repeat(161);
	const first = renderStreamingParts(src);
	expect(first.settled).toContain("<strong>world</strong>");
	expect(first.tailChars).toBeGreaterThan(0);
	const before = parseRuns.n;
	for (const n of [161, 420, 500, 750]) {
		const frame = renderStreamingParts(row.repeat(n) + "- <b>literal");
		expect(frame.settled).toBe(first.settled);
		expect(frame.html).toContain("&lt;b&gt;literal");
	}
	expect(parseRuns.n).toBe(before);
	expect(largeRowTail(src + "  - nested")).toBeUndefined();
	expect(largeRowTail("```md\n\n" + src)).toBeUndefined();
	expect(largeRowTail("| a |\n|---|\n" + "| a |\n".repeat(200))).toBeUndefined();
	expect(renderMarkdown(src).match(/<li>/g)).toHaveLength(161);
});
