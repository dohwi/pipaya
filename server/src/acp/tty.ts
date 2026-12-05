import { SerializeAddon } from "@xterm/addon-serialize";
import { Terminal } from "@xterm/headless";

/**
 * The pseudo-terminal of an agent CLI session: the official CLI's own interactive TUI, run raw. Several viewers may
 * attach; each gets a snapshot of the screen as it is (a headless xterm mirrors the output, so a full-screen TUI on
 * the alternate screen comes back as drawn, not as a replay of every byte), then everything new.
 */

/** Lines of normal-screen history the mirror keeps for a re-attaching viewer. */
export const TTY_MIRROR_SCROLLBACK = 2000;
const KILL_GRACE_MS = 2000;
const MAX_SNAPSHOT_BYTES = 4 * 1024 * 1024;

export type TtyProgramState = "idle" | "working" | "blocked" | "done" | "error";

export interface TtyLaunch { command: string; args: string[]; env: Record<string, string>; cwd: string }

export interface TtyClient {
	output(data: Uint8Array): void;
	exit(code: number | null): void;
}

export interface TtyInfo {
	id: string;
	title: string;
	cwd: string;
	shell: string;
	pty: boolean;
	pid: number;
	createdAt: number;
}

export const TTY_COLS = [2, 400] as const;
export const TTY_ROWS = [1, 200] as const;
const validDimension = (n: number, [min, max]: readonly [number, number]) => Number.isInteger(n) && n >= min && n <= max;
export const ttyDimension = (n: number | undefined, bounds: readonly [number, number], fallback: number): number => n !== undefined && validDimension(n, bounds) ? n : fallback;

export class AcpTty {
	readonly info: TtyInfo;
	private proc: Bun.Subprocess;
	private mirror: Terminal;
	private serializer = new SerializeAddon();
	private clients = new Set<TtyClient>();
	/** Viewers waiting for the mirror to catch up; they collect what arrives meanwhile. */
	private joining = new Set<{ chunks: Uint8Array[]; bytes: number; done: () => void }>();
	private stopping = false;
	private cols: number;
	private rows: number;
	exitCode: number | null | undefined = undefined;
	readonly exited: Promise<number | null>;

	constructor(id: string, title: string, launch: TtyLaunch, opts: { cols?: number; rows?: number; onOutput?: (data: Uint8Array) => void; program?: { app: string; onState: (state: TtyProgramState) => void } } = {}) {
		this.cols = ttyDimension(opts.cols, TTY_COLS, 120);
		this.rows = ttyDimension(opts.rows, TTY_ROWS, 32);
		this.mirror = new Terminal({ cols: this.cols, rows: this.rows, scrollback: TTY_MIRROR_SCROLLBACK, allowProposedApi: true });
		this.mirror.loadAddon(this.serializer as unknown as Parameters<Terminal["loadAddon"]>[0]);
		if (opts.program) {
			const { app, onState } = opts.program;
			// Only the server consumes status. This parser reads the live byte stream (including split OSCs),
			// not the serialized screen sent to viewers. The clients' xterm has no 7501 reply handler.
			this.mirror.parser.registerOscHandler(7501, (data) => {
				if (data === "?") this.write("\x1b]7501;?\x1b\\");
				else {
					const state = programState(data, app);
					if (state) onState(state);
				}
				return true;
			});
			// Programs can send a primary DA request after the OSC probe to avoid a timeout. The headless mirror
			// owns the OSC reply; only attached clients answer the ordinary terminal queries, as before.
		}
		const emit = (data: Uint8Array) => {
			this.mirror.write(data);
			for (const j of this.joining) {
				if (j.bytes + data.length <= MAX_SNAPSHOT_BYTES) { j.chunks.push(data); j.bytes += data.length; }
			}
			for (const c of this.clients) c.output(data);
			opts.onOutput?.(data);
		};
		this.proc = Bun.spawn([launch.command, ...launch.args], {
			windowsHide: true,
			cwd: launch.cwd,
			env: launch.env,
			terminal: { cols: this.cols, rows: this.rows, data: (_t, data) => emit(new Uint8Array(data)) },
		});
		this.info = { id, title, cwd: launch.cwd, shell: launch.command, pty: true, pid: this.proc.pid, createdAt: Date.now() };
		this.exited = this.proc.exited.then(async (code) => {
			// Drain final native status before declaring a still-open turn interrupted. Do not wait on clients.
			await this.drainMirror();
			this.exitCode = code;
			try { this.proc.terminal?.close(); } catch { /* closed */ }
			for (const c of this.clients) c.exit(code);
			this.clients.clear();
			for (const j of this.joining) j.done();
			this.joining.clear();
			this.mirror.dispose();
			return code;
		});
	}

	get alive(): boolean { return this.exitCode === undefined; }
	get writable(): boolean { return this.alive && !this.stopping; }

	/** Wait for input already received by the mirror, without taking a snapshot. */
	flushOutput(): Promise<void> {
		if (!this.alive) return Promise.resolve();
		return this.drainMirror();
	}

	private drainMirror(): Promise<void> {
		return new Promise<void>((resolve) => this.mirror.write("", resolve));
	}

	/** A viewer: the screen as it is now, then everything new. */
	attach(client: TtyClient): Promise<{ snapshot: Uint8Array; detach(): void }> {
		const detach = () => { this.clients.delete(client); };
		if (!this.alive) return Promise.resolve({ snapshot: new Uint8Array(), detach });
		return new Promise((resolve) => {
			const joining = { chunks: [] as Uint8Array[], bytes: 0, done: () => resolve({ snapshot: new Uint8Array(), detach }) };
			this.joining.add(joining);
			// The barrier is after preceding output and before the chunks that arrived during attach.
			this.mirror.write("", () => {
				if (!this.joining.delete(joining) || !this.alive) return joining.done();
				let snapshot = new Uint8Array();
				try {
					const screen = new TextEncoder().encode(this.serializer.serialize());
					snapshot = new Uint8Array(screen.length + joining.bytes);
					snapshot.set(screen);
					let at = screen.length;
					for (const c of joining.chunks) { snapshot.set(c, at); at += c.length; }
				} catch { /* the live output can still be attached */ }
				this.clients.add(client);
				resolve({ snapshot, detach });
			});
		});
	}

	write(data: string): boolean {
		if (!this.writable || !this.proc.terminal) return false;
		try { return this.proc.terminal.write(data) > 0; } catch { return false; }
	}

	resize(cols: number, rows: number): void {
		if (!this.alive || !validDimension(cols, TTY_COLS) || !validDimension(rows, TTY_ROWS)) return;
		if (cols === this.cols && rows === this.rows) return;
		this.cols = cols;
		this.rows = rows;
		try {
			this.proc.terminal?.resize(cols, rows);
			this.mirror.resize(cols, rows);
		} catch { /* closing */ }
	}

	/** Ends the CLI and everything it started: the PTY child leads its own process group. */
	kill(): Promise<number | null> {
		if (this.alive && !this.stopping) {
			this.stopping = true;
			const pid = this.proc.pid;
			const signal = (sig: NodeJS.Signals) => {
				try { process.kill(-pid, sig); } catch { try { this.proc.kill(sig); } catch { /* gone */ } }
			};
			signal("SIGHUP");
			const timer = setTimeout(() => { if (this.alive) signal("SIGKILL"); }, KILL_GRACE_MS);
			timer.unref?.();
			void this.exited.finally(() => clearTimeout(timer));
		}
		return this.exited;
	}
}

/** Scope reports to the CLI's root record. In particular, subagents/commands must not clear its run. */
function programState(data: string, app: string): TtyProgramState | undefined {
	if (data.length > 4087) return;
	const fields = new Map<string, string>();
	for (const part of data.split(":")) {
		const match = /^\s*([a-z]{1,16})\s*=\s*([A-Za-z0-9_.,+/=-]*)\s*$/.exec(part);
		if (match) fields.set(match[1]!, match[2]!);
	}
	if (fields.has("id") || fields.get("app") !== app) return;
	const state = fields.get("state");
	// `clear` is not a turn outcome: a CLI can temporarily clear its record (e.g. an external editor).
	if (state === "idle" || state === "working" || state === "blocked" || state === "done" || state === "error") return state;
}
