import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AcpAgentKind } from "./profiles.ts";
import { ATTACH_PARENT_CONSOLE } from "../windows-console.ts";
import { redactSecrets } from "./rpc.ts";

/**
 * The official agent CLIs, installed by the server itself into `<data>/acp-tools` so a profile works without anything
 * set up by hand. Nothing is modified: the npm adapters (`@agentclientprotocol/claude-agent-acp`, `…/codex-acp`) come
 * from the npm registry with their own CLI binaries, and Antigravity's single binary from Google's release manifest
 * (checked against its SHA-512, as the official install script does).
 *
 * The adapters are JavaScript. They run on the server's own Bun runtime: a plain `bun` when the server runs from source,
 * the compiled server binary itself (`BUN_BE_BUN=1` makes it act as `bun`) in the desktop app. Pi instead uses Node for both the adapter and its RPC child.
 */

export const NPM_PACKAGES: Partial<Record<AcpAgentKind, string>> = {
	claude: "@agentclientprotocol/claude-agent-acp",
	codex: "@agentclientprotocol/codex-acp",
	copilot: "@github/copilot",
	opencode: "opencode-ai",
	pi: "pi-acp",
};

/** Where Google's own install script (antigravity.google/cli/install.sh) reads the release manifest. */
const AGY_MANIFEST = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";

const exe = (name: string) => (process.platform === "win32" ? `${name}.exe` : name);

/**
 * Turns Antigravity's own background updater off (only the exact value `true` does). Unless it is off, every agy command
 * (a limit read, a chat) starts `agy --bg-updater` at most every 15 minutes per HOME, and on Windows that one runs as a
 * DETACHED_PROCESS: without a console, the `agy --version` it starts next gets a brand-new visible console, a flashing
 * window the server's hidden console (windows-console.ts) cannot prevent. The server updates its own copy instead
 * (`AcpTools.updateAgy`).
 */
export const AGY_NO_SELF_UPDATE = { AGY_CLI_DISABLE_AUTO_UPDATE: "true" } as const;
/** How often the server runs `agy update` on the copy it installed. */
export const AGY_UPDATE_MS = 24 * 3600_000;
const AGY_UPDATE_TIMEOUT_MS = 10 * 60_000;

/**
 * Preloaded into every JS adapter. `BUN_BE_BUN` makes the compiled server act as `bun` for the adapter, but Bun hands its
 * own start-up environment to a child that is spawned without an explicit `env`, so deleting the variable alone is not
 * enough: the spawn functions are wrapped to pass the current environment. Without this, a compiled program the agent
 * runs (a Bun-built CLI) would turn into `bun` too. On Windows it also joins the server's hidden console (see
 * windows-console.ts), which the GUI-subsystem binary does not get on its own.
 */
const PRELOAD = `${ATTACH_PARENT_CONSOLE}delete process.env.BUN_BE_BUN;
const cp = require("node:child_process");
const opts = (o) => ({ windowsHide: true, ...o, env: o?.env ?? process.env });
for (const name of ["spawn", "spawnSync", "execFile", "execFileSync"]) {
	const orig = cp[name];
	cp[name] = function (file, args, options, ...rest) {
		if (!Array.isArray(args)) return orig.call(this, file, [], opts(args), ...[options, ...rest].filter((x) => x !== undefined));
		return orig.call(this, file, args, opts(options), ...rest);
	};
}
for (const name of ["exec", "execSync"]) {
	const orig = cp[name];
	cp[name] = function (cmd, options, ...rest) {
		if (typeof options === "function") return orig.call(this, cmd, opts(), options, ...rest);
		return orig.call(this, cmd, opts(options), ...rest);
	};
}
const bunSpawn = Bun.spawn, bunSpawnSync = Bun.spawnSync;
const fix = (a, o) => (Array.isArray(a) || typeof a === "string" ? [a, opts(o)] : [opts(a)]);
Bun.spawn = (a, o) => bunSpawn(...fix(a, o));
Bun.spawnSync = (a, o) => bunSpawnSync(...fix(a, o));
`;

/** How to run a JavaScript adapter on this server's Bun. */
export interface JsRunner { command: string; prefix: string[]; env: Record<string, string> }

export class AcpTools {
	private installs = new Map<AcpAgentKind, Promise<void>>();
	private updating: Promise<boolean> | null = null;
	private errors = new Map<AcpAgentKind, string>();
	private chain: Promise<unknown> = Promise.resolve();

	constructor(readonly dir: string, private opts: { fetch?: typeof fetch; bunPath?: string } = {}) {}

	private get modules() { return join(this.dir, "node_modules"); }

	/** The adapter script of an npm-installed agent, when it is installed. */
	script(agent: AcpAgentKind): string | undefined {
		const pkg = NPM_PACKAGES[agent];
		if (!pkg) return undefined;
		const p = join(this.modules, ...pkg.split("/"), "dist", "index.js");
		return existsSync(p) ? p : undefined;
	}

	/** The native Codex binary that `@openai/codex` (a dependency of codex-acp) ships for this platform. */
	codexBinary(): string | undefined {
		const root = join(this.modules, "@openai");
		let names: string[];
		try { names = readdirSync(root).filter((n) => n.startsWith("codex-")); } catch { return undefined; }
		for (const n of names) {
			const vendor = join(root, n, "vendor");
			let triples: string[];
			try { triples = readdirSync(vendor); } catch { continue; }
			for (const t of triples) {
				const p = join(vendor, t, "bin", exe("codex"));
				if (existsSync(p)) return p;
			}
		}
		return undefined;
	}

	/** Run the platform package directly, without npm-loader spawning a second console on Windows. */
	copilotBinary(): string | undefined {
		const platforms = process.platform === "linux" && isMusl() ? ["linuxmusl", "linux"] : [process.platform];
		for (const platform of platforms) {
			const path = join(this.modules, "@github", `copilot-${platform}-${process.arch}`, exe("copilot"));
			if (existsSync(path)) return path;
		}
		return undefined;
	}

	/** Bun blocks the launcher postinstall, leaving a placeholder. Use the native package directly. */
	opencodeBinary(): string | undefined {
		const platform = process.platform === "win32" ? "windows" : process.platform;
		const base = `opencode-${platform}-${process.arch}`;
		const suffix = platform === "linux" && isMusl() ? "-musl" : "";
		for (const variant of process.arch === "x64" ? ["-baseline", ""] : [""]) {
			const path = join(this.modules, `${base}${variant}${suffix}`, "bin", exe("opencode"));
			if (existsSync(path)) return path;
		}
		return undefined;
	}

	piPair() {
		const adapter = this.script("pi");
		const cli = join(this.modules, ".bin", exe("pi"));
		const node = Bun.which("node");
		return adapter && node && existsSync(cli) ? { adapter, cli, node } : undefined;
	}

	agyBinary(): string | undefined {
		const p = join(this.dir, "bin", exe("agy"));
		return existsSync(p) ? p : undefined;
	}

	installed(agent: AcpAgentKind): boolean {
		if (agent === "opencode") return !!this.opencodeBinary();
		if (agent === "pi") return !!this.piPair();
		if (agent === "copilot") return !!this.copilotBinary();
		if (agent === "agy") return !!this.agyBinary();
		if (agent === "codex") return !!this.script(agent) && !!this.codexBinary();
		return !!this.script(agent);
	}

	installing(agent: AcpAgentKind): boolean { return this.installs.has(agent); }
	error(agent: AcpAgentKind): string | undefined { return this.errors.get(agent); }

	/**
	 * Runs a JS adapter on this server's Bun. `--no-env-file` keeps a project's `.env` out of the agent (Node would not read
	 * it either), and the preload drops `BUN_BE_BUN` again inside the adapter (see PRELOAD).
	 */
	runner(): JsRunner {
		const preload = join(this.dir, "pipaya-env.cjs");
		let current = "";
		try { current = readFileSync(preload, "utf8"); } catch { /* first run */ }
		if (current !== PRELOAD) {
			mkdirSync(this.dir, { recursive: true });
			writeFileSync(preload, PRELOAD);
		}
		return { command: this.opts.bunPath ?? process.execPath, prefix: ["--no-env-file", "--preload", preload], env: { BUN_BE_BUN: "1" } };
	}

	/** Installs an agent once; concurrent calls share the run, and installs run one at a time (one package.json). */
	install(agent: AcpAgentKind): Promise<void> {
		const running = this.installs.get(agent);
		if (running) return running;
		this.errors.delete(agent);
		const run = this.chain.then(() => (agent === "agy" ? this.installAgy() : this.installNpm(agent)));
		this.chain = run.catch(() => {});
		const tracked = run.catch((e: unknown) => {
			this.errors.set(agent, e instanceof Error ? e.message : String(e));
			throw e;
		}).finally(() => this.installs.delete(agent));
		this.installs.set(agent, tracked);
		tracked.catch(() => {});
		return tracked;
	}

	private async installNpm(agent: AcpAgentKind): Promise<void> {
		const pkg = NPM_PACKAGES[agent];
		if (!pkg) throw new Error(`no package for ${agent}`);
		mkdirSync(this.dir, { recursive: true });
		const manifest = join(this.dir, "package.json");
		if (!existsSync(manifest)) writeFileSync(manifest, `${JSON.stringify({ name: "pipaya-acp-tools", private: true }, null, 2)}\n`);
		const r = this.runner();
		const env = { ...cleanEnv(), ...r.env };
		const packages = [`${pkg}@latest`];
		if (agent === "pi") {
			if (!Bun.which("node")) throw new Error("Pi requires Node.js 22.19+ on the server PATH");
			packages.push("@earendil-works/pi-coding-agent@latest");
		}
		const proc = Bun.spawn([r.command, "add", "--no-progress", ...packages], { windowsHide: true, cwd: this.dir, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
		const timer = setTimeout(() => proc.kill(), 10 * 60_000);
		const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
		clearTimeout(timer);
		if (code !== 0 || !this.installed(agent)) {
			const tail = `${err}\n${out}`.trim().split("\n").filter(Boolean).slice(-3).join(" · ").slice(-400);
			throw new Error(`installing ${pkg} failed${tail ? `: ${redactSecrets(tail)}` : ""}`);
		}
	}

	/**
	 * Runs `agy update` on the copy this server installed, at most once per `AGY_UPDATE_MS` (kept across restarts in a
	 * stamp file), since its own updater is off (AGY_NO_SELF_UPDATE). A CLI found on PATH is left to whoever installed it.
	 * The run gets no window of its own and shares the server's hidden console, like every other child. True when it ran.
	 */
	updateAgy(now = Date.now()): Promise<boolean> {
		if (this.updating) return this.updating;
		const bin = this.agyBinary();
		if (!bin || this.installs.has("agy")) return Promise.resolve(false);
		const stamp = join(this.dir, "agy-update-checked");
		try { if (now - statSync(stamp).mtimeMs < AGY_UPDATE_MS) return Promise.resolve(false); } catch { /* never checked */ }
		const run = (async () => {
			// stamped first: a run that fails or hangs is not retried every minute
			writeFileSync(stamp, "");
			const home = join(this.dir, "agy-update");
			mkdirSync(home, { recursive: true });
			const env = { ...cleanEnv(), HOME: home, USERPROFILE: home, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1", ...AGY_NO_SELF_UPDATE };
			const proc = Bun.spawn([bin, "update"], { windowsHide: true, cwd: home, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
			const timer = setTimeout(() => proc.kill(), AGY_UPDATE_TIMEOUT_MS);
			try { await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]); }
			finally { clearTimeout(timer); }
			return true;
		})().catch(() => false).finally(() => { this.updating = null; });
		this.updating = run;
		return run;
	}

	private async installAgy(): Promise<void> {
		const platform = agyPlatform();
		if (!platform) throw new Error(`Antigravity CLI has no build for ${process.platform}/${process.arch}`);
		const get = this.opts.fetch ?? fetch;
		const res = await get(`${AGY_MANIFEST}/${platform}.json`);
		if (!res.ok) throw new Error(`could not read the Antigravity release manifest (HTTP ${res.status})`);
		const m = (await res.json()) as { url?: unknown; sha512?: unknown };
		if (typeof m.url !== "string" || !/^https:\/\//.test(m.url) || typeof m.sha512 !== "string") throw new Error("the Antigravity release manifest is malformed");
		const body = await get(m.url);
		if (!body.ok) throw new Error(`downloading the Antigravity CLI failed (HTTP ${body.status})`);
		const bytes = new Uint8Array(await body.arrayBuffer());
		if (createHash("sha512").update(bytes).digest("hex") !== m.sha512.toLowerCase()) throw new Error("the downloaded Antigravity CLI does not match its checksum");
		const bin = join(this.dir, "bin");
		const staging = join(this.dir, "staging");
		rmSync(staging, { recursive: true, force: true });
		mkdirSync(staging, { recursive: true });
		mkdirSync(bin, { recursive: true });
		try {
			let file: string;
			if (/\.tar\.gz(\?|$)/.test(m.url)) {
				const archive = join(staging, "agy.tar.gz");
				writeFileSync(archive, bytes);
				const tar = Bun.spawnSync(["tar", "-xzf", archive, "-C", staging, "antigravity"], { windowsHide: true, env: cleanEnv(), stdout: "ignore", stderr: "pipe" });
				if (tar.exitCode !== 0) throw new Error(`extracting the Antigravity CLI failed: ${tar.stderr.toString().trim().slice(-200)}`);
				file = join(staging, "antigravity");
			} else {
				file = join(staging, exe("agy"));
				writeFileSync(file, bytes);
			}
			chmodSync(file, 0o755);
			renameSync(file, join(bin, exe("agy")));
		} finally {
			rmSync(staging, { recursive: true, force: true });
		}
	}
}

/** The host's environment minus pipaya's own variables (its token, its data folder). */
export function cleanEnv(source: Record<string, string | undefined> = process.env): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [k, v] of Object.entries(source)) if (v !== undefined && !/^PIPAYA_/i.test(k) && k !== "BUN_BE_BUN") env[k] = v;
	return env;
}

const isMusl = () => existsSync("/lib/libc.musl-x86_64.so.1") || existsSync("/lib/libc.musl-aarch64.so.1");

/** The release name Google's install script picks for this machine. */
function agyPlatform(): string | undefined {
	const arch = process.arch === "x64" ? "amd64" : process.arch === "arm64" ? "arm64" : undefined;
	if (!arch) return undefined;
	if (process.platform === "win32") return `windows_${arch}`;
	if (process.platform === "darwin") return `darwin_${arch}`;
	if (process.platform !== "linux") return undefined;
	return `linux_${arch}${isMusl() ? "_musl" : ""}`;
}
