import { randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";
import { badRequest, conflict, notFound } from "../errors.ts";
import type { EventBus } from "../events.ts";
import type { SkillRef } from "../skills.ts";
import type { AcpMcpServer } from "./agent.ts";
import { ACP_TTY_HOOK_FLAG, selfCommand, type AcpBridge, type AcpBridgeOpen } from "./bridge.ts";
import { LEASE_ENV } from "./bridge-proxy.ts";
import type { AcpAgentKind, AcpProfiles } from "./profiles.ts";
import { provisionSessionProfile } from "./provision.ts";
import { AcpTty, type TtyClient, type TtyInfo } from "./tty.ts";

/**
 * Agent CLI sessions (`acp-claude|acp-codex|acp-agy`) run the official CLI's own interactive TUI in a pseudo-terminal;
 * the apps show it raw. pipaya starts it in the session's folder with the profile's login, the session's model and
 * effort, the pipaya MCP tools (peer, delegate, schedule, goal, ask_user, generate_image) and, for Claude, status hooks.
 *
 * - One TUI per session while it is open; it starts when a viewer attaches and ends
 *   when the session is closed or deleted, or the server stops (the whole process group).
 * - Resume: the CLI's own conversation id is kept per session and profile. Claude gets an id pipaya picks
 *   (`--session-id`, later `--resume <id>`); Codex and Antigravity report their ids through native hooks.
 *   Nothing guesses (`--continue`, `--last` could open another session's conversation).
 * - Messages from other sessions (peer, watcher reports, a handoff note) are never typed into the live screen on their
 *   own: the screen may be a login, a trust or approval prompt or a password field. They wait in the session's inbox,
 *   which the app shows; the person can copy the text and use it at their discretion.
 * - Status: Claude's hooks report working / idle / waiting for input; the session shows it like a chat session does.
 */

export const TTY_MAX = 16;
const AGY_CONVERSATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INBOX_MAX = 50;
const INBOX_TEXT_MAX = 64 * 1024;

export interface InboxItem { id: string; text: string; from: string; at: number }

export interface TtySessionRecord {
	id: string;
	cwd: string;
	provider: string;
	model: string;
	thinkingLevel?: string;
	closed?: boolean;
}

export interface TtyDeps {
	db: Database;
	bus: EventBus;
	profiles: AcpProfiles;
	bridge?: AcpBridge;
	/** The user's own MCP servers (switched on in pipaya), handed to the CLI next to pipaya's. */
	mcpServers: () => AcpMcpServer[];
	/** Global and built-in skills switched on in pipaya, linked into each profile's skills folder. */
	skills: (cwd: string, sessionId: string) => SkillRef[];
	home?: string;
	/** The effort value a CLI takes for the session's strength (only when its catalog offers it). */
	effort?: (profileId: string, level: string | undefined) => string | undefined;
	/** The person submitted a prompt in the CLI (from its hooks): the start of it, for the session's title. */
	onPrompt?: (sessionId: string, text: string) => void;
	onExit?: (sessionId: string) => void;
	log?: (msg: string) => void;
}

/** What one CLI turn status means for the app: the same events a chat run publishes. */
export type TtyStatus = "running" | "idle" | "needs-input";

interface Live {
	tty: AcpTty;
	profileId: string;
	agent: AcpAgentKind;
	bridge?: AcpBridgeOpen;
	status: TtyStatus;
	startedAt: number;
	/** The asking toolCallId while the CLI waits for input. */
	asking?: string;
	conversation?: string;
}

const STRIP_ENV = [
	// a CLI started from inside another Claude Code session would act as part of that session
	"CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_HOST_SESSION_ID", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_SESSION_ATTENDED",
	"CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CODE_MESSAGING_TOKEN", "CLAUDE_CODE_EXECPATH", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_EFFORT",
	"CLAUDE_PID", "CLAUDE_AGENT_SDK_VERSION", "CODEX_THREAD_ID", "CODEX_SANDBOX", "CODEX_SANDBOX_NETWORK_DISABLED",
	"ANTIGRAVITY_CONVERSATION_ID", "ELECTRON_RUN_AS_NODE", "BUN_BE_BUN",
];

export class AcpTtySessions {
	private live = new Map<string, Live>();
	private starting = new Map<string, Promise<Live>>();
	private closing = new Set<Promise<unknown>>();
	private stopped = false;

	constructor(private deps: TtyDeps) {
		deps.db.exec(`CREATE TABLE IF NOT EXISTS acp_tty_sessions (
			session_id   TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
			profile_id   TEXT NOT NULL,
			conversation TEXT NOT NULL,
			updated_at   INTEGER NOT NULL
		)`);
		deps.db.exec(`CREATE TABLE IF NOT EXISTS acp_tty_inbox (
			id         TEXT PRIMARY KEY,
			session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
			sender     TEXT NOT NULL,
			text       TEXT NOT NULL,
			created_at INTEGER NOT NULL
		)`);
	}

	isOpen(id: string): boolean { return this.starting.has(id) || this.live.has(id); }
	has(id: string): boolean { return this.live.has(id); }
	info(id: string): TtyInfo | undefined { return this.live.get(id)?.tty.info; }
	isRunning(id: string): boolean { return this.live.get(id)?.status === "running"; }
	status(id: string): TtyStatus | null { return this.live.get(id)?.status ?? null; }
	activity(): { sessionId: string; running: boolean; pendingQuestions: number }[] {
		return [...this.live].filter(([, l]) => l.status !== "idle").map(([sessionId, l]) => ({ sessionId, running: l.status === "running", pendingQuestions: l.status === "needs-input" ? 1 : 0 }));
	}

	/* ---------- the CLI's own conversation id ---------- */

	conversation(sessionId: string, profileId: string): string | undefined {
		const row = this.deps.db.query("SELECT profile_id, conversation FROM acp_tty_sessions WHERE session_id = $sid").get({ sid: sessionId }) as { profile_id: string; conversation: string } | null;
		return row && row.profile_id === profileId ? row.conversation : undefined;
	}

	/**
	 * Binds the session's conversation under this profile, unless another session holds it. A row of another profile (the
	 * session's model moved to another account) is replaced; one of this profile is kept (a hook cannot rebind it).
	 */
	private remember(sessionId: string, profileId: string, conversation: string): boolean {
		if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(conversation)) return false;
		return !!this.deps.db.query(`INSERT INTO acp_tty_sessions (session_id, profile_id, conversation, updated_at)
			SELECT $sid, $pid, $c, $at WHERE NOT EXISTS (
				SELECT 1 FROM acp_tty_sessions WHERE profile_id = $pid AND conversation = $c AND session_id != $sid
			) ON CONFLICT(session_id) DO UPDATE SET profile_id = excluded.profile_id, conversation = excluded.conversation, updated_at = excluded.updated_at
			WHERE acp_tty_sessions.profile_id != excluded.profile_id`)
			.run({ sid: sessionId, pid: profileId, c: conversation, at: Date.now() }).changes;
	}

	/**
	 * The conversation a chat of this session holds goes on in the terminal: the ACP adapters run the same CLI session
	 * (Claude's session id, Codex's thread id, Antigravity's conversation id), so the TUI resumes it by that id.
	 */
	adopt(sessionId: string, profileId: string, agent: AcpAgentKind, conversation: string): boolean {
		if (this.isOpen(sessionId) || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(conversation)) return false;
		if (agent === "agy" && !AGY_CONVERSATION_ID.test(conversation)) return false;
		const taken = this.deps.db.query("SELECT 1 FROM acp_tty_sessions WHERE profile_id = $pid AND conversation = $c AND session_id != $sid").get({ sid: sessionId, pid: profileId, c: conversation });
		if (taken) return false;
		this.deps.db.query(`INSERT INTO acp_tty_sessions (session_id, profile_id, conversation, updated_at) VALUES ($sid, $pid, $c, $at)
			ON CONFLICT(session_id) DO UPDATE SET profile_id = excluded.profile_id, conversation = excluded.conversation, updated_at = excluded.updated_at`)
			.run({ sid: sessionId, pid: profileId, c: conversation, at: Date.now() });
		// a conversation the chat already used is resumed, never started again under the same id
		this.markStarted(sessionId, profileId);
		return true;
	}

	/**
	 * The conversation the terminal holds, for the chat to resume. Claude's id is picked before the CLI saves anything, so
	 * it counts once a turn ended in it; Antigravity reports no turn ends, and a chat that cannot load an id starts afresh.
	 */
	resumable(sessionId: string, profileId: string, agent: AcpAgentKind): string | undefined {
		const conversation = this.conversation(sessionId, profileId);
		return conversation && (agent !== "claude" || this.hasStarted(sessionId, profileId)) ? conversation : undefined;
	}

	profileMemory(profileId: string): number {
		const stored = (this.deps.db.query("SELECT COUNT(*) AS n FROM acp_tty_sessions WHERE profile_id = $pid").get({ pid: profileId }) as { n: number }).n;
		const live = [...this.live].filter(([id, l]) => l.profileId === profileId && !this.conversation(id, profileId)).length;
		return stored + live;
	}

	forgetProfile(profileId: string): number {
		for (const [id, live] of this.live) if (live.profileId === profileId) void this.stop(id);
		const n = this.deps.db.query("DELETE FROM acp_tty_sessions WHERE profile_id = $pid").run({ pid: profileId }).changes;
		this.deps.db.query("DELETE FROM settings WHERE substr(key, 1, 16) = 'acp_tty_started:' AND substr(key, -length($suffix)) = $suffix").run({ suffix: `:${profileId}` });
		return n;
	}

	stopDisabledProfiles(): void {
		const enabled = new Set(this.deps.profiles.list().filter((p) => p.enabled).map((p) => p.id));
		for (const [id, live] of this.live) if (!enabled.has(live.profileId)) void this.stop(id);
	}

	/* ---------- the TUI ---------- */

	/** Starts the session's TUI unless it runs (concurrent callers share the start). */
	async ensure(rec: TtySessionRecord, size?: { cols: number; rows: number }): Promise<AcpTty> {
		if (this.stopped) throw conflict("the server is stopping");
		if (rec.closed) throw conflict("session is closed; resume it first (PATCH closed=false)");
		const running = this.live.get(rec.id);
		if (running?.tty.alive) return running.tty;
		let pending = this.starting.get(rec.id);
		if (!pending) {
			if (this.live.size + this.starting.size >= TTY_MAX) throw conflict(`at most ${TTY_MAX} agent CLI sessions can run at once; close one first`);
			pending = Promise.resolve().then(() => this.start(rec, size));
			this.starting.set(rec.id, pending);
			void pending.finally(() => this.starting.delete(rec.id)).catch(() => {});
		}
		return (await pending).tty;
	}

	private start(rec: TtySessionRecord, size?: { cols: number; rows: number }): Live {
		const { profile, value } = this.deps.profiles.resolveModel(rec.model);
		const launch = this.deps.profiles.launch(profile.id);
		const agent = profile.agent;
		const configDir = this.deps.profiles.configDir(profile);
		const bridge = this.deps.bridge?.open(rec.id);
		try {
			const agyHook = agent === "agy" && bridge ? [...selfCommand("./tty-hook.ts", ACP_TTY_HOOK_FLAG), "agy"].map(shellQuote).join(" ") : undefined;
			provisionSessionProfile({ agent, profileId: profile.id, configDir, bridge, agyHook,
				home: this.deps.home, skills: this.deps.skills(rec.cwd, rec.id), log: this.deps.log });
			let conversation = this.conversation(rec.id, profile.id);
			if (!conversation && agent === "claude") {
				conversation = randomUUID();
				if (!this.remember(rec.id, profile.id, conversation)) throw conflict("cannot bind the CLI conversation");
				// a new id under a profile this session used before is started, not resumed
				this.deps.db.query("DELETE FROM settings WHERE key = $k").run({ k: `acp_tty_started:${rec.id}:${profile.id}` });
			}
			const fresh = !this.hasStarted(rec.id, profile.id);
			const cli = cliCommand(agent, launch, this.deps.profiles);
			const env: Record<string, string> = { ...launch.env, TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "pipaya" };
			for (const k of STRIP_ENV) delete env[k];
			if (!env.LANG && process.platform !== "win32") env.LANG = "C.UTF-8";
			if (bridge) env[LEASE_ENV] = bridge.leasePath;
			const args = [...cli.args, ...this.flags(agent, rec, value, conversation, fresh, bridge)];
			const tty = new AcpTty(rec.id, `${profile.label}`, { command: cli.command, args, env: { ...env, ...cli.env }, cwd: rec.cwd }, size);
			const live: Live = { tty, profileId: profile.id, agent, bridge, status: "idle", startedAt: Date.now(), conversation };
			this.live.set(rec.id, live);
			void tty.exited.then((code) => this.onExit(rec.id, live, code));
			this.deps.bus.publish(rec.id, "tty_started", { info: tty.info }, { ephemeral: true });
			return live;
		} catch (e) {
			bridge?.revoke();
			throw e;
		}
	}

	/** Launch flags per CLI (each checked against the CLI's `--help`): model, effort, resume, the pipaya MCP server, hooks. */
	private flags(agent: AcpAgentKind, rec: TtySessionRecord, value: string | undefined, conversation: string | undefined, fresh: boolean, bridge?: AcpBridgeOpen): string[] {
		const effort = this.deps.effort?.(this.deps.profiles.resolveModel(rec.model).profile.id, rec.thinkingLevel);
		const out: string[] = [];
		const user = this.deps.mcpServers().filter((s) => s.name !== "pipaya");
		switch (agent) {
			case "claude": {
				if (value) out.push("--model", value);
				if (effort) out.push("--effort", effort);
				if (conversation) out.push(...(fresh ? ["--session-id", conversation] : ["--resume", conversation]));
				if (bridge) {
					// The servers (with the bridge proxy) and hooks go in private files: --mcp-config adds to the person's own servers
					const servers: Record<string, unknown> = {};
					for (const s of user) servers[s.name] = claudeServer(s);
					servers.pipaya = { type: "stdio", command: bridge.entry.command, args: bridge.entry.args, env: {} };
					out.push("--mcp-config", bridge.privateFile(JSON.stringify({ mcpServers: servers })));
					out.push("--settings", bridge.privateFile(JSON.stringify(claudeHooks(bridge))));
				}
				break;
			}
			case "codex": {
				if (conversation) out.unshift("resume", conversation);
				if (value) out.push("-m", value);
				if (effort) out.push("-c", `model_reasoning_effort=${toml(effort)}`);
				// pasted text must stay text: codex otherwise reads a fast burst of keys as typing and may submit mid-paste
				out.push("-c", "disable_paste_burst=true");
				if (bridge) {
					out.push("-c", `mcp_servers.pipaya.command=${toml(bridge.entry.command)}`, "-c", `mcp_servers.pipaya.args=${tomlArray(bridge.entry.args)}`);
					// the conversation id and the end of each turn come back through codex's notify program
					out.push("-c", `notify=${tomlArray([...selfCommand("./tty-hook.ts", ACP_TTY_HOOK_FLAG), "codex", bridge.leasePath])}`);
				}
				for (const s of user) out.push(...codexServer(s));
				break;
			}
			case "agy": {
				if (value) out.push("--model", value);
				if (effort) out.push("--effort", effort);
				if (conversation) out.push("--conversation", conversation);
				// MCP: Antigravity reads only its config file; the provisioned `pipaya` entry finds this session's lease in the env
				break;
			}
		}
		return out;
	}

	private hasStarted(sessionId: string, profileId: string): boolean {
		return (this.deps.db.query("SELECT 1 FROM settings WHERE key = $k").get({ k: `acp_tty_started:${sessionId}:${profileId}` }) ?? null) !== null;
	}
	private markStarted(sessionId: string, profileId: string): void {
		this.deps.db.query("INSERT INTO settings (key, data) VALUES ($k, '1') ON CONFLICT(key) DO NOTHING").run({ k: `acp_tty_started:${sessionId}:${profileId}` });
	}

	private onExit(id: string, live: Live, code: number | null): void {
		live.bridge?.revoke();
		if (this.live.get(id) !== live) return;
		this.live.delete(id);
		this.setStatus(id, live, "idle");
		this.deps.bus.publish(id, "tty_exited", { code }, { ephemeral: true });
		this.deps.onExit?.(id);
	}

	async attach(rec: TtySessionRecord, client: TtyClient, size?: { cols: number; rows: number }): Promise<{ info: TtyInfo; snapshot: Uint8Array; detach(): void; write(data: string): void; resize(cols: number, rows: number): void }> {
		const tty = await this.ensure(rec, size);
		const a = await tty.attach(client);
		return { info: tty.info, ...a, write: (data) => tty.write(data), resize: (cols, rows) => tty.resize(cols, rows) };
	}

	/** Ends the session's TUI (close, delete, a model change). Resolves once the process group is gone. */
	stop(id: string): Promise<unknown> {
		const live = this.live.get(id);
		if (!live) return Promise.resolve();
		live.bridge?.revoke();
		const done = live.tty.kill();
		this.closing.add(done);
		void done.finally(() => this.closing.delete(done));
		return done;
	}

	/** Like `stop`, but a TUI still starting is let start first, so nothing comes up after this resolves. */
	async stopWhenStarted(id: string): Promise<void> {
		await this.starting.get(id)?.catch(() => {});
		await this.stop(id);
	}

	async shutdown(): Promise<void> {
		this.stopped = true;
		await Promise.allSettled([...this.starting.values()]);
		for (const id of this.live.keys()) void this.stop(id);
		await Promise.allSettled([...this.closing]);
	}

	/* ---------- status from the CLI's own hooks ---------- */

	/** A hook report (authorized by the session's bridge lease). Unknown events are ignored. */
	hook(id: string, signal: AbortSignal, report: { event?: unknown; conversation?: unknown; rootConversation?: unknown; parentConversation?: unknown; notification?: unknown; prompt?: unknown }): void {
		const live = this.live.get(id);
		if (!live?.bridge || live.bridge.signal !== signal || signal.aborted) return;
		if (live.agent === "agy") {
			const { event, conversation: idFromCli, rootConversation, parentConversation } = report;
			// agy 1.5.22+ identifies the root explicitly. Child, unknown-origin and subsequent /resume hooks
			// cannot rebind this terminal to another conversation, even if they share the profile and cwd.
			if (!live.conversation && (event === "agy:SessionStart" || event === "agy:PreInvocation" || event === "agy:Stop")
				&& typeof idFromCli === "string" && AGY_CONVERSATION_ID.test(idFromCli) && idFromCli === rootConversation
				&& (parentConversation === undefined || parentConversation === "" || parentConversation === null)
				&& this.remember(id, live.profileId, idFromCli)) live.conversation = idFromCli;
			return;
		}
		if (report.event === "UserPromptSubmit" && typeof report.prompt === "string" && report.prompt.trim()) {
			try { this.deps.onPrompt?.(id, report.prompt.replaceAll(live.bridge.bearer, "[redacted]").slice(0, 200)); } catch { /* a title is cosmetic */ }
		}
		const e = report.event;
		const c = report.conversation;
		if (typeof c === "string") {
			// Claude's id is server-assigned. Codex may bind just once on the authenticated turn-complete hook.
			if (!live.conversation && live.agent === "codex" && e === "agent-turn-complete" && this.remember(id, live.profileId, c)) live.conversation = c;
			if (c === live.conversation && (e === "Stop" || e === "StopFailure" || e === "agent-turn-complete")) this.markStarted(id, live.profileId);
		}
		if (e === "UserPromptSubmit") this.setStatus(id, live, "running");
		else if (e === "Stop" || e === "StopFailure" || e === "SessionEnd" || e === "agent-turn-complete") this.setStatus(id, live, "idle");
		else if (e === "Notification" && (report.notification === "idle_prompt" || report.notification === "permission_prompt")) this.setStatus(id, live, "needs-input");
	}

	private setStatus(id: string, live: Live, next: TtyStatus): void {
		const prev = live.status;
		if (prev === next) return;
		const bus = this.deps.bus;
		if (live.asking) {
			bus.publish(id, "question_resolved", { toolCallId: live.asking, answered: true, source: "user" });
			live.asking = undefined;
		}
		live.status = next;
		if (next === "running" && prev === "idle") {
			live.startedAt = Date.now();
			bus.publish(id, "run_started", { mode: "prompt", origin: "user" });
		} else if (next === "needs-input") {
			if (prev === "idle") bus.publish(id, "run_started", { mode: "prompt", origin: "user" });
			live.asking = `tty-${randomUUID()}`;
			bus.publish(id, "question_requested", { sessionId: id, toolCallId: live.asking, question: "The agent CLI is waiting for you in its terminal.", allowFreeText: false, requestedAt: Date.now() });
		} else if (next === "idle") {
			bus.publish(id, "run_finished", { status: "ok", error: null, durationMs: Math.max(0, Date.now() - live.startedAt), origin: "user", usage: ZERO_USAGE });
		} else if (prev === "needs-input") {
			// answered in the terminal: working again
		}
	}

	/** The session has been used in its terminal (the apps must not drop it as an empty new chat). */
	used(id: string): boolean {
		return this.live.has(id) || this.inbox(id).length > 0
			|| (this.deps.db.query("SELECT 1 FROM acp_tty_sessions WHERE session_id = $sid").get({ sid: id }) ?? null) !== null;
	}

	/* ---------- inbox: messages for the person to paste ---------- */

	inbox(id: string): InboxItem[] {
		return (this.deps.db.query("SELECT id, sender AS \"from\", text, created_at AS at FROM acp_tty_inbox WHERE session_id = $sid ORDER BY created_at, id").all({ sid: id }) as InboxItem[]);
	}

	/** Keeps a message for the session; the app shows it and the person pastes it. Never typed into the screen here. */
	deliver(id: string, text: string, from: string): InboxItem {
		const clean = text.slice(0, INBOX_TEXT_MAX);
		if (!clean.trim()) throw badRequest("message is empty");
		const n = (this.deps.db.query("SELECT COUNT(*) AS n FROM acp_tty_inbox WHERE session_id = $sid").get({ sid: id }) as { n: number }).n;
		if (n >= INBOX_MAX) {
			this.deps.db.query("DELETE FROM acp_tty_inbox WHERE id = (SELECT id FROM acp_tty_inbox WHERE session_id = $sid ORDER BY created_at, id LIMIT 1)").run({ sid: id });
		}
		const item: InboxItem = { id: randomUUID(), text: clean, from, at: Date.now() };
		this.deps.db.query("INSERT INTO acp_tty_inbox (id, session_id, sender, text, created_at) VALUES ($id, $sid, $from, $text, $at)")
			.run({ id: item.id, sid: id, from, text: clean, at: item.at });
		this.deps.bus.publish(id, "tty_inbox", { items: this.inbox(id) }, { ephemeral: true });
		return item;
	}

	/** Removes an inbox message; only ordinary keyboard input ever reaches the PTY. */
	dismiss(id: string, itemId: string): boolean {
		if (!this.deps.db.query("DELETE FROM acp_tty_inbox WHERE session_id = $sid AND id = $id").run({ sid: id, id: itemId }).changes) throw notFound("inbox message");
		this.deps.bus.publish(id, "tty_inbox", { items: this.inbox(id) }, { ephemeral: true });
		return true;
	}

	/** The session is gone: its TUI, conversation id and inbox go with it (rows also cascade with the session). */
	forget(id: string): void {
		void this.stop(id);
		this.deps.db.query("DELETE FROM acp_tty_sessions WHERE session_id = $sid").run({ sid: id });
		this.deps.db.query("DELETE FROM acp_tty_inbox WHERE session_id = $sid").run({ sid: id });
		this.deps.db.query("DELETE FROM settings WHERE key LIKE $k").run({ k: `acp_tty_started:${id}:%` });
	}
}

const ZERO_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

/** The CLI itself (not its ACP adapter): Claude through the adapter's `--cli` (its bundled build), Codex's native binary, agy bare. */
export function cliCommand(agent: AcpAgentKind, launch: { command: string; args: string[]; env: Record<string, string> }, profiles: AcpProfiles): { command: string; args: string[]; env: Record<string, string> } {
	// A JS adapter runs on this server's Bun; a compiled server binary is that Bun only with `BUN_BE_BUN` set and
	// otherwise starts another pipaya server in the terminal. STRIP_ENV drops it for the CLI, so it comes back here.
	const runner: Record<string, string> = launch.env.BUN_BE_BUN ? { BUN_BE_BUN: launch.env.BUN_BE_BUN } : {};
	switch (agent) {
		case "claude": return { command: launch.command, args: [...launch.args, "--cli"], env: runner };
		case "codex": {
			const codex = launch.env.CODEX_PATH ?? profiles.tools.codexBinary();
			if (codex) return { command: codex, args: [], env: {} };
			// a test fixture or a CLI on PATH: the launch command itself
			return { command: launch.command, args: [...launch.args, "--cli"], env: runner };
		}
		case "agy": return { command: launch.command, args: launch.args.filter((a) => a !== "acp"), env: {} };
	}
}

/** Claude Code hooks (settings JSON) that report turn status to pipaya through the session's lease. */
function claudeHooks(bridge: AcpBridgeOpen) {
	const [command, ...prefix] = selfCommand("./tty-hook.ts", ACP_TTY_HOOK_FLAG);
	const run = [command!, ...prefix, "claude", bridge.leasePath].map(shellQuote).join(" ");
	const one = [{ hooks: [{ type: "command", command: run, timeout: 10 }] }];
	return { hooks: { UserPromptSubmit: one, Stop: one, StopFailure: one, SessionEnd: one, Notification: one } };
}

function claudeServer(s: AcpMcpServer): Record<string, unknown> {
	if ("url" in s) return { type: "http", url: s.url, headers: Object.fromEntries(s.headers.map((h) => [h.name, h.value])) };
	return { type: "stdio", command: s.command, args: s.args, env: Object.fromEntries(s.env.map((e) => [e.name, e.value])) };
}

/** A user server as codex `-c` overrides (secrets in env/headers stay out: codex then reads its own config for them). */
function codexServer(s: AcpMcpServer): string[] {
	const key = /^[A-Za-z0-9_-]{1,64}$/.test(s.name) ? s.name : undefined;
	if (!key) return [];
	if ("url" in s) return s.headers.length ? [] : ["-c", `mcp_servers.${key}.url=${toml(s.url)}`];
	return s.env.length ? [] : ["-c", `mcp_servers.${key}.command=${toml(s.command)}`, "-c", `mcp_servers.${key}.args=${tomlArray(s.args)}`];
}

const toml = (s: string) => JSON.stringify(s);
const tomlArray = (xs: string[]) => `[${xs.map(toml).join(", ")}]`;
const shellQuote = (s: string) => (/^[A-Za-z0-9_./:=@%+-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`);
