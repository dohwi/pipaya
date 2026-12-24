import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Window } from "happy-dom";

test("a part that cannot load or draw leaves the rest of the window up, and can be put away", async () => {
	const { build } = await import("vite");
	const { svelte } = await import("@sveltejs/vite-plugin-svelte");
	mkdirSync(resolve("tmp"), { recursive: true });
	const dir = mkdtempSync(resolve("tmp", "lazy-failure-"));
	const names = ["window", "document", "Node", "Element", "HTMLElement", "Text", "Comment", "DocumentFragment", "HTMLTemplateElement", "navigator", "location", "localStorage", "Event", "CustomEvent", "customElements"] as const;
	const g = globalThis as Record<string, unknown>;
	const keep = names.map((n) => [n, Object.getOwnPropertyDescriptor(g, n)] as const);
	const error = console.error;
	try {
		const ui = resolve("src/components/ui");
		writeFileSync(join(dir, "Bad.svelte"), `<script>let { data } = $props();</script><p>{data.missing.name}</p>`);
		writeFileSync(join(dir, "Page.svelte"), `<script>
import Lazy from ${JSON.stringify(join(ui, "Lazy.svelte"))};
import Guard from ${JSON.stringify(join(ui, "Guard.svelte"))};
import Bad from "./Bad.svelte";
import { onPartFailure } from ${JSON.stringify(resolve("src/lib/part-failure.ts"))};
let told = $state([]); onPartFailure((f) => told.push(f.loading ? "TOLD load" : "TOLD draw"));
let { mode } = $props(); let open = $state(true); let data = $state({});
const offline = () => Promise.reject(new TypeError("Failed to fetch"));
const broken = () => { throw new Error("stand-in broke"); };
const bad = () => Promise.resolve({ default: Bad });
</script>
<svelte:boundary><p>REST {told.join()}</p>
{#if mode === "offline"}{#if open}<Lazy load={offline} ondismiss={() => (open = false)} />{/if}{:else if mode === "bad"}{#if open}<Lazy load={bad} {data} onclose={() => (open = false)} />{/if}{:else if mode === "inline"}<button id="fix" onclick={() => (data = { missing: { name: "PART" } })}>fix</button><Lazy load={bad} inline {data} />{:else if mode === "drawer"}<button id="fix" onclick={() => (open = !open)}>open</button><Guard name="d" shape="toast" hidden={open} onclose={() => (open = true)}><Bad data={{}} /></Guard>{:else if mode === "broken"}<Guard name="x" shape={broken()}><Bad data={{}} /></Guard>{:else}<Guard name="x"><Bad data={{}} /></Guard>{/if}
{#snippet failed()}WINDOW DOWN{/snippet}</svelte:boundary>`);
		writeFileSync(join(dir, "entry.js"), `import { mount, unmount } from "svelte"; import Page from "./Page.svelte";
export const run = (target, mode) => { const p = mount(Page, { target, props: { mode } }); return () => unmount(p); };`);
		await build({
			root: dir, logLevel: "silent", configFile: false, plugins: [svelte({ configFile: false })],
			resolve: { alias: { "@shared": resolve("../server/src/shared") } },
			build: { outDir: join(dir, "out"), minify: false, lib: { entry: join(dir, "entry.js"), formats: ["es"], fileName: "entry" } },
		});
		const win = new Window({ url: "http://localhost/" });
		for (const n of names) Object.defineProperty(g, n, { configurable: true, writable: true, value: n === "window" ? win : (win as unknown as Record<string, unknown>)[n] });
		console.error = () => {};
		const { run } = await import(join(dir, "out", "entry.js"));
		for (const mode of ["offline", "bad", "inline", "drawer", "guard"]) {
			const target = win.document.createElement("div");
			win.document.body.append(target);
			const stop = run(target, mode);
			await Bun.sleep(20);
			expect(target.textContent).toContain("REST");
			expect(target.textContent).not.toContain("WINDOW DOWN");
			const click = async (el: unknown) => {
				(el as { click(): void }).click();
				await Bun.sleep(20);
			};
			const box = target.querySelector(".part-failed");
			// a dialog closes and is told as a toast; a part with a place in the page keeps it
			if (mode === "offline" || mode === "bad") {
				expect(target.textContent).toContain(mode === "offline" ? "TOLD load" : "TOLD draw");
				expect(box).toBeNull();
			} else if (mode === "drawer") {
				// closed: silent. Each opening tries again, and says so once
				expect(target.textContent).not.toContain("TOLD");
				await click(target.querySelector("#fix"));
				expect(target.textContent!.match(/TOLD draw/g)).toHaveLength(1);
				await click(target.querySelector("#fix"));
				expect(target.textContent!.match(/TOLD draw/g)).toHaveLength(2);
				expect(target.querySelector(".part-failed")).toBeNull();
			} else {
				expect(box).not.toBeNull();
				expect(target.textContent).not.toContain("TOLD");
				if (mode === "inline") {
					await click(target.querySelector("#fix"));
					await click(target.querySelector(".part-failed button"));
					expect(target.textContent).toContain("PART");
					expect(target.querySelector(".part-failed")).toBeNull();
				}
			}
			stop();
		}
		// The stand-in itself cannot draw: the window's own boundary takes over, no endless loop.
		const target = win.document.createElement("div");
		win.document.body.append(target);
		const stop = run(target, "broken");
		await Bun.sleep(50);
		expect(target.textContent).toContain("WINDOW DOWN");
		stop();
	} finally {
		console.error = error;
		for (const [n, d] of keep) if (d) Object.defineProperty(g, n, d); else delete g[n];
		rmSync(dir, { recursive: true, force: true });
	}
}, 20000);
