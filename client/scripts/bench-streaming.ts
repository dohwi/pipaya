/**
 * Streaming markdown benchmark: feeds a long mixed answer to renderStreaming a few characters at a time (as tokens
 * arrive) and reports the total and the slowest frames. Run: `bun scripts/bench-streaming.ts [kB] [chars per frame]` from client/.
 */
import { Window } from "happy-dom";

const dom = new Window();
Object.assign(globalThis, { window: dom, document: dom.document });
const { renderStreaming } = await import("../src/lib/markdown");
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
