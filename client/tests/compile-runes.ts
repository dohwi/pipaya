import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { compileModule } from "svelte/compiler";
import ts from "typescript";

/** Compile real runes per suite. Keep selected singletons (language, API error classes)
 * outside the bundle so tests and the code under test see the same instance. */
export async function loadRunes<T>(entry: string, externals: readonly string[] = []): Promise<T> {
	const lib = resolve(import.meta.dir, "../src/lib");
	const build = await Bun.build({
		entrypoints: [join(lib, `${entry}.ts`)], target: "bun",
		plugins: [{ name: "runes", setup(builder) {
			const shared = new Set(externals.map(name => join(lib, `${name}.ts`)));
			builder.onResolve({ filter: /\.ts$/ }, ({ path }) => shared.has(path) ? { path, external: true } : undefined);
			builder.onLoad({ filter: /\.svelte\.ts$/ }, async ({ path }) => {
				const source = ts.transpileModule(await Bun.file(path).text(), {
					compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
				}).outputText;
				// Bun keeps the original specifier for externals, so link to the actual file before bundling.
				const linked = externals.reduce((src, name) => src.replaceAll(`from "./${name}"`, `from ${JSON.stringify(join(lib, `${name}.ts`))}`), source);
				return { contents: compileModule(linked, { filename: path, generate: "client" }).js.code, loader: "js" };
			});
		} }],
	});
	if (!build.success) throw new Error(build.logs.join("\n"));
	const tmp = resolve(import.meta.dir, "../../tmp");
	await mkdir(tmp, { recursive: true });
	const dir = await mkdtemp(join(tmp, "runes-"));
	try {
		const file = join(dir, "bundle.mjs");
		await Bun.write(file, build.outputs[0]!);
		return await import(file) as T;
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}
