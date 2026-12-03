import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

/**
 * `tauri build` refuses to run when an `@tauri-apps/*` package and its Rust crate are on different minor releases, and it
 * only says so in the release workflow, after the CI checks passed (a dependency bump of one side, e.g. dependabot's
 * npm group, broke a release this way). This reads both lockfiles and fails here instead.
 */
test("each @tauri-apps package and its Rust crate are on the same major.minor", () => {
	const lock = readFileSync(new URL("../bun.lock", import.meta.url), "utf8");
	const cargo = readFileSync(new URL("../src-tauri/Cargo.lock", import.meta.url), "utf8");
	const crates = new Map([...cargo.matchAll(/name = "(tauri[a-z0-9-]*)"\r?\nversion = "([^"]+)"/g)].map((m) => [m[1]!, m[2]!]));
	const pkgs = [...lock.matchAll(/^\s{4}"(@tauri-apps\/[a-z0-9-]+)": \["@tauri-apps\/[a-z0-9-]+@([^"]+)"/gm)].map((m) => [m[1]!, m[2]!] as const);
	expect(pkgs.length).toBeGreaterThan(3);
	const minor = (v: string) => v.split(".").slice(0, 2).join(".");
	const mismatched: string[] = [];
	for (const [pkg, version] of pkgs) {
		const name = pkg.slice("@tauri-apps/".length);
		const crate = name === "api" ? "tauri" : name === "cli" ? null : `tauri-${name}`;
		const rust = crate && crates.get(crate);
		if (rust && minor(rust) !== minor(version)) mismatched.push(`${pkg} ${version} vs ${crate} ${rust}`);
	}
	expect(mismatched).toEqual([]);
});
