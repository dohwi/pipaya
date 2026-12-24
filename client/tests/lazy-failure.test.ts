import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Window } from "happy-dom";

test("a part that cannot load or draw leaves the rest of the window up, and can be put away", async () => {
	const { build } = await import("vite");
	const { svelte } = await import("@sveltejs/vite-plugin-svelte");
	mkdirSync(resolve("tmp"), { recursive: true });
	const dir = mkdtempSync(resolve("tmp", "lazy-failure-"));
	const names = ["window", "document", "Node", "Element", "HTMLElement", "Text", "Comment", "DocumentFragment", "HTMLTemplateElement", "navigator", "location", "localStorage", "Event", "CustomEvent"] as const;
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
let { mode } = $props(); let open = $state(true); let data = $state({});
const offline = () => Promise.reject(new TypeError("Failed to fetch"));
const bad = () => Promise.resolve({ default: Bad });
</script>
<svelte:boundary><p>REST</p>
{#if mode === "offline"}{#if open}<Lazy load={offline} ondismiss={() => (open = false)} />{/if}{:else if mode === "bad"}<button id="fix" onclick={() => (data = { missing: { name: "PART" } })}>fix</button><Lazy load={bad} {data} />{:else}<Guard name="x"><Bad data={{}} /></Guard>{/if}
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
		for (const mode of ["offline", "bad", "guard"]) {
			const target = win.document.createElement("div");
			win.document.body.append(target);
			const stop = run(target, mode);
			await Bun.sleep(20);
			expect(target.textContent).toContain("REST");
			expect(target.textContent).not.toContain("WINDOW DOWN");
			const buttons = Array.from(target.querySelectorAll(".part-failed button")) as unknown as { click(): void }[];
			expect(buttons.length).toBe(mode === "offline" ? 3 : 2);
			if (mode !== "guard") {
				// a failed fetch: reload, copy, close. A render error: retry (after its data arrived), copy.
				if (mode === "bad") (target.querySelector("#fix") as unknown as { click(): void }).click();
				buttons[mode === "offline" ? 2 : 0]!.click();
				await Bun.sleep(20);
				if (mode === "bad") expect(target.textContent).toContain("PART");
				expect(target.querySelector(".part-failed")).toBeNull();
			}
			stop();
		}
		// The stand-in itself cannot draw (here: no Event, so its mount throws): the window's own boundary takes over, no endless loop.
		const working = Object.getOwnPropertyDescriptor(g, "CustomEvent")!;
		Object.defineProperty(g, "CustomEvent", { configurable: true, writable: true, value: class { constructor() { throw new Error("stand-in broke"); } } });
		const target = win.document.createElement("div");
		win.document.body.append(target);
		const stop = run(target, "guard");
		await Bun.sleep(50);
		Object.defineProperty(g, "CustomEvent", working);
		expect(target.textContent).toContain("WINDOW DOWN");
		stop();
	} finally {
		console.error = error;
		for (const [n, d] of keep) if (d) Object.defineProperty(g, n, d); else delete g[n];
		rmSync(dir, { recursive: true, force: true });
	}
}, 20000);
