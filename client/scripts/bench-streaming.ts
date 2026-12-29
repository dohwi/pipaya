/**
 * Streaming markdown benchmark: feeds a long mixed answer to renderStreaming a few characters at a time (as tokens
 * arrive) and reports the total and the slowest frames. Run: `bun scripts/bench-streaming.ts [kB] [chars per frame]` from client/.
 */
import { Window } from "happy-dom";

const dom = new Window();
Object.assign(globalThis, { window: dom, document: dom.document });
const { renderStreaming, renderStreamingParts } = await import("../src/lib/markdown");
const { patchHtml } = await import("../src/lib/patch-html");
const { onHighlightReady, preloadLanguage } = await import("../src/lib/code-highlight");
// load the grammar first, as a running app has it after the first code block
await new Promise<void>((done) => {
	onHighlightReady(done);
	preloadLanguage("ts");
});

const section = (i: number) => `## Section ${i}

This is paragraph ${i} with **bold**, \`code\`, and a link to https://example.com/page/${i}. It keeps going for a while
so that the paragraph is about as long as the ones a model writes when it explains something in detail.

- first point about item ${i}
- second point, with *emphasis*
  - a nested point
- third point

1. step one
2. step two

\`\`\`ts
function f${i}(x: number): number {
	return x * ${i} + 1;
}
\`\`\`

| col a | col b |
| ----- | ----- |
| ${i}  | ${i * 2} |

> a quote ${i}

`;

// Measure the expensive end of a single block, not the many cheap frames at the start.
// Includes DOM patching but not browser layout: happy-dom has no layout engine.
function benchTail(name: string, header: string, row: string, kib = 40) {
	const size = kib * 1024;
	const src = header + row.repeat(Math.ceil(size / row.length));
	const patch = patchHtml(dom.document.createElement("div"), "");
	const times: number[] = [];
	for (let i = -3; i < 31; i++) {
		const frame = src.slice(0, size - (30 - i) * 4);
		const start = performance.now();
		patch.update(renderStreamingParts(frame));
		if (i >= 0) times.push(performance.now() - start);
	}
	times.sort((a, b) => a - b);
	const p = (q: number) => times[Math.ceil(times.length * q) - 1]!.toFixed(2);
	console.log(`${name} size=${kib}KiB step=4 frames=${times.length} p50=${p(0.5)}ms p95=${p(0.95)}ms max=${p(1)}ms >=50ms=${times.filter(t => t >= 50).length}`);
}

const kb = Number(process.argv[2] ?? 40);
let text = "";
for (let i = 0; text.length < kb * 1024; i++) text += section(i);

const step = Number(process.argv[3] ?? 4); // characters per token
const frames: number[] = [];
const t0 = performance.now();
for (let n = step; n < text.length + step; n += step) {
	const s = performance.now();
	renderStreaming(text.slice(0, n));
	frames.push(performance.now() - s);
}
const total = performance.now() - t0;
frames.sort((a, b) => b - a);
const p = (q: number) => frames[Math.floor(frames.length * q)]!.toFixed(2);
console.log(`size=${(text.length / 1024).toFixed(1)}kB frames=${frames.length} total=${total.toFixed(0)}ms mean=${(total / frames.length).toFixed(3)}ms p50=${p(0.5)} p99=${p(0.01)} max=${frames[0]!.toFixed(2)}ms`);

benchTail("table", "| one | two |\n|-----|-----|\n", "| 2 | three |\n");
benchTail("list", "", "- task marked **finished** with `code`\n");
benchTail("dense list", "", "- hello **world** 12345\n", 10);
