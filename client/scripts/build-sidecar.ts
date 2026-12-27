// Compiles the server into a single binary and places it where Tauri's `externalBin` expects it:
//   src-tauri/binaries/pipaya-server-<target triple>[.exe]
// The desktop app starts it on 127.0.0.1 so a PC client works without a separate server install.
import { mkdirSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { windowlessSidecar } from "./windowless-sidecar";

const triple = (Bun.env.TAURI_ENV_TARGET_TRIPLE || Bun.env.TARGET_TRIPLE || (() => {
	const out = Bun.spawnSync(["rustc", "-vV"]).stdout.toString();
	return /^host:\s*(\S+)/m.exec(out)?.[1];
})());
if (!triple) throw new Error("cannot determine the target triple (set TARGET_TRIPLE)");

const bunTarget = (): string | undefined => {
	if (triple.includes("windows")) return "bun-windows-x64";
	if (triple.includes("apple")) return triple.startsWith("aarch64") ? "bun-darwin-arm64" : "bun-darwin-x64";
	if (triple.includes("linux")) return triple.startsWith("aarch64") ? "bun-linux-arm64" : "bun-linux-x64";
};

const root = resolve(import.meta.dir, "..");
const server = resolve(root, "..", "server");
const dir = resolve(root, "src-tauri", "binaries");
const windows = triple.includes("windows");
const canary = Bun.env.VITE_PIPAYA_CHANNEL === "canary";
const out = resolve(dir, `${windows && canary ? "pipaya-canary-server" : "pipaya-server"}-${triple}${windows ? ".exe" : ""}`);
mkdirSync(dir, { recursive: true });

if (Bun.env.SKIP_EXISTING_SIDECAR && existsSync(out)) process.exit(0);

const args = ["bun", "build", "--compile", "src/index.ts", "--outfile", out];
// Bun edits PE resources only on Windows. Release builds run natively; keep cross-builds usable.
if (windows && process.platform === "win32") {
	const name = canary ? "Pipaya Canary Server" : "Pipaya Server";
	const icon = resolve(root, "src-tauri", canary ? "icons-canary" : "icons", "icon.ico");
	args.push("--windows-title", name, "--windows-description", name, "--windows-icon", icon);
}
const target = bunTarget();
if (target && Bun.env.CROSS_SIDECAR) args.push("--target", target);
const r = Bun.spawnSync(args, { cwd: server, stdout: "inherit", stderr: "inherit" });
if (r.exitCode !== 0) process.exit(r.exitCode ?? 1);
if (windows) windowlessSidecar(out);
console.log(`sidecar: ${out}`);
