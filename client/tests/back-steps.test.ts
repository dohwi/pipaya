import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { compileModule } from "svelte/compiler";
import ts from "typescript";
import type { BackTrailOptions } from "../src/lib/back-steps.svelte";

// The real rune module, driven by a small rune rig. `backLayer` is a plain stack here (dialog.test.ts covers the real one).
type Layer = { onclose: () => void; dismissible?: boolean };
type Trail = { depth: number; back(): void; skip(): void };
/** A `usable` over rune state: `add` closes a place the way a closed tab or a removed card changes its own store. */
interface Gone {
	usable(place: string): boolean;
	add(place: string): void;
}
interface Rig {
	trail<T>(first: T, o: Omit<BackTrailOptions<T>, "place" | "restore">): { place: T; trail: Trail; stop(): void };
	steps(first: number, ready?: () => boolean): { n: number; stop(): void };
	gone(): Gone;
	flushSync(): void;
}
let h: Rig;
let dir: string;
const layers: Layer[] = [];
const g = globalThis as unknown as { __backLayer?: (l: Layer) => () => void };

beforeAll(async () => {
	dir = await mkdtemp(join(process.cwd(), "tests", ".back-steps-"));
	g.__backLayer = (l) => {
		const own = { layer: l };
		layers.push(own as never);
		return () => void layers.splice(layers.indexOf(own as never), 1);
	};
	const source = ts.transpileModule(await Bun.file(resolve("src/lib/back-steps.svelte.ts")).text(), { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext } }).outputText;
	// bun resolves "svelte" to the server build, where flushSync does nothing
	const client = JSON.stringify(resolve("node_modules/svelte/src/index-client.js"));
	const compile = (code: string, filename: string) => compileModule(code, { filename, generate: "client" }).js.code.replace(/from ["']svelte["']/g, `from ${client}`);
	await writeFile(join(dir, "dialog.mjs"), "export const backLayer = (l) => globalThis.__backLayer(l);");
	await writeFile(join(dir, "back-steps.mjs"), compile(source, "back-steps.svelte.js").replace('"./dialog"', '"./dialog.mjs"'));
	await writeFile(join(dir, "rig.mjs"), compile(`
		import { flushSync } from "svelte";
		import { backSteps, backTrail } from "./back-steps.mjs";
		export { flushSync };
		export function trail(first, o) {
			let place = $state.raw(first), t;
			const stop = $effect.root(() => { t = backTrail({ ...o, place: () => place, restore: (p) => (place = p) }); });
			return { get place() { return place; }, set place(v) { place = v; flushSync(); }, trail: t, stop };
		}
		export function steps(first, ready) {
			let n = $state(first);
			const stop = $effect.root(() => backSteps(() => n, () => n--, ready));
			return { get n() { return n; }, set n(v) { n = v; flushSync(); }, stop };
		}
		export function gone() {
			let closed = $state.raw([]);
			return {
				usable: (place) => !closed.includes(place),
				add(place) { closed = [...closed, place]; flushSync(); },
			};
		}
	`, "rig.svelte.js"));
	h = await import(join(dir, "rig.mjs"));
});
afterAll(async () => {
	delete g.__backLayer;
	if (dir) await rm(dir, { recursive: true, force: true });
});
beforeEach(() => void (layers.length = 0));

const top = () => (layers[layers.length - 1] as unknown as { layer: Layer }).layer;
const press = () => {
	top().onclose();
	h.flushSync();
};
const start = async () => {
	h.flushSync();
	await Promise.resolve();
};
const text = { key: (p: string) => p };

describe("backSteps", () => {
	test("holds one layer per step and drops them with the component", async () => {
		const s = h.steps(0);
		await start();
		s.n = 2;
		expect(layers.length).toBe(2);
		press();
		expect([s.n, layers.length]).toEqual([1, 1]);
		s.stop();
		expect(layers.length).toBe(0);
	});
	test("a page open from the start steps in only after the dialog around it", async () => {
		const s = h.steps(1);
		h.flushSync();
		expect(layers.length).toBe(0);
		await Promise.resolve();
		expect(layers.length).toBe(1);
		s.stop();
	});
	test("closed before that: nothing is left behind", async () => {
		const s = h.steps(1);
		h.flushSync();
		s.stop();
		await Promise.resolve();
		expect(layers.length).toBe(0);
	});
	test("not ready: the layer says it cannot be dismissed", async () => {
		let busy = true;
		const s = h.steps(1, () => !busy);
		await start();
		expect(top().dismissible).toBe(false);
		busy = false;
		expect(top().dismissible).toBe(true);
		s.stop();
	});
});

describe("backTrail", () => {
	test("walks back one place at a time, then leaves Back to the dialog", async () => {
		const s = h.trail("find", text);
		await start();
		s.place = "work";
		s.place = "recent";
		expect(layers.length).toBe(2);
		press();
		expect(s.place).toBe("work");
		press();
		expect(s.place).toBe("find");
		expect(layers.length).toBe(0);
		s.stop();
	});
	test("the same page refreshed is not a step, and Back restores its latest state", async () => {
		const s = h.trail({ id: "a", query: "" }, { key: (p) => p.id });
		await start();
		s.place = { id: "a", query: "typed" };
		expect(layers.length).toBe(0);
		s.place = { id: "b", query: "" };
		press();
		expect(s.place).toEqual({ id: "a", query: "typed" });
		s.stop();
	});
	test("going up takes the step away instead of adding one", async () => {
		const s = h.trail("list", { ...text, up: (_from, to) => to === "list" });
		await start();
		s.place = "detail";
		s.place = "list";
		expect(s.trail.depth).toBe(0);
		s.stop();
	});
	test("skips places that are gone", async () => {
		const gone = new Set<string>();
		const s = h.trail("a", { ...text, usable: (p) => !gone.has(p) });
		await start();
		s.place = "b";
		s.place = "c";
		gone.add("b");
		press();
		expect(s.place).toBe("a");
		expect(layers.length).toBe(0);
		s.stop();
	});
	test("closing the inactive file releases the last step without a wasted Back press", async () => {
		const gone = h.gone();
		const s = h.trail("a", { ...text, usable: gone.usable });
		await start();
		s.place = "b";
		expect(layers.length).toBe(1);
		gone.add("a");
		expect(s.trail.depth).toBe(0);
		expect(layers.length).toBe(0);
		s.stop();
	});
	test("removing a page coalesces adjacent visits without losing earlier destinations", async () => {
		const gone = h.gone();
		const s = h.trail("chat", { ...text, usable: gone.usable });
		await start();
		s.place = "a";
		s.place = "b";
		s.place = "a";
		s.place = "c";
		gone.add("b");
		expect(s.trail.depth).toBe(2);
		press();
		expect(s.place).toBe("a");
		press();
		expect(s.place).toBe("chat");
		expect(layers.length).toBe(0);
		s.stop();
	});
	test("closing forgets the trail, and an automatic change is not remembered", async () => {
		const s = h.trail<string | null>("a", { key: (p) => p! });
		await start();
		s.place = "b";
		s.place = null;
		expect(layers.length).toBe(0);
		s.place = "c";
		s.trail.skip();
		s.place = "d";
		expect(s.trail.depth).toBe(0);
		s.stop();
	});
});
