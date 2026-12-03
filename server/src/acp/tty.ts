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

/** Bracketed paste as a terminal sends it: embedded ESC cannot close the frame, line ends are what Enter sends. */
export function bracketedPaste(text: string): string {
	return `\x1b[200~${text.replaceAll("\x1b", "\u241b").replace(/[^\P{Cc}\r\n\t]/gu, "").replace(/\r?\n/g, "\r")}\x1b[201~`;
}

export class AcpTty {
	readonly info: TtyInfo;
	private proc: Bun.Subprocess;
	private mirror: Terminal;
	private serializer = new SerializeAddon();
	private clients = new Set<TtyClient>();
	/** Viewers waiting for the mirror to catch up; they collect what arrives meanwhile. */
	private joining = new Set<Uint8Array[]>();
	private cols: number;
	private rows: number;
	exitCode: number | null | undefined = undefined;
	readonly exited: Promise<number | null>;

	constructor(id: string, title: string, launch: TtyLaunch, opts: { cols?: number; rows?: number; onOutput?: (data: Uint8Array) => void } = {}) {
		this.cols = opts.cols ?? 120;
		this.rows = opts.rows ?? 32;
		this.mirror = new Terminal({ cols: this.cols, rows: this.rows, scrollback: TTY_MIRROR_SCROLLBACK, allowProposedApi: true });
		this.mirror.loadAddon(this.serializer as unknown as Parameters<Terminal["loadAddon"]>[0]);
		const emit = (data: Uint8Array) => {
			this.mirror.write(data);
			for (const j of this.joining) j.push(data);
			for (const c of this.clients) c.output(data);
			opts.onOutput?.(data);
		};
		this.proc = Bun.spawn([launch.command, ...launch.args], {
			cwd: launch.cwd,
			env: launch.env,
			terminal: { cols: this.cols, rows: this.rows, data: (_t, data) => emit(new Uint8Array(data)) },
		});
		this.info = { id, title, cwd: launch.cwd, shell: launch.command, pty: true, pid: this.proc.pid, createdAt: Date.now() };
		this.exited = this.proc.exited.then((code) => {
			this.exitCode = code;
			try { this.proc.terminal?.close(); } catch { /* closed */ }
			for (const c of this.clients) c.exit(code);
			this.clients.clear();
			this.mirror.dispose();
			return code;
		});
	}

	get alive(): boolean { return this.exitCode === undefined; }

	/** A viewer: the screen as it is now, then everything new. */
	attach(client: TtyClient): Promise<{ snapshot: Uint8Array; detach(): void }> {
		const detach = () => { this.clients.delete(client); };
		if (!this.alive) return Promise.resolve({ snapshot: new Uint8Array(), detach });
		const pending: Uint8Array[] = [];
		this.joining.add(pending);
		return new Promise((resolve) => {
			// the empty write's callback runs once everything written before it is on the mirror's screen
			this.mirror.write("", () => {
				this.joining.delete(pending);
				const screen = new TextEncoder().encode(this.alive ? this.serializer.serialize() : "");
				const after = pending.reduce((n, c) => n + c.length, 0);
				const snapshot = new Uint8Array(screen.length + after);
				snapshot.set(screen);
				let at = screen.length;
				for (const c of pending) (snapshot.set(c, at), (at += c.length));
				if (this.alive) this.clients.add(client);
				resolve({ snapshot, detach });
			});
		});
	}

	get acceptsPaste(): boolean { return this.alive && this.mirror.modes.bracketedPasteMode; }

	write(data: string): void {
		if (this.alive) this.proc.terminal?.write(data);
	}

	resize(cols: number, rows: number): void {
		if (!this.alive || !Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || rows < 1 || cols > 1000 || rows > 500) return;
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
		if (this.alive) {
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
