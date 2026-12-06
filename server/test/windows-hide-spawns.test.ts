import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

// The Windows desktop server is a GUI-subsystem image with no console of its own. A console child it starts
// (git, a CLI, a shell) gets a brand-new console window unless the spawn hides it, which flashes on screen.
const root = join(import.meta.dir, "../src");
const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true })
	.flatMap((e) => e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : []);

test("every server subprocess spawn hides its Windows console", () => {
	const missing: string[] = [];
	for (const file of files(root)) {
		const text = readFileSync(file, "utf8");
		// `Bun.spawn*` and node:child_process calls; `x.exec(...)` (SQL, RegExp) is not a process launch.
		for (const m of text.matchAll(/\bBun\.spawn(?:Sync)?\(|(?<![.\w]|function |private |async )(?:spawn|spawnSync|execFile|execFileSync|execSync)\(/g)) {
			// Options are passed in the same call: look at that call's text, not the whole file.
			if (!text.slice(m.index, m.index + 600).split(/\n\s*\n/)[0]?.includes("windowsHide")) {
				missing.push(`${relative(root, file)}:${text.slice(0, m.index).split("\n").length}`);
			}
		}
	}
	expect(missing).toEqual([]);
});
