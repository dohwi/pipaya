import { SERVER_SETTINGS_TOOL, SETTINGS_HELP } from "../server-settings-tool.ts";
import { ADMIN_HELP } from "../admin-handoff.ts";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, closeSync, fchmodSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isLoopback } from "../auth-throttle.ts";
import { PEER_PROJECT_HINT, PEER_SETTINGS_HINT, SIDEBAR_POLICY, TAB_PIN_HINT } from "../peer-sidebar.ts";
import type { AcpMcpServer } from "./agent.ts";
import type { Wire } from "./rpc.ts";

export type AcpBridgeEntry = Extract<AcpMcpServer, { command: string }>;

export const ACP_BRIDGE_PROXY_FLAG = "--acp-bridge-proxy";
export const ACP_BRIDGE_PATH = "/mcp/session/:id";
export const ACP_BRIDGE_SERVER = "pipaya";
export const ACP_AGY_BRIDGE_SERVER = "pipaya_session";

/** Codex prefers existing profile/project registrations, so never use their predictable `pipaya` name. */
export const newCodexBridgeName = () => `pipaya_${randomBytes(16).toString("hex")}`;
/**
 * The retired terminal mode's hook command. Antigravity profiles may still list it in their hooks.json until the next
 * chat start cleans it up, so the binary keeps answering it by doing nothing (rather than booting another server).
 */
export const ACP_TTY_HOOK_FLAG = "--acp-tty-hook";

/** How to run one of the server's own helper modes (`bun script` from source, the compiled binary with a flag). */
export function selfCommand(module: string, flag: string): string[] {
	const script = fileURLToPath(new URL(module, import.meta.url));
	return script.includes("$bunfs") || script.includes("~BUN") ? [process.execPath, flag] : [process.execPath, "--no-env-file", script];
}

/** Use the actual bound port, including when listen({ port: 0 }) chose it. Never use request Host headers. */
export function acpBridgeBaseUrl(address: AddressInfo | string | null, host: string, port: number): string {
	const bound = address && typeof address !== "string" ? address : undefined;
	const addr = bound?.address ?? host;
	const local = addr === "0.0.0.0" ? "127.0.0.1" : addr === "::" ? "::1" : addr;
	return `http://${local.includes(":") && !local.startsWith("[") ? `[${local}]` : local}:${bound?.port ?? port}`;
}

/** Compare the socket peer (not a forwarded header) with the concrete listening address. */
export function isAcpBridgePeer(remote: string | undefined, address: AddressInfo | string | null): boolean {
	if (!remote) return false;
	if (isLoopback(remote)) return true;
	if (!address || typeof address === "string" || address.address === "::" || address.address === "0.0.0.0") return false;
	return remote.replace(/^::ffff:/i, "") === address.address.replace(/^::ffff:/i, "");
}

export interface AcpBridgeOpen {
	entry: AcpBridgeEntry;
	bearer: string;
	revoke: () => void;
	/** The private file holding the URL and authorization (its path is not a credential). */
	leasePath: string;
	/** Writes a 0600 file that is removed with the lease, for config that carries the authorization. */
	privateFile: (content: string, suffix?: string) => string;
	url: string;
	/** Aborted when the lease is revoked. */
	signal: AbortSignal;
}

export const ACP_BRIDGE_CALL_LIMIT = 8;
export interface AcpBridgeLease {
	signal: AbortSignal;
	reserve(count: number): boolean;
	release(count: number): void;
}

/** A capability belongs to one instance of a live ACP session, not to its persisted transcript or CLI session id. */
export class AcpBridge {
	private readonly live = new Map<string, { expected: Buffer; lease: AcpBridgeLease; revoke: () => void }>();
	private leaseDir?: string;

	constructor(private readonly baseUrl: () => string, private readonly leaseRoot: string) {
		this.cleanStaleRuns();
	}

	private cleanStaleRuns(): void {
		mkdirSync(this.leaseRoot, { recursive: true, mode: 0o700 });
		const dir = lstatSync(this.leaseRoot);
		if (!dir.isDirectory() || (process.getuid && dir.uid !== process.getuid())) throw new Error("invalid ACP bridge lease directory");
		if (process.platform !== "win32" && (dir.mode & 0o777) !== 0o700) chmodSync(this.leaseRoot, 0o700);
		// A crashed process's files cannot authorize again. Don't disturb another running instance.
		for (const child of readdirSync(this.leaseRoot)) {
			const owner = /^run-([1-9][0-9]*)-[a-zA-Z0-9]+$/.exec(child);
			if (!owner) continue;
			try { process.kill(Number(owner[1]), 0); }
			catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ESRCH") {
					try { rmSync(join(this.leaseRoot, child), { recursive: true, force: true }); } catch { /* best-effort crash cleanup */ }
				}
			}
		}
	}

	private directory(): string {
		if (this.leaseDir) return this.leaseDir;
		const path = mkdtempSync(join(this.leaseRoot, `run-${process.pid}-`));
		if (process.platform !== "win32") chmodSync(path, 0o700);
		return this.leaseDir = path;
	}

	close(): void {
		for (const live of this.live.values()) live.revoke();
		if (!this.leaseDir) return;
		try { rmSync(this.leaseDir, { recursive: true, force: true }); } catch { /* no live credentials remain */ }
		this.leaseDir = undefined;
	}

	open(id: string): AcpBridgeOpen {
		const url = new URL(ACP_BRIDGE_PATH.replace(":id", encodeURIComponent(id)), this.baseUrl()).href;
		const bearer = randomBytes(32).toString("base64url");
		const authorization = `Bearer ${bearer}`;
		const path = join(this.directory(), randomUUID()); // The path is not a credential and may appear in adapter argv.
		const fd = openSync(path, "wx", 0o600);
		try {
			try {
				// On Windows, lease confidentiality depends on the data folder's ACLs.
				if (process.platform !== "win32") fchmodSync(fd, 0o600);
				writeFileSync(fd, JSON.stringify({ url, authorization }));
			} finally { closeSync(fd); }
		} catch (error) {
			try { rmSync(path, { force: true }); } catch { /* a failed lease never authorizes */ }
			throw error;
		}
		const lifecycle = new AbortController();
		let inFlight = 0;
		const lease: AcpBridgeLease = {
			signal: lifecycle.signal,
			reserve(count) {
				if (inFlight + count > ACP_BRIDGE_CALL_LIMIT || lifecycle.signal.aborted) return false;
				inFlight += count;
				return true;
			},
			release(count) { inFlight -= count; },
		};
		this.live.get(id)?.revoke();
		const extra: string[] = [];
		const revoke = () => {
			if (this.live.get(id)?.lease === lease) this.live.delete(id);
			lifecycle.abort();
			for (const p of [path, ...extra]) {
				try { rmSync(p, { force: true }); } catch { /* HTTP access is already revoked; do not block session teardown */ }
			}
		};
		/** A private (0600) file that lives as long as the lease: config that may carry secrets stays out of argv. */
		const privateFile = (content: string, suffix = ".json") => {
			const p = join(this.directory(), `${randomUUID()}${suffix}`);
			const fd = openSync(p, "wx", 0o600);
			try {
				if (process.platform !== "win32") fchmodSync(fd, 0o600);
				writeFileSync(fd, content);
			} finally { closeSync(fd); }
			extra.push(p);
			return p;
		};
		this.live.set(id, { expected: Buffer.from(authorization), lease, revoke });
		const [command, ...prefix] = selfCommand("./bridge-proxy.ts", ACP_BRIDGE_PROXY_FLAG);
		return {
			entry: { name: ACP_BRIDGE_SERVER, command: command!, args: [...prefix, path], env: [] },
			bearer, revoke, leasePath: path, privateFile, url, signal: lifecycle.signal,
		};
	}

	authorize(id: string, authorization: string | undefined): AcpBridgeLease | undefined {
		const live = this.live.get(id);
		if (!live || !authorization) return undefined;
		const given = Buffer.from(authorization);
		return live.expected.length === given.length && timingSafeEqual(live.expected, given) ? live.lease : undefined;
	}
}

export const ACP_BRIDGE_TOOLS: ReadonlyMap<string, string> = new Map([
	["workdir", "Show this session’s working directory and worktrees, or request a move/back. Native commands keep their cwd until this run finishes; use absolute paths for work before then."],
	["peer", `Coordinate ongoing work, isolation or takeover across sessions (@names). Prefer delegate for one-shot results. ${PEER_SETTINGS_HINT} ${PEER_PROJECT_HINT}`],
	["delegate", "Prefer a one-off subagent for self-contained work, including bounded edits with a configured editing role. Shared working directory: assign disjoint files and verify changes. For several independent tasks, make ONE call and put the others in `more`: they run in parallel within configured limits."],
	["schedule", "Manage scheduled prompts. Only schedule work the user requested."],
	["goal", "Read or update the session goal. Create only on explicit request; complete only after verification."],
	["generate_image", "Generate or edit an image and save it in the workspace."],
	["sidebar", `Arrange the sidebar the user sees: group folders into projects, ungroup, rename, set icons, pin, reorder. ${TAB_PIN_HINT} ${SIDEBAR_POLICY}`],
	[SERVER_SETTINGS_TOOL, SETTINGS_HELP],
	["app_settings", "Read or change the user's app settings kept on their device (theme, language, zoom, sounds, keyboard shortcuts, terminal, footer, input behaviour). Use show before set; keybindings maps action ids to combos, empty string to unbind or null to reset. Only change what the user asked for."],
	["ask_user", "Ask the user about an important ambiguity or irreversible decision and wait for the answer. " + ADMIN_HELP],
]);

/** Codex labels MCP calls as execute, just like commands. Match the adapter's full envelope. */
export function codexMcpInput(call: Wire): Wire | undefined {
	const { kind, name, title, rawInput } = call;
	if ((kind === undefined || kind === "execute") && name === undefined && typeof rawInput?.server === "string" &&
		typeof rawInput.tool === "string" && title === `${rawInput.server}: ${rawInput.tool}` && Object.hasOwn(rawInput, "arguments")) return rawInput;
	return undefined;
}

/**
 * Antigravity (1.5.28+) runs every MCP tool through its own `call_mcp_tool`, with the server and the tool as separate
 * fields: `{ ServerName, ToolName, Arguments }`. Older builds sent only a flattened title (`Run mcp_<server>_<tool>`),
 * which stays generic: `pipaya_session` + `schedule` and `pipaya` + `session_schedule` flatten alike.
 */
export function agyMcpInput(call: Wire): { server: string; tool: string; arguments: Wire } | undefined {
	const { kind, name } = call;
	// the envelope's own name is required: a call that leaves it out does not establish which tool it is
	if ((kind !== undefined && kind !== "execute" && kind !== "other") || name !== "call_mcp_tool") return undefined;
	const raw = call.rawInput ?? call.args;
	if (!raw || typeof raw !== "object" || typeof raw.ServerName !== "string" || typeof raw.ToolName !== "string") return undefined;
	const args = raw.Arguments ?? {};
	if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
	return { server: raw.ServerName, tool: raw.ToolName, arguments: args };
}

/**
 * A display title never establishes identity. Claude emits a qualified tool name separately;
 * Codex must report the exact name generated for this runtime in its MCP envelope;
 * Antigravity names its server and tool in separate fields (`agyMcpInput`), its flattened title never counts.
 */
export function bridgeToolName(provider: string, call: Wire, codexBridgeName?: string): string | undefined {
	if (provider === "acp-codex") {
		const input = codexMcpInput(call);
		return codexBridgeName && input?.server === codexBridgeName && ACP_BRIDGE_TOOLS.has(input.tool) ? input.tool : undefined;
	}
	if (provider === "acp-agy") {
		const input = agyMcpInput(call);
		return input?.server === ACP_AGY_BRIDGE_SERVER && ACP_BRIDGE_TOOLS.has(input.tool) ? input.tool : undefined;
	}
	const { kind, name, title } = call;
	if (provider !== "acp-claude" || (kind !== undefined && kind !== "other")) return undefined;
	const { toolName: metaName, mcpServer } = call._meta?.claudeCode ?? {};
	for (const tool of ACP_BRIDGE_TOOLS.keys()) {
		const qualified = `mcp__${ACP_BRIDGE_SERVER}__${tool}`;
		if ((name === qualified || metaName === qualified) && (name === undefined || name === qualified) &&
			(metaName === undefined || metaName === qualified) && (mcpServer === undefined || mcpServer?.name === ACP_BRIDGE_SERVER) &&
			(title === undefined || title === qualified || title === `${ACP_BRIDGE_SERVER}: ${tool}`)) return tool;
	}
	return undefined;
}
