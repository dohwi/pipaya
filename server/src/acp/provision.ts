import { randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, readlinkSync, realpathSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ACP_BRIDGE_PROXY_FLAG, selfCommand } from "./bridge.ts";
import type { SkillRef } from "../skills.ts";
import type { AcpAgentKind } from "./profiles.ts";

/**
 * Puts what pipaya already has into an agent CLI's own folders, so a CLI session (and every account of it) works with
 * the person's skills and global instructions without setting anything up twice:
 *
 * - skills: `<skills dir>/<name>` → the skill's own folder (a symlink, so edits reach every account at once)
 * - global instructions: the CLI's user-level instructions file → `~/.agents/AGENTS.md`
 * - Antigravity: retire only the unchanged profile-level proxy; new leases are sent via ACP
 *
 * Only global and built-in skills are linked: a project's skills belong to that project, and each CLI finds the ones in
 * its working folder itself. pipaya never overwrites anything it did not create: a path that already exists and is not
 * in the profile's manifest (`.pipaya-managed.json`) is the person's own and is left alone. What pipaya created and no
 * longer needs (a skill switched off) is removed again, and only while it is still the link pipaya made.
 */

export const MANIFEST = ".pipaya-managed.json";

interface Manifest { version: 1; links: string[]; mcpServers: string[]; agyHook?: string }

export interface AgentLayout {
	/** Where the CLI reads user-level skills (`<dir>/<name>/SKILL.md`). */
	skillsDir: string;
	/** The CLI's user-level instructions file. */
	instructions: string;
	/** Antigravity's MCP config (JSON `{ mcpServers }`), when the CLI reads MCP servers only from a file. */
	mcpConfig?: string;
}

/** Where each CLI reads its user-level skills and instructions inside a profile's folder (checked against the CLIs' docs and binaries). */
export function agentLayout(agent: AcpAgentKind, configDir: string): AgentLayout {
	switch (agent) {
		// CLAUDE_CONFIG_DIR replaces ~/.claude: user memory is <dir>/CLAUDE.md, user skills <dir>/skills
		case "claude": return { skillsDir: join(configDir, "skills"), instructions: join(configDir, "CLAUDE.md") };
		// CODEX_HOME replaces ~/.codex: global AGENTS.md and skills live there
		case "codex": return { skillsDir: join(configDir, "skills"), instructions: join(configDir, "AGENTS.md") };
		// the profile's folder is Antigravity's HOME: ~/.gemini/GEMINI.md, ~/.gemini/config/skills, ~/.gemini/config/mcp_config.json
		case "agy": return {
			skillsDir: join(configDir, ".gemini", "config", "skills"),
			instructions: join(configDir, ".gemini", "GEMINI.md"),
			mcpConfig: join(configDir, ".gemini", "config", "mcp_config.json"),
		};
	}
}

export interface ProvisionInput {
	agent: AcpAgentKind;
	configDir: string;
	/** The person's home (for `~/.agents/AGENTS.md`, and the skills Codex already reads from `~/.agents/skills`). */
	home: string;
	skills: Pick<SkillRef, "name" | "baseDir" | "scope">[];
	/** Antigravity: the stdio command of the `pipaya` MCP server (it reads the session's lease from its environment). */
	mcp?: { command: string; args: string[] };
}

export interface ProvisionResult {
	linked: string[];
	/** Paths that exist and are not pipaya's: left as they are. */
	kept: string[];
	/** Real folders of the skills linked into the profile and pipaya's after this run (the CLI reads them through the links). */
	skillRoots?: string[];
	removed: string[];
}

const AGY_HOOK = "pipaya-conversation-resume";
const agyHooksPath = (home: string) => join(home, ".gemini", "config", "hooks.json");
function agyHookBundle(command: string) {
	const handler = (event: string) => [{ type: "command", command: `${command} ${event}`, timeout: 4 }];
	return { SessionStart: handler("SessionStart"), PreInvocation: handler("PreInvocation"), Stop: handler("Stop") };
}

/** Removes pipaya's own hook entry when it is still as written; true when nothing of it is left. */
function removeAgyHook(configDir: string, command: string): boolean {
	const managed = JSON.stringify(agyHookBundle(command));
	try {
		return updateJsonObject(agyHooksPath(configDir), false, (config) => {
			if (config[AGY_HOOK] === undefined) return true;
			if (JSON.stringify(config[AGY_HOOK]) !== managed) return false;
			delete config[AGY_HOOK];
			return true;
		}) || !entryExists(agyHooksPath(configDir));
	} catch { return false; }
}

const SKILL_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

/** Links the person's skills and instructions into the profile before its CLI starts. */
/** Returns the real folders of the skills linked in (none when the setup failed). */
export function provisionSessionProfile(input: Omit<ProvisionInput, "home" | "mcp"> & {
	profileId: string; home?: string; log?: (msg: string) => void;
}): string[] {
	try {
		return provisionProfile({ ...input, home: input.home ?? homedir() }).skillRoots ?? [];
	} catch (e) {
		input.log?.(`agent CLI setup of ${input.profileId} failed: ${e instanceof Error ? e.message : String(e)}`);
		return [];
	}
}

export function provisionProfile(input: ProvisionInput): ProvisionResult {
	if (!safeDirectory(input.configDir, true)) throw new Error("profile provisioning requires real directories");
	const layout = agentLayout(input.agent, input.configDir);
	const manifest = readManifest(input.configDir);
	const owned = new Set(manifest.links);
	const out: ProvisionResult = { linked: [], kept: [], removed: [], skillRoots: [] };
	const skillLinks = new Set<string>();
	const wanted = new Map<string, string>(); // link path (relative to configDir) → target

	const global = join(input.home, ".agents", "AGENTS.md");
	if (existsSync(global)) wanted.set(rel(input.configDir, layout.instructions), global);

	// Codex reads ~/.agents/skills on its own (the real HOME stays, only CODEX_HOME moves): linking them would list them twice.
	const nativeSkills = input.agent === "codex" ? safeReal(join(input.home, ".agents", "skills")) : undefined;
	const seen = new Set<string>();
	for (const s of input.skills) {
		if (s.scope === "project" || !SKILL_NAME.test(s.name) || seen.has(s.name)) continue;
		const real = safeReal(s.baseDir);
		if (!real) continue;
		if (nativeSkills && inside(nativeSkills, real)) continue;
		seen.add(s.name);
		const link = rel(input.configDir, join(layout.skillsDir, s.name));
		wanted.set(link, real);
		skillLinks.add(link);
	}

	for (const [link, target] of wanted) {
		const abs = join(input.configDir, link);
		if (!safeDirectory(dirname(abs), true)) { out.kept.push(abs); continue; }
		let current: string | null = null;
		let exists = false;
		try {
			const st = lstatSync(abs);
			exists = true;
			if (st.isSymbolicLink()) current = readlinkSync(abs);
		} catch { /* missing */ }
		if (exists && !owned.has(link)) { out.kept.push(abs); continue; }
		if (exists && current === null) { out.kept.push(abs); owned.delete(link); continue; } // replaced by a real file or folder since
		if (current !== target) {
			if (exists) unlinkSync(abs);
			symlinkSync(target, abs, isDir(target) ? "dir" : "file");
			owned.add(link);
			out.linked.push(abs);
		}
		if (skillLinks.has(link)) out.skillRoots!.push(target);
	}
	for (const link of [...owned]) {
		if (wanted.has(link)) continue;
		const abs = join(input.configDir, link);
		if (!safeDirectory(dirname(abs), false)) continue;
		try {
			if (lstatSync(abs).isSymbolicLink()) { unlinkSync(abs); out.removed.push(abs); }
		} catch { /* already gone */ }
		owned.delete(link);
	}

	const mcpServers = new Set(manifest.mcpServers);
	if (layout.mcpConfig && input.mcp) {
		if (setMcpServer(layout.mcpConfig, "pipaya", input.mcp, mcpServers.has("pipaya"))) mcpServers.add("pipaya");
		else out.kept.push(`${layout.mcpConfig}#pipaya`);
	}
	if (layout.mcpConfig && !input.mcp && mcpServers.has("pipaya") && retireLegacyProxy(layout.mcpConfig)) mcpServers.delete("pipaya");
	// The retired terminal mode installed an Antigravity hook: it goes when unchanged, a person's edit of it stays
	const agyHook = input.agent === "agy" && manifest.agyHook && !removeAgyHook(input.configDir, manifest.agyHook) ? manifest.agyHook : undefined;
	writeManifest(input.configDir, { version: 1, links: [...owned].sort(), mcpServers: [...mcpServers].sort(), ...(agyHook ? { agyHook } : {}) });
	return out;
}

/** Profile-level names that Antigravity can combine with ACP's per-session MCP servers. Unknown means do not infer trust. */
export function agyProfileMcpNames(configDir: string): string[] | undefined {
	const path = agentLayout("agy", configDir).mcpConfig!;
	try {
		if (!entryExists(path)) return [];
		if (!safeDirectory(dirname(path), false)) return undefined;
		const text = readRegular(path);
		if (!text.trim()) return [];
		const config = JSON.parse(text);
		if (!config || typeof config !== "object" || Array.isArray(config)) return undefined;
		const servers = config.mcpServers;
		if (servers === undefined) return [];
		return servers && typeof servers === "object" && !Array.isArray(servers) ? Object.keys(servers) : undefined;
	} catch { return undefined; }
}

/** Update one managed config entry; malformed files, symlinks, and unchanged configs are left alone. */
function updateJsonObject(file: string, create: boolean, update: (config: Record<string, unknown>) => boolean): boolean {
	if (!safeDirectory(dirname(file), create)) return false;
	let config: Record<string, unknown> = {};
	if (entryExists(file)) {
		try {
			const text = readRegular(file);
			// Antigravity creates an empty mcp_config.json at login: treat a blank file as an empty config
			const parsed: unknown = text.trim() === "" ? {} : JSON.parse(text);
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
			config = parsed as Record<string, unknown>;
		} catch { return false; }
	}
	const before = JSON.stringify(config);
	if (!update(config)) return false;
	if (JSON.stringify(config) !== before) atomicWrite(file, `${JSON.stringify(config, null, 2)}\n`);
	return true;
}

function setMcpServer(file: string, name: string, entry: { command: string; args: string[] }, ours: boolean): boolean {
	return updateJsonObject(file, true, (config) => {
		const servers = config.mcpServers ?? {};
		if (typeof servers !== "object" || Array.isArray(servers)) return false;
		const existing = (servers as Record<string, unknown>)[name];
		if (existing !== undefined && !ours) return false;
		config.mcpServers = { ...(servers as Record<string, unknown>), [name]: { command: entry.command, args: entry.args } };
		return true;
	});
}

/** v1 manifests recorded only the name. Match the old writer's exact command/argv as well:
 * a moved installation cannot prove ownership of a different command. Leave that entry alone. */
function retireLegacyProxy(file: string): boolean {
	const [command, ...args] = selfCommand("./bridge-proxy.ts", ACP_BRIDGE_PROXY_FLAG);
	return updateJsonObject(file, false, config => {
		const servers = config.mcpServers;
		if (servers && typeof servers === "object" && !Array.isArray(servers)) {
			const entries = servers as Record<string, unknown>;
			if (isDeepStrictEqual(entries.pipaya, { command, args })) delete entries.pipaya;
		}
		// Missing or edited: relinquish the manifest claim without modifying the file.
		return true;
	});
}

function readManifest(dir: string): Manifest {
	try {
		const m = JSON.parse(readRegular(join(dir, MANIFEST))) as Partial<Manifest>;
		const clean = (xs: unknown) => (Array.isArray(xs) ? xs.filter((x): x is string => typeof x === "string" && !isAbsolute(x) && !x.split(/[\\/]/).includes("..")) : []);
		return { version: 1, links: clean(m.links), mcpServers: clean(m.mcpServers), agyHook: typeof m.agyHook === "string" ? m.agyHook : undefined };
	} catch {
		return { version: 1, links: [], mcpServers: [] };
	}
}

function writeManifest(dir: string, m: Manifest): void {
	const file = join(dir, MANIFEST);
	const text = `${JSON.stringify(m, null, 2)}\n`;
	if (entryExists(file)) {
		try { if (readRegular(file) === text) return; } catch { return; }
	}
	atomicWrite(file, text);
}

/** Remove managed config entries and links without following profile-local symlinks. */
export function unprovisionProfile(agent: AcpAgentKind, configDir: string): void {
	if (!safeDirectory(configDir, false)) return;
	const m = readManifest(configDir);
	for (const link of m.links) {
		const abs = join(configDir, link);
		if (!safeDirectory(dirname(abs), false)) continue;
		try { if (lstatSync(abs).isSymbolicLink()) unlinkSync(abs); } catch { /* gone */ }
	}
	const { mcpConfig } = agentLayout(agent, configDir);
	if (mcpConfig && m.mcpServers.includes("pipaya")) retireLegacyProxy(mcpConfig);
	if (agent === "agy" && m.agyHook) removeAgyHook(configDir, m.agyHook);
	try { if (lstatSync(join(configDir, MANIFEST)).isFile()) unlinkSync(join(configDir, MANIFEST)); } catch { /* gone */ }
}

/** Reject symlinks/non-directories along a path before any profile write. */
function safeDirectory(path: string, create: boolean): boolean {
	const dir = resolve(path);
	const parent = dirname(dir);
	if (dir !== parent && !safeDirectory(parent, create)) return false;
	try { return lstatSync(dir).isDirectory(); } catch (e) {
		if (!create || (e as NodeJS.ErrnoException).code !== "ENOENT") return false;
		try { mkdirSync(dir, { mode: 0o700 }); return lstatSync(dir).isDirectory(); } catch { return false; }
	}
}

function entryExists(path: string): boolean {
	try { lstatSync(path); return true; } catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw e;
	}
}

function readRegular(path: string): string {
	const before = lstatSync(path);
	if (!before.isFile() || before.size > 1024 * 1024) throw new Error("invalid profile JSON file");
	const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	try {
		const file = fstatSync(fd);
		if (!file.isFile() || before.size !== file.size || before.dev !== file.dev || before.ino !== file.ino) throw new Error("profile JSON file changed");
		const bytes = Buffer.alloc(file.size + 1);
		let length = 0;
		while (length < bytes.length) {
			const n = readSync(fd, bytes, length, bytes.length - length, null);
			if (!n) break;
			length += n;
		}
		if (length !== file.size) throw new Error("profile JSON file changed");
		return bytes.toString("utf8", 0, length);
	} finally { closeSync(fd); }
}

function atomicWrite(file: string, text: string): void {
	if (!safeDirectory(dirname(file), false)) throw new Error("profile provisioning requires real directories");
	const tmp = join(dirname(file), `.pipaya-${randomUUID()}.tmp`);
	writeFileSync(tmp, text, { flag: "wx", mode: 0o600 });
	try { renameSync(tmp, file); } finally {
		try { unlinkSync(tmp); } catch { /* renamed */ }
	}
}

const rel = (base: string, p: string) => relative(base, p);
const inside = (root: string, p: string) => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);
function safeReal(p: string): string | undefined {
	try { return realpathSync(resolve(p)); } catch { return undefined; }
}
function isDir(p: string): boolean {
	try { return statSync(p).isDirectory(); } catch { return false; }
}
