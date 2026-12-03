// Run in each fresh Actions checkout. Nothing generated here is committed.
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const dir = resolve(import.meta.dir, "../src-tauri");
const base = JSON.parse(readFileSync(resolve(dir, "tauri.conf.json"), "utf8"));
const platform = process.argv[2];
const canary = process.env.VITE_PIPAYA_CHANNEL === "canary";
const run = Number(process.env.GITHUB_RUN_NUMBER);
if (!Number.isSafeInteger(run) || run < 1) throw new Error("Invalid run number");
if (canary) {
	const bump = resolve(dir, "../../scripts/bump-version.ts");
	const result = Bun.spawnSync(["bun", bump, `${base.version}-canary.${run}`], { stdout: "inherit", stderr: "inherit" });
	if (result.exitCode !== 0) process.exit(result.exitCode || 1);
}
if (platform === "validate") process.exit(0);
if (!["windows", "macos", "android"].includes(platform)) throw new Error("Unknown platform");
const product = "pipaya-canary";
const config = {
	...(canary && {
		productName: product, mainBinaryName: product, identifier: "work.pipaya.app.canary",
		app: { windows: base.app.windows.map((w: object) => ({ ...w, title: "pipaya canary" })) },
		plugins: {
			updater: { endpoints: ["https://github.com/dohwi/pipaya/releases/download/canary/latest.json"] },
			"deep-link": { desktop: { schemes: [product] }, mobile: [{ scheme: [product], host: "connect", appLink: false }] },
		},
	}),
	bundle: platform === "android" ? { android: { versionCode: 100000 + run } } : {
		createUpdaterArtifacts: true,
		...(canary && { icon: base.bundle.icon.map((i: string) => i.replace(/^icons\//, "icons-canary/")) }),
		...(platform === "macos" && { macOS: { signingIdentity: "-", ...(canary && { bundleVersion: String(run) }) } }),
		...(canary && platform === "windows" && { externalBin: ["binaries/pipaya-canary-server"], windows: { nsis: {
			installerHooks: "./installer-hooks.canary.nsh",
			installerIcon: "./icons-canary/installer.ico",
			uninstallerIcon: "./icons-canary/installer.ico",
		} } }),
	},
};
if (canary && platform === "windows") {
	const hooks = readFileSync(resolve(dir, "installer-hooks.nsh"), "utf8");
	writeFileSync(resolve(dir, "installer-hooks.canary.nsh"), hooks.replaceAll("pipaya-server.exe", "pipaya-canary-server.exe"));
}
writeFileSync(resolve(dir, `tauri.${canary ? "canary" : "release"}.conf.json`), JSON.stringify(config));
