import { expect, test } from "bun:test";
import { Glob } from "bun";
import { dirname, join, normalize } from "node:path";

/**
 * Which way the app's modules may depend on each other, server and client:
 * - no import cycles (types and `import()` do not count: neither runs when a module loads);
 * - routes translate HTTP and leave the database to the services they call; only app.ts wires routes in;
 * - `server/src/shared` is used by both sides, so it imports nothing outside itself;
 * - the client's `lib` does not import components, except where it hands them to extensions.
 * Fix the import rather than adding an exception; an exception needs a reason next to it.
 */
const APP = join(import.meta.dir, "..", "..");

/** The building blocks a trusted extension component imports from `pipaya`. */
const LIB_MAY_IMPORT_COMPONENTS = new Set(["client/src/lib/extensions/kit.ts"]);

const IMPORT = /^[ \t]*(?:import|export)\s+(?!type\b)(?:[\w$*\s{},]+?\s+from\s+)?["']([^"']+)["']/gm;

const posix = (path: string) => path.replaceAll("\\", "/");

/** The modules a source loads when it is loaded itself, as written. */
const importsIn = (code: string): string[] => [...code.matchAll(IMPORT)].map((m) => m[1]!);

async function sources(): Promise<Map<string, string>> {
	const files = new Map<string, string>();
	for await (const file of new Glob("{server,client}/src/**/*.{ts,svelte}").scan({ cwd: APP, onlyFiles: true })) {
		if (!file.endsWith(".d.ts")) files.set(posix(file), await Bun.file(join(APP, file)).text());
	}
	return files;
}

function graphOf(files: Map<string, string>): Map<string, string[]> {
	const graph = new Map<string, string[]>();
	for (const [file, code] of files) {
		const targets = new Set<string>();
		for (const spec of importsIn(code)) {
			const base = spec.startsWith("@shared/") ? `server/src/shared/${spec.slice(8)}` : spec.startsWith(".") ? posix(normalize(join(dirname(file), spec))) : null;
			if (base === null) continue;
			const hit = [base, `${base}.ts`, `${base}/index.ts`].find((path) => files.has(path));
			// Outside the scanned sources (package.json, an asset): keep the path, so a rule can still see it.
			// A Svelte component renders itself recursively by importing itself.
			if (hit !== file) targets.add(hit ?? base);
		}
		graph.set(file, [...targets]);
	}
	return graph;
}

/** One path for each cycle a depth-first walk meets. */
function cyclesIn(graph: Map<string, string[]>): string[] {
	const done = new Set<string>();
	const path: string[] = [];
	const found: string[] = [];
	const visit = (file: string) => {
		const at = path.indexOf(file);
		if (at >= 0) return void found.push([...path.slice(at), file].join(" -> "));
		if (done.has(file)) return;
		path.push(file);
		for (const next of graph.get(file) ?? []) visit(next);
		path.pop();
		done.add(file);
	};
	for (const file of graph.keys()) visit(file);
	return found;
}

const files = await sources();
const graph = graphOf(files);
const edges = [...graph].flatMap(([from, to]) => to.map((target) => ({ from, to: target })));
const broken = (rule: (from: string, to: string) => boolean) => edges.filter((e) => rule(e.from, e.to)).map((e) => `${e.from} -> ${e.to}`);

test("the import scan sees values and side effects, not types or dynamic imports", () => {
	expect(importsIn([
		'import a, { type B } from "./a";',
		'import {\n\tc,\n\td,\n} from "./c";',
		'import * as e from "./e";',
		'export * from "./f";',
		'export { g } from "./g";',
		'import "./h.css";',
		'import type { I } from "./i";',
		'export type { J } from "./j";',
		'const k = await import("./k");',
	].join("\n"))).toEqual(["./a", "./c", "./e", "./f", "./g", "./h.css"]);
	expect(cyclesIn(new Map([["a", ["b"]], ["b", ["c"]], ["c", ["b"]]]))).toEqual(["b -> c -> b"]);
	// A scan that silently found nothing would pass every rule below.
	expect(files.size).toBeGreaterThan(500);
	expect(graph.get("server/src/app.ts")).toContain("server/src/store.ts");
	expect(graph.get("client/src/App.svelte")).toContain("client/src/lib/store.svelte.ts");
});

test("modules do not import each other in a cycle", () => {
	expect(cyclesIn(graph)).toEqual([]);
});

test("routes leave the database to services, and only app.ts wires routes in", () => {
	const isRoute = (file: string) => file.startsWith("server/src/routes/");
	const direct = [...files].filter(([file, code]) => isRoute(file) && (importsIn(code).includes("bun:sqlite") || /\.(?:query|prepare)\s*(?:<[^()]*>)?\(\s*["'`]/.test(code))).map(([file]) => file);
	expect(direct).toEqual([]);
	expect(broken((from, to) => isRoute(to) && !isRoute(from) && from !== "server/src/app.ts")).toEqual([]);
});

test("shared code stands alone, and the client takes nothing else from the server", () => {
	const shared = "server/src/shared/";
	expect(broken((from, to) => from.startsWith(shared) && !to.startsWith(shared))).toEqual([]);
	expect(broken((from, to) => from.startsWith("client/") && to.startsWith("server/") && !to.startsWith(shared))).toEqual([]);
});

test("the client's lib does not import components", () => {
	expect(broken((from, to) => from.startsWith("client/src/lib/") && to.startsWith("client/src/components/") && !LIB_MAY_IMPORT_COMPONENTS.has(from))).toEqual([]);
});
