import { describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

/**
 * Windows: a child started without `windowsHide` (CREATE_NO_WINDOW) can pop a console window that flashes and closes.
 * Every process spawn under server/src must pass `windowsHide: true` in its own call, or go through a helper that adds it.
 */
const SRC = join(import.meta.dir, "..", "src");
const SPAWN = /\b(?:Bun\.spawnSync|Bun\.spawn|spawnSync|execFileSync|execFile|execSync)\s*\(|["'](?:node:)?child_process["']|\bBun\.\$/g;
/** Calls whose options come from a helper that already adds `windowsHide` (file -> helper name seen in the call). */
const HELPERS: Record<string, RegExp> = { "acp/tools.ts": /\bopts\(/ };
/** The adapter preload in acp/tools.ts wraps node:child_process to add `windowsHide` to every spawn of the adapter. */
const WRAPPERS = new Set(['acp/tools.ts "node:child_process"']);

function files(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
		const p = join(dir, e.name);
		if (e.isDirectory()) return files(p);
		return /\.(ts|js)$/.test(e.name) && !/\.test\./.test(e.name) ? [p] : [];
	});
}

/** The text of the call starting at `from`, up to its closing paren. */
function callText(src: string, from: number): string {
	const open = src.indexOf("(", from);
	let depth = 0;
	for (let i = open; i < src.length; i++) {
		if (src[i] === "(") depth++;
		else if (src[i] === ")" && --depth === 0) return src.slice(from, i + 1);
	}
	return src.slice(from);
}

export function unhiddenSpawns(root = SRC): string[] {
	const bad: string[] = [];
	for (const f of files(root)) {
		const rel = relative(root, f).replaceAll("\\", "/");
		const src = readFileSync(f, "utf8");
		for (const m of src.matchAll(SPAWN)) {
			const line = src.slice(0, m.index).split("\n").length;
			const here = src.slice(src.lastIndexOf("\n", m.index) + 1, src.indexOf("\n", m.index));
			if (/^\s*(\/\/|\*)/.test(here)) continue; // comment
			if (WRAPPERS.has(`${rel} ${m[0]}`)) continue;
			if (!m[0].endsWith("(")) { bad.push(`${rel}:${line} ${m[0]} (use Bun.spawn with windowsHide)`); continue; }
			const call = callText(src, m.index);
			if (/\bwindowsHide\s*:\s*true\b/.test(call) || HELPERS[rel]?.test(call)) continue;
			bad.push(`${rel}:${line} ${here.trim().slice(0, 100)}`);
		}
	}
	return bad;
}

describe("windows console windows", () => {
	test("the check flags a spawn without windowsHide", () => {
		const dir = join(import.meta.dir, "..", "..", "tmp", `windows-hide-${process.pid}`);
		mkdirSync(dir, { recursive: true });
		try {
			writeFileSync(join(dir, "a.ts"), [
				'Bun.spawn(["git"], { windowsHide: true, stdout: "pipe" });',
				'Bun.spawn(["git"], {\n\tstdout: "pipe",\n\twindowsHide: true,\n});',
				'Bun.spawnSync(["git"], { stdout: "pipe" });',
				'// Bun.spawn(["git"]) in a comment',
				'import { spawn } from "node:child_process";',
				"await Bun.$`git status`;",
			].join("\n"));
			const bad = unhiddenSpawns(dir).map((b) => b.split(" ")[0]);
			expect(bad).toEqual(["a.ts:6", "a.ts:8", "a.ts:9"]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("every spawn under server/src passes windowsHide: true", () => {
		expect(unhiddenSpawns()).toEqual([]);
	});
});
