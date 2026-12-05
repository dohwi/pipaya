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
import { AcpTty, type TtyClient, type TtyInfo, type TtyProgramState } from "./tty.ts";
import { codexHookFlags } from "./tty-codex-hooks.ts";
import { claudeTranscript, codexTranscript, readTtyTranscript, transcriptSize } from "./tty-transcript.ts";

/**
 * Agent CLI sessions (`acp-claude|acp-codex|acp-agy`) run the official CLI's own interactive TUI in a pseudo-terminal;
 * the apps show it raw. pipaya starts it in the session's folder with the profile's login, the session's model and
 * effort, the pipaya MCP tools (peer, delegate, schedule, goal, ask_user, generate_image) and CLI status reporting.
 *
 * - One TUI per session while it is open; it starts when a viewer attaches and ends
 *   when the session is closed or deleted, or the server stops (the whole process group).
 * - Resume: the CLI's own conversation id is kept per session and profile. Claude gets an id pipaya picks
 *   (`--session-id`, later `--resume <id>`); Codex and Antigravity report their ids through native hooks.
 *   Nothing guesses (`--continue`, `--last` could open another session's conversation).
 * - Messages from other sessions (peer, watcher reports, a handoff note) are never typed into the live screen on their
 *   own: the screen may be a login, a trust or approval prompt or a password field. They wait in the session's inbox,
 *   which the app shows; the person can copy the text and use it at their discretion.
 * - Status: the CLI’s own OSC 7501 reports win; native hooks and saved turn records cover older CLIs.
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
type Outcome = "ok" | "error" | "aborted";
const PROGRAM_APP = { claude: "claude-code", codex: "codex", agy: "antigravity" } as const;
const SUBMIT_GRACE_MS = 750;
const INTERRUPT_RETRY_MS = 1750;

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
	turn?: string;
	nativeStatus?: boolean;
	interruptAt?: number;
	aborting?: boolean;
	codexHookSeen?: boolean;
	codexHookWarned?: boolean;
	transcript?: { config: string; cwd: string; path?: string; offset: number; dropping?: boolean; effect?: Outcome | "active"; poll?: ReturnType<typeof setInterval> };
	turnSignal?: AbortController;
	/** PTY input submitted just before a switch. The CLI may not have reported its new state yet. */
	submittedAt?: number;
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
	private handovers = new Set<string>();
	private startingProfiles = new Map<string, string>();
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
	isRunning(id: string): boolean { return !!this.live.get(id)?.turnSignal; }
	status(id: string): TtyStatus | null { return this.live.get(id)?.status ?? null; }
	turnSignal(id: string): AbortSignal | undefined { return this.live.get(id)?.turnSignal?.signal; }
	activity(): { sessionId: string; running: boolean; pendingQuestions: number }[] {
		return [...this.live].filter(([, l]) => l.status !== "idle").map(([sessionId, l]) => ({ sessionId, running: Boolean(l.turnSignal), pendingQuestions: l.status === "needs-input" ? 1 : 0 }));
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
	 * it counts once the CLI saves it (even if the first turn is cancelled).
	 */
	resumable(sessionId: string, profileId: string, agent: AcpAgentKind, cwd: string): string | undefined {
		const conversation = this.conversation(sessionId, profileId);
		if (!conversation || agent !== "claude" || this.hasStarted(sessionId, profileId)) return conversation;
		const configDir = this.deps.profiles.configDir(this.deps.profiles.resolveModel(profileId).profile);
		return transcriptSize(claudeTranscript(configDir, cwd, conversation)) ? conversation : undefined;
	}

	profileMemory(profileId: string): number {
		const stored = (this.deps.db.query("SELECT COUNT(*) AS n FROM acp_tty_sessions WHERE profile_id = $pid").get({ pid: profileId }) as { n: number }).n;
		const live = [...this.live].filter(([id, l]) => l.profileId === profileId && !this.conversation(id, profileId)).length;
		return stored + live;
	}

	forgetProfile(profileId: string): number {
		for (const [id, live] of this.live) if (live.profileId === profileId) void this.stop(id);
		for (const [id, profile] of this.startingProfiles) if (profile === profileId) void this.stop(id);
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
	async ensure(getRecord: () => TtySessionRecord, size?: { cols: number; rows: number }): Promise<AcpTty> {
		if (this.stopped) throw conflict("the server is stopping");
		const rec = getRecord();
		if (this.handovers.has(rec.id)) throw conflict("this terminal is switching to chat");
		if (rec.closed) throw conflict("session is closed; resume it first (PATCH closed=false)");
		const running = this.live.get(rec.id);
		if (running?.tty.writable) return running.tty;
		// A model or strength change restarts the CLI: wait for the old one to go (kill() ends it within its grace), then start again
		if (running) {
			await running.tty.exited.catch(() => {});
			if (this.live.get(rec.id) === running) throw conflict("the previous terminal is still closing");
			return this.ensure(getRecord, size);
		}
		let pending = this.starting.get(rec.id);
		if (!pending) {
			if (this.live.size + this.starting.size >= TTY_MAX) throw conflict(`at most ${TTY_MAX} agent CLI sessions can run at once; close one first`);
			this.startingProfiles.set(rec.id, this.deps.profiles.resolveModel(rec.model).profile.id);
			pending = Promise.resolve().then(() => {
				if (!this.startingProfiles.has(rec.id) || this.stopped || this.handovers.has(rec.id)) throw conflict("terminal start was cancelled");
				const fresh = getRecord();
				if (fresh.closed) throw conflict("session is closed; resume it first (PATCH closed=false)");
				return this.start(fresh, size);
			});
			this.starting.set(rec.id, pending);
			void pending.finally(() => { this.starting.delete(rec.id); this.startingProfiles.delete(rec.id); }).catch(() => {});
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
			const path = agent === "claude" && conversation ? claudeTranscript(configDir, rec.cwd, conversation) : undefined;
			const offset = transcriptSize(path);
			const fresh = !offset && !this.hasStarted(rec.id, profile.id);
			const cli = cliCommand(agent, launch, this.deps.profiles);
			const env: Record<string, string> = { ...launch.env, TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "pipaya" };
			for (const k of STRIP_ENV) delete env[k];
			if (!env.LANG && process.platform !== "win32") env.LANG = "C.UTF-8";
			// Codex emits status directly on a PTY; Claude probes, and agy also supports an explicit opt-in.
			if (agent === "agy") { env.AGY_CLI_OSC7501 ??= "on"; env.AGY_CLI_OSC7501_MESSAGES ??= "brief"; }
			if (bridge) env[LEASE_ENV] = bridge.leasePath;
			const args = [...cli.args, ...this.flags(agent, rec, value, conversation, fresh, bridge)];
			const tty = new AcpTty(rec.id, profile.label, { command: cli.command, args, env: { ...env, ...cli.env }, cwd: rec.cwd }, {
				...size, program: { app: PROGRAM_APP[agent], onState: (state) => this.programStatus(rec.id, live, state) },
			});
			const live: Live = { tty, profileId: profile.id, agent, bridge, status: "idle", startedAt: 0, conversation,
				...(agent !== "agy" ? { transcript: { config: configDir, cwd: rec.cwd, path, offset } } : {}) };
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
					// Native hooks bind the conversation before its first completion; `notify` remains an older-version fallback.
					const hook = [...selfCommand("./tty-hook.ts", ACP_TTY_HOOK_FLAG), "codex", bridge.leasePath];
					out.push(...codexHookFlags(hook.map(shellQuote).join(" ")));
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
		const saved = live.agent === "claude" && transcriptSize(live.transcript?.path);
		if (saved && live.conversation && this.conversation(id, live.profileId) === live.conversation) this.markStarted(id, live.profileId);
		const interrupted = live.interruptAt !== undefined || this.closing.has(live.tty.exited);
		this.finishTurn(id, live, interrupted || code === 0 ? "aborted" : "error");
		this.live.delete(id);
		this.deps.bus.publish(id, "tty_exited", { code }, { ephemeral: true });
		this.deps.onExit?.(id);
	}

	async attach(id: string, getRecord: () => TtySessionRecord, client: TtyClient, size?: { cols: number; rows: number }): Promise<{ info: TtyInfo; snapshot: Uint8Array; detach(): void; write(data: string): void; resize(cols: number, rows: number): void }> {
		const tty = await this.ensure(getRecord, size);
		const a = await tty.attach(client);
		if (!tty.writable) { a.detach(); throw conflict("the terminal just closed; try starting it again"); }
		return { info: tty.info, ...a, write: (data) => {
			const live = this.live.get(id);
			if (live?.tty !== tty || !tty.write(data)) return;
			// Never send a second Ctrl-C via Stop while the CLI is processing the user's first one.
			if (live.turnSignal && data === "\x03") live.interruptAt = Date.now();
			if (/[\r\n]/.test(data) && !data.includes("\x1b[200~")) live.submittedAt = Date.now();
		}, resize: (cols, rows) => tty.resize(cols, rows) };
	}

	/** Uses the native interrupt, not a process kill. Requests are debounced per turn. */
	abort(id: string): Promise<boolean> | undefined {
		const live = this.live.get(id);
		const turn = live?.turnSignal;
		if (!live || !turn || live.aborting || (live.interruptAt !== undefined && Date.now() - live.interruptAt < INTERRUPT_RETRY_MS)) return;
		live.aborting = true;
		return this.interrupt(id, live, turn).finally(() => { live.aborting = false; });
	}

	private async interrupt(id: string, live: Live, turn: AbortController): Promise<boolean> {
		await live.tty.flushOutput();
		if (this.live.get(id) !== live || live.turnSignal !== turn || !live.tty.writable) return false;
		if (!live.nativeStatus && this.checkTranscript(id, live)) return false;
		const now = Date.now();
		if (live.interruptAt !== undefined && now - live.interruptAt < INTERRUPT_RETRY_MS) return false;
		// Claude's confirmation context binds Escape to No; Ctrl-C can reach its global exit chord.
		// Codex handles Ctrl-C inside its approval overlay; never repeat Ctrl-C after a consumed key.
		const useCtrlC = live.interruptAt === undefined && (live.agent === "agy" || (live.agent === "codex" && live.status === "needs-input"));
		const interrupt = useCtrlC ? "\x03" : "\x1b";
		if (!live.tty.write(interrupt)) return false;
		live.interruptAt = now;
		return true;
	}

	/** Ends the session's TUI (close, delete, a model change). Resolves once the process is gone. */
	stop(id: string): Promise<unknown> {
		this.startingProfiles.delete(id);
		const live = this.live.get(id);
		if (!live) return this.starting.get(id)?.catch(() => {}) ?? Promise.resolve();
		live.bridge?.revoke();
		const done = live.tty.kill();
		this.closing.add(done);
		void done.finally(() => this.closing.delete(done));
		return done;
	}

	/** Recheck after startup and stop synchronously with that check (no hook/input can start a turn in between). */
	async stopForHandover(id: string): Promise<void> {
		this.handovers.add(id);
		try {
			const pending = this.starting.get(id);
			if (pending) await pending.catch(() => {});
			const live = this.live.get(id);
			if (!live) return;
			// Flush the status already received by the server's terminal parser, before deciding whether to stop.
			await live.tty.flushOutput();
			if (live.status !== "idle" || (live.submittedAt !== undefined && Date.now() - live.submittedAt < SUBMIT_GRACE_MS)) {
				throw conflict("the agent CLI is still working in its terminal; wait for it or stop it there, then switch");
			}
			await this.stop(id);
		} finally { this.handovers.delete(id); }
	}

	async shutdown(): Promise<void> {
		this.stopped = true;
		await Promise.allSettled([...this.starting.values()]);
		for (const id of this.live.keys()) void this.stop(id);
		await Promise.allSettled([...this.closing]);
	}

	/* ---------- status from the CLI's own hooks ---------- */

	/** A hook report (authorized by the session's bridge lease). Unknown or stale events are ignored. */
	hook(id: string, signal: AbortSignal, report: Record<string, unknown>): void {
		const live = this.live.get(id);
		if (!live?.bridge || live.bridge.signal !== signal || signal.aborted || !live.tty.writable) return;
		const { event, conversation, rootConversation, parentConversation } = report;
		if (live.agent === "agy") {
			if (event !== "agy:SessionStart" && event !== "agy:PreInvocation" && event !== "agy:Stop") return;
			// A child or an unknown-origin hook may neither bind nor update the root's status.
			if (typeof conversation !== "string" || !AGY_CONVERSATION_ID.test(conversation) || conversation !== rootConversation
				|| (parentConversation !== undefined && parentConversation !== "" && parentConversation !== null)) return;
			if (!live.conversation && this.remember(id, live.profileId, conversation)) live.conversation = conversation;
			if (conversation !== live.conversation || live.nativeStatus) return;
			if (event === "agy:PreInvocation") this.startTurn(id, live);
			if (event === "agy:Stop" && (report.fullyIdle !== false || report.termination === "USER_CANCELED" || report.termination === "ERROR")) {
				this.finishTurn(id, live, report.termination === "USER_CANCELED" ? "aborted" : report.termination === "ERROR" ? "error" : "ok");
			}
			return;
		}
		if (live.agent === "codex" && report.child === true) return;
		if (typeof conversation === "string") {
			if (!live.conversation && live.agent === "codex" && (event === "SessionStart" || event === "UserPromptSubmit" || event === "agent-turn-complete" || event === "Interrupt")
				&& this.remember(id, live.profileId, conversation)) live.conversation = conversation;
			if (conversation !== live.conversation) return;
			if (live.transcript && typeof report.transcript === "string") {
				const { config, cwd } = live.transcript;
				const path = live.agent === "codex" ? codexTranscript(config, conversation, report.transcript) : claudeTranscript(config, cwd, conversation, report.transcript);
				if (path && path !== live.transcript.path) {
					live.transcript.path = path;
					live.transcript.offset = transcriptSize(path);
					live.transcript.dropping = undefined;
					live.transcript.effect = undefined;
				}
			}
			if (live.agent === "claude" && (event === "Stop" || event === "StopFailure" || transcriptSize(live.transcript?.path))) this.markStarted(id, live.profileId);
		}
		if (live.agent === "codex") {
			if (event === "SessionStart" || event === "UserPromptSubmit") live.codexHookSeen = true;
			if (event === "agent-turn-complete") this.checkCodexHooks(live);
		}
		if (event === "UserPromptSubmit" && typeof report.prompt === "string" && report.prompt.trim()) {
			try { this.deps.onPrompt?.(id, report.prompt.replaceAll(live.bridge.bearer, "[redacted]").slice(0, 200)); } catch { /* a title is cosmetic */ }
		}
		if (live.nativeStatus) return;
		const turn = typeof report.turn === "string" ? report.turn : undefined;
		if (event === "UserPromptSubmit") {
			if (turn && live.turn === turn) return;
			if (live.turnSignal) {
				// Claude can submit queued input while the first turn is still active. An interrupt marker (or a
				// different Codex turn ID), not the submission itself, is proof that the old turn ended.
				if (turn && live.turn && turn !== live.turn) this.finishTurn(id, live, "aborted");
				else if (!this.checkTranscript(id, live)) return;
			}
			live.turn = turn;
			this.startTurn(id, live);
			this.watchTranscript(id, live);
		} else {
			if (turn && live.turn && turn !== live.turn) return;
			if (event === "Stop" || event === "agent-turn-complete") {
				if (!this.checkTranscript(id, live)) this.finishTurn(id, live, "ok");
			}
			else if (event === "StopFailure") this.finishTurn(id, live, "error");
			else if (event === "SessionEnd" || event === "Interrupt") this.finishTurn(id, live, "aborted");
			else if (event === "PermissionRequest" || (event === "Notification" && report.notification === "permission_prompt")) {
				if (live.turnSignal) this.ask(id, live);
			} else if ((event === "PostToolUse" || event === "PostToolUseFailure") && live.status === "needs-input" && live.turnSignal) {
				live.status = "running";
				this.resolveQuestion(id, live, true);
			}
		}
	}

	private programStatus(id: string, live: Live, state: TtyProgramState): void {
		if (this.live.get(id) !== live || !live.tty.writable) return;
		live.nativeStatus = true;
		this.stopWatching(live);
		if (state === "working" || state === "blocked") live.submittedAt = undefined;
		if (state === "done" && live.turnSignal) this.checkCodexHooks(live);
		if (state === "working") this.startTurn(id, live);
		else if (state === "blocked") this.ask(id, live);
		else this.finishTurn(id, live, state === "error" ? "error" : state === "done" ? "ok" : "aborted");
	}

	private checkCodexHooks(live: Live): void {
		if (live.agent !== "codex" || !live.bridge || live.codexHookSeen || live.codexHookWarned) return;
		live.codexHookWarned = true;
		this.deps.log?.("Codex reported a completed turn but Pipaya received no lifecycle hook; check Codex hook support or trust for this version.");
	}

	private watchTranscript(id: string, live: Live): void {
		const transcript = live.transcript;
		if (!transcript || !live.conversation || transcript.poll || live.nativeStatus) return;
		transcript.offset = transcriptSize(transcript.path);
		transcript.dropping = undefined;
		transcript.effect = undefined;
		transcript.poll = setInterval(() => this.checkTranscript(id, live), 200);
		transcript.poll.unref?.();
	}

	private checkTranscript(id: string, live: Live): boolean {
		const transcript = live.transcript;
		if (live.nativeStatus || !live.turnSignal || !transcript?.path || !live.conversation || !live.tty.writable) return false;
		const source = live.agent === "claude" ? { agent: "claude" as const, conversation: live.conversation }
			: live.turn ? { agent: "codex" as const, turn: live.turn } : undefined;
		if (!source) return false;
		// Revalidate after a deferred Codex rollout appears; do not follow a path out of its profile.
		const path = source.agent === "codex" ? codexTranscript(transcript.config, live.conversation, transcript.path) : transcript.path;
		if (!path) return false;
		const next = readTtyTranscript(path, transcript.offset, source, transcript.dropping, transcript.effect);
		transcript.offset = next.offset;
		transcript.dropping = next.dropping;
		transcript.effect = next.effect;
		if (!next.outcome) return false;
		if (live.agent === "claude") this.markStarted(id, live.profileId);
		this.finishTurn(id, live, next.outcome);
		return true;
	}

	private stopWatching(live: Live): void {
		if (!live.transcript?.poll) return;
		clearInterval(live.transcript.poll);
		live.transcript.poll = undefined;
	}

	private startTurn(id: string, live: Live): void {
		if (live.status === "running") return;
		live.status = "running";
		this.resolveQuestion(id, live, true);
		if (live.turnSignal) return;
		live.turnSignal = new AbortController();
		live.startedAt = Date.now();
		live.submittedAt = undefined;
		this.deps.bus.publish(id, "run_started", { mode: "prompt", origin: "user" });
	}

	private ask(id: string, live: Live): void {
		if (live.asking) return;
		live.status = "needs-input";
		live.asking = `tty-${randomUUID()}`;
		this.deps.bus.publish(id, "question_requested", { sessionId: id, toolCallId: live.asking, question: "The agent CLI is waiting for you in its terminal.", allowFreeText: false, requestedAt: Date.now() });
	}

	private resolveQuestion(id: string, live: Live, answered: boolean, dismissed = false): void {
		if (!live.asking) return;
		const toolCallId = live.asking;
		live.asking = undefined;
		this.deps.bus.publish(id, "question_resolved", { toolCallId, answered, source: answered ? "user" : dismissed ? "dismissed" : "abort" });
	}

	private finishTurn(id: string, live: Live, status: Outcome): void {
		live.status = "idle";
		const turn = live.turnSignal;
		this.resolveQuestion(id, live, status === "ok", !turn);
		live.turnSignal = undefined;
		live.interruptAt = undefined;
		this.stopWatching(live);
		if (!turn) return;
		turn.abort();
		const error = status === "error" ? "The agent CLI stopped with an error." : null;
		this.deps.bus.publish(id, "run_finished", { status, error, durationMs: Math.max(0, Date.now() - live.startedAt), origin: "user", usage: ZERO_USAGE });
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
		const live = this.live.get(id);
		if (live) this.finishTurn(id, live, "aborted");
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
	const one = [{ hooks: [{ type: "command", command: run, timeout: 3 }] }];
	return { hooks: { SessionStart: one, UserPromptSubmit: one, Stop: one, StopFailure: one, SessionEnd: one, Notification: one, PostToolUse: one, PostToolUseFailure: one } };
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
