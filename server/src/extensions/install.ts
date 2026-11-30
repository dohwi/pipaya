import { randomBytes } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CATALOG_ID_PATTERN as ID, MAX_SETTINGS_CHARS, parseServerSettingsMetaJson, type ServerSettingFieldMeta } from "../extension-settings.ts";

export interface GitSource {
	/** `owner/name` on the git host. */
	repo: string;
	/** Which host serves it; omitted = `github.com`. Only hosts the operator listed (`PIPAYA_EXTENSION_HOSTS`) are accepted. */
	host?: string;
	dir?: string;
	ref: string;
	commit: string;
}

const REPO = /^(?!\.\.?(?:\/|$))[\w.-]+\/(?!\.\.?(?:\/|$))[\w.-]+$/;
const HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
export const DEFAULT_GIT_HOST = "github.com";
const GIT_TIMEOUT_MS = 90_000;
const installLocks = new Map<string, Promise<unknown>>();

function validRepo(repo: string): boolean {
	if (!REPO.test(repo)) return false;
	const [owner, name] = repo.split("/");
	return Boolean(owner && name && owner !== "." && owner !== ".." && name !== "." && name !== "..");
}

/** Hosts extensions may be fetched from: GitHub always, plus the comma-separated `PIPAYA_EXTENSION_HOSTS` of the operator (a self-hosted GitLab, Gitea...). */
export function allowedGitHosts(env: Record<string, string | undefined> = process.env): string[] {
	const extra = (env.PIPAYA_EXTENSION_HOSTS ?? "").split(",").map((h) => h.trim().toLowerCase()).filter((h) => HOST.test(h));
	return [...new Set([DEFAULT_GIT_HOST, ...extra])];
}
const REF = /^\w[\w./-]*$/;
const COMMIT = /^[0-9a-f]{40}$/;
const DIR = /^(?!.*(^|\/)\.\.?(\/|$))[\w.-]+(\/[\w.-]+)*$/;

function readPlainIfSafe(file: string, maxBytes: number): Buffer | undefined {
	try {
		const st = lstatSync(file);
		if (st.isSymbolicLink() || !st.isFile() || st.size > maxBytes) return undefined;
		return readFileSync(file);
	} catch {
		return undefined;
	}
}

function deriveMetaFromPackageJson(raw: string): Buffer | "corrupt" | undefined {
	try {
		const json = JSON.parse(raw) as Record<string, unknown> | null;
		const pipaya = json && typeof json === "object" && !Array.isArray(json) ? (json.pipaya as Record<string, unknown> | undefined) : undefined;
		if (!pipaya || typeof pipaya !== "object" || Array.isArray(pipaya) || pipaya.settings === undefined) return undefined;
		if (!Array.isArray(pipaya.settings) || pipaya.settings.length > 50) return "corrupt";
		const fields: ServerSettingFieldMeta[] = [];
		for (const item of pipaya.settings) {
			if (!item || typeof item !== "object" || Array.isArray(item)) return "corrupt";
			const f = item as Record<string, unknown>;
			if (typeof f.key !== "string" || !f.key || f.key.length > 80) return "corrupt";
			if (f.secret !== undefined && typeof f.secret !== "boolean") return "corrupt";
			if (f.readonly !== undefined && typeof f.readonly !== "boolean") return "corrupt";
			fields.push({ key: f.key, ...(f.secret === true ? { secret: true } : {}), ...(f.readonly === true ? { readonly: true } : {}) });
		}
		const serialized = JSON.stringify({ serverOwned: true, fields });
		return serialized.length <= MAX_SETTINGS_CHARS ? Buffer.from(serialized, "utf8") : "corrupt";
	} catch {
		return "corrupt";
	}
}

/**
 * Deletes what `installFromGit` (or a hand-copied file) put under `extensionsDir` for `id`. With `keepSettings` the
 * shared settings of the id stay behind (`settings.json` and `settings.at`, see extension-settings.ts). Returns false when nothing was there.
 */
export function removeInstalled(id: string, extensionsDir: string, keepSettings: boolean): boolean {
	if (!/^[\w.-]+$/.test(id) || id.startsWith(".")) throw new Error("invalid extension name");
	if (existsSync(extensionsDir) && lstatSync(extensionsDir).isSymbolicLink()) throw new Error("extensions directory must not be a symlink");
	const dir = join(extensionsDir, id);
	const hadSiblingCode = [".ts", ".js", ".mjs"].some((ext) => existsSync(join(extensionsDir, id + ext)));
	let found = false;
	if (existsSync(dir)) {
		found = true;
		const dirStat = lstatSync(dir);
		const settings = join(dir, "settings.json");
		const stamp = join(dir, "settings.at");
		const serverMeta = join(dir, "settings.server.json");
		const pkgPath = join(dir, "package.json");
		const kept = keepSettings && !dirStat.isSymbolicLink() ? readPlainIfSafe(settings, MAX_SETTINGS_CHARS * 4) : undefined;
		const keptStamp = keepSettings && !dirStat.isSymbolicLink() ? readPlainIfSafe(stamp, 1024) : undefined;
		let keptMeta: Buffer | undefined;
		if (keepSettings && kept && !dirStat.isSymbolicLink()) {
			let hadMetaOnDisk = false;
			try { lstatSync(serverMeta); hadMetaOnDisk = true; } catch { /* ENOENT */ }
			const rawMetaBuf = readPlainIfSafe(serverMeta, MAX_SETTINGS_CHARS);
			const parsedMeta = rawMetaBuf ? parseServerSettingsMetaJson(rawMetaBuf.toString("utf8")) : hadMetaOnDisk ? { serverOwned: true as const, fields: [], corrupt: true } : undefined;
			if (parsedMeta && !parsedMeta.corrupt && rawMetaBuf) {
				keptMeta = rawMetaBuf;
			} else {
				let hadPkgOnDisk = false;
				try { lstatSync(pkgPath); hadPkgOnDisk = true; } catch { /* ENOENT */ }
				const pkgBuf = readPlainIfSafe(pkgPath, 256_000);
				const hadDirCode = hadPkgOnDisk || ["index.ts", "index.js", "index.mjs"].some((f) => existsSync(join(dir, f)));
				const derived = pkgBuf ? deriveMetaFromPackageJson(pkgBuf.toString("utf8")) : hadPkgOnDisk ? "corrupt" : undefined;
				if (derived === "corrupt" || parsedMeta?.corrupt) {
					keptMeta = Buffer.from(JSON.stringify({ serverOwned: true, corrupt: true }), "utf8");
				} else if (derived) {
					keptMeta = derived;
				} else if (hadDirCode || hadSiblingCode) {
					keptMeta = Buffer.from(JSON.stringify({ serverOwned: true }), "utf8");
				}
			}
		}
		rmSync(dir, { recursive: true, force: true });
		if (kept) {
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			writeFileSync(settings, kept, { mode: 0o600 });
			if (keptStamp) writeFileSync(stamp, keptStamp, { mode: 0o600 });
			if (keptMeta) writeFileSync(serverMeta, keptMeta, { mode: 0o600 });
		}
	}
	for (const ext of [".ts", ".js", ".mjs"]) {
		const file = join(extensionsDir, id + ext);
		if (existsSync(file)) { found = true; rmSync(file, { force: true }); }
	}
	return found;
}

const SKIPPED_INSTALL_ENTRIES = new Set([".git", "node_modules", "tests", "settings.json", "settings.at", "settings.server.json"]);

/** Refuse symlinks anywhere in the copied tree so an archive cannot point files outside the extension folder. */
export function assertNoSymlinks(root: string): void {
	if (lstatSync(root).isSymbolicLink()) throw new Error("extension package must not contain symlinks");
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		if (SKIPPED_INSTALL_ENTRIES.has(entry.name)) continue;
		const full = join(root, entry.name);
		if (lstatSync(full).isSymbolicLink()) throw new Error(`extension package must not contain symlinks: ${entry.name}`);
		if (entry.isDirectory()) assertNoSymlinks(full);
	}
}

/** Fetch the tag and refuse it when it no longer points at the pinned commit. Serialized per extension id. */
export async function installFromGit(id: string, src: GitSource, extensionsDir: string, hosts: readonly string[] = allowedGitHosts()): Promise<string> {
	const host = (src.host ?? DEFAULT_GIT_HOST).toLowerCase();
	if (!HOST.test(host) || !hosts.includes(host)) throw new Error(`invalid source: host ${host} is not allowed (PIPAYA_EXTENSION_HOSTS)`);
	if (!ID.test(id) || !validRepo(src.repo) || !REF.test(src.ref) || src.ref.includes("..") || !COMMIT.test(src.commit) || (src.dir !== undefined && !DIR.test(src.dir))) {
		throw new Error("invalid source");
	}
	const prev = installLocks.get(id) ?? Promise.resolve();
	const run = prev.catch(() => {}).then(async () => {
		const tmp = mkdtempSync(join(tmpdir(), "pipaya-ext-"));
		const nonce = randomBytes(6).toString("hex");
		const to = join(extensionsDir, id);
		const staging = join(extensionsDir, `.${id}.installing-${nonce}`);
		const backup = join(extensionsDir, `.${id}.backup-${nonce}`);
		try {
			const git = async (...args: string[]) => {
				const p = Bun.spawn(["git", ...args], { stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
				let timedOut = false;
				const timer = setTimeout(() => { timedOut = true; p.kill(); }, GIT_TIMEOUT_MS);
				try {
					const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
					const code = await p.exited;
					if (timedOut) throw new Error(`git timed out after ${GIT_TIMEOUT_MS} ms`);
					return { code, out: out.trim(), err: err.trim() };
				} finally {
					clearTimeout(timer);
				}
			};
			const cloned = await git(
				"clone",
				"-c", "core.symlinks=false",
				"-c", "protocol.file.allow=never",
				"--quiet",
				"--depth", "1",
				"--branch", src.ref,
				"--",
				`https://${host}/${src.repo}.git`,
				tmp,
			);
			if (cloned.code !== 0) throw new Error(`clone failed: ${cloned.err}`);
			const head = (await git("-C", tmp, "rev-parse", "HEAD")).out;
			if (head !== src.commit) throw new Error(`${src.repo}@${src.ref} is at ${head}, the catalog lists ${src.commit}; refusing to install`);
			const from = src.dir ? join(tmp, src.dir) : tmp;
			if (!existsSync(join(from, "package.json"))) throw new Error(`${src.repo}@${src.ref} has no ${src.dir ?? "."}/package.json`);
			assertNoSymlinks(from);
			if (existsSync(extensionsDir) && lstatSync(extensionsDir).isSymbolicLink()) {
				throw new Error("extensions directory must not be a symlink");
			}
			mkdirSync(extensionsDir, { recursive: true });
			cpSync(from, staging, { recursive: true, filter: (f) => !/(^|[/\\])(\.git|node_modules|tests|settings\.json|settings\.at|settings\.server\.json)([/\\]|$)/.test(f.slice(from.length)) });
			// The shared settings of this id live in the same folder (extension-settings.ts): an update keeps them and their timestamp.
			if (existsSync(to) && !lstatSync(to).isSymbolicLink()) {
				for (const name of ["settings.json", "settings.at", "settings.server.json"]) {
					const existing = join(to, name);
					if (existsSync(existing) && !lstatSync(existing).isSymbolicLink() && lstatSync(existing).isFile()) {
						cpSync(existing, join(staging, name));
					}
				}
			}
			const hadPrevious = existsSync(to);
			if (hadPrevious) renameSync(to, backup);
			try {
				renameSync(staging, to);
			} catch (swapErr) {
				if (hadPrevious && existsSync(backup) && !existsSync(to)) {
					try { renameSync(backup, to); } catch { /* best-effort rollback */ }
				}
				throw swapErr;
			}
			if (hadPrevious) rmSync(backup, { recursive: true, force: true });
			return to;
		} finally {
			rmSync(staging, { recursive: true, force: true });
			rmSync(tmp, { recursive: true, force: true });
		}
	});
	installLocks.set(id, run);
	void run.then(() => {}, () => {}).then(() => {
		if (installLocks.get(id) === run) installLocks.delete(id);
	});
	return run;
}
