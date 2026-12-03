import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { SkillRef } from "../skills.ts";
import type { AcpAgentKind } from "./profiles.ts";

/**
 * Puts what pipaya already has into an agent CLI's own folders, so a CLI session (and every account of it) works with
 * the person's skills and global instructions without setting anything up twice:
 *
 * - skills: `<skills dir>/<name>` → the skill's own folder (a symlink, so edits reach every account at once)
 * - global instructions: the CLI's user-level instructions file → `~/.agents/AGENTS.md`
 * - Antigravity only: its MCP config gets a `pipaya` server (it has no per-run MCP flag)
 *
 * Only global and built-in skills are linked: a project's skills belong to that project, and each CLI finds the ones in
 * its working folder itself. pipaya never overwrites anything it did not create: a path that already exists and is not
 * in the profile's manifest (`.pipaya-managed.json`) is the person's own and is left alone. What pipaya created and no
 * longer needs (a skill switched off) is removed again, and only while it is still the link pipaya made.
 */

export const MANIFEST = ".pipaya-managed.json";

interface Manifest { version: 1; links: string[]; mcpServers: string[] }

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
	removed: string[];
}

const SKILL_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export function provisionProfile(input: ProvisionInput): ProvisionResult {
	const layout = agentLayout(input.agent, input.configDir);
	const manifest = readManifest(input.configDir);
	const owned = new Set(manifest.links);
	const out: ProvisionResult = { linked: [], kept: [], removed: [] };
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
		wanted.set(rel(input.configDir, join(layout.skillsDir, s.name)), real);
	}

	for (const [link, target] of wanted) {
		const abs = join(input.configDir, link);
		let current: string | null = null;
		let exists = false;
		try {
			const st = lstatSync(abs);
			exists = true;
			if (st.isSymbolicLink()) current = readlinkSync(abs);
		} catch { /* missing */ }
		if (exists && !owned.has(link)) { out.kept.push(abs); continue; }
		if (exists && current === null) { out.kept.push(abs); owned.delete(link); continue; } // replaced by a real file or folder since
		if (current === target) continue;
		if (exists) unlinkSync(abs);
		mkdirSync(dirname(abs), { recursive: true, mode: 0o700 });
		symlinkSync(target, abs, isDir(target) ? "dir" : "file");
		owned.add(link);
		out.linked.push(abs);
	}
	for (const link of [...owned]) {
		if (wanted.has(link)) continue;
		const abs = join(input.configDir, link);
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
	writeManifest(input.configDir, { version: 1, links: [...owned].sort(), mcpServers: [...mcpServers].sort() });
	return out;
}

/**
 * Adds (or, when pipaya made it, updates) one server in a `{ "mcpServers": { … } }` file. A file that does not parse,
 * or a server of that name the person made, is left untouched (returns false).
 */
function setMcpServer(file: string, name: string, entry: { command: string; args: string[] }, ours: boolean): boolean {
	let config: Record<string, unknown> = {};
	if (existsSync(file)) {
		try {
			const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
			config = parsed as Record<string, unknown>;
		} catch { return false; }
	}
	const servers = config.mcpServers ?? {};
	if (typeof servers !== "object" || Array.isArray(servers)) return false;
	const existing = (servers as Record<string, unknown>)[name];
	if (existing !== undefined && !ours) return false;
	const next = { command: entry.command, args: entry.args };
	if (JSON.stringify(existing) === JSON.stringify(next)) return true;
	config.mcpServers = { ...(servers as Record<string, unknown>), [name]: next };
	mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
	const tmp = `${file}.pipaya-${process.pid}`;
	writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
	renameSync(tmp, file);
	return true;
}

function readManifest(dir: string): Manifest {
	try {
		const m = JSON.parse(readFileSync(join(dir, MANIFEST), "utf8")) as Partial<Manifest>;
		const clean = (xs: unknown) => (Array.isArray(xs) ? xs.filter((x): x is string => typeof x === "string" && !isAbsolute(x) && !x.split(/[\\/]/).includes("..")) : []);
		return { version: 1, links: clean(m.links), mcpServers: clean(m.mcpServers) };
	} catch {
		return { version: 1, links: [], mcpServers: [] };
	}
}

function writeManifest(dir: string, m: Manifest): void {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const file = join(dir, MANIFEST);
	const text = `${JSON.stringify(m, null, 2)}\n`;
	try { if (readFileSync(file, "utf8") === text) return; } catch { /* first write */ }
	const tmp = `${file}.${process.pid}`;
	writeFileSync(tmp, text, { mode: 0o600 });
	renameSync(tmp, file);
}

/** Removes everything pipaya created in a profile's folder (links that are still its links, its MCP entry). */
export function unprovisionProfile(agent: AcpAgentKind, configDir: string): void {
	const m = readManifest(configDir);
	for (const link of m.links) {
		const abs = join(configDir, link);
		try { if (lstatSync(abs).isSymbolicLink()) unlinkSync(abs); } catch { /* gone */ }
	}
	const layout = agentLayout(agent, configDir);
	if (layout.mcpConfig && m.mcpServers.length && existsSync(layout.mcpConfig)) {
		try {
			const config = JSON.parse(readFileSync(layout.mcpConfig, "utf8")) as { mcpServers?: Record<string, unknown> };
			for (const name of m.mcpServers) delete config.mcpServers?.[name];
			writeFileSync(layout.mcpConfig, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
		} catch { /* the person's file now: leave it */ }
	}
	rmSync(join(configDir, MANIFEST), { force: true });
}

const rel = (base: string, p: string) => relative(base, p);
const inside = (root: string, p: string) => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);
function safeReal(p: string): string | undefined {
	try { return realpathSync(resolve(p)); } catch { return undefined; }
}
function isDir(p: string): boolean {
	try { return statSync(p).isDirectory(); } catch { return false; }
}
