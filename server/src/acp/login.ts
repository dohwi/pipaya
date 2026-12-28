import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Type from "typebox";
import { forceKillProcess } from "../bg-bash.ts";
import { badRequest, conflict, notFound } from "../errors.ts";
import type { AcpAgentKind } from "./profiles.ts";

/**
 * Logging a profile in from the apps: the server runs the official CLI's own login command in the profile's folder and
 * the apps show what it prints (the sign-in link, a device code) and hand back what it asks for (the code the sign-in
 * page shows). pipaya never sees the account's tokens: the CLI writes them into its own folder, as in a terminal.
 */

export interface AcpLoginCommand { command: string; args: string[]; env: Record<string, string> }

export interface AcpLoginState {
	id: string;
	profileId: string;
	status: "running" | "done" | "error" | "cancelled";
	/** The sign-in page to open (https only). */
	url?: string;
	/** A device code to type on the sign-in page (Codex or Copilot). */
	userCode?: string;
	/** The CLI waits for the code the sign-in page shows, pasted back here. */
	needsCode: boolean;
	/** Remaining time for this challenge, capped by pipaya (the provider may expire it sooner). */
	expiresInMs?: number;
	/** Kept for older clients; raw CLI diagnostics are not sent. */
	output: string[];
	error?: string;
	canRetryPlaintext?: boolean;
}

export const AcpLoginStateSchema = Type.Object({
	id: Type.String(),
	profileId: Type.String(),
	status: Type.Union([Type.Literal("running"), Type.Literal("done"), Type.Literal("error"), Type.Literal("cancelled")]),
	url: Type.Optional(Type.String({ description: "The sign-in page to open" })),
	userCode: Type.Optional(Type.String({ description: "Device code to enter on the sign-in page" })),
	needsCode: Type.Boolean({ description: "Paste the code the sign-in page shows via POST /acp/logins/:id/answer" }),
	expiresInMs: Type.Optional(Type.Number()),
	output: Type.Array(Type.String()),
	error: Type.Optional(Type.String()),
	canRetryPlaintext: Type.Optional(Type.Boolean()),
});

interface Flow extends AcpLoginState {
	proc: ReturnType<typeof Bun.spawn>;
	timer: ReturnType<typeof setTimeout>;
	deadline: number;
	deviceAuth: "codex" | "copilot" | undefined;
	/** A code was pasted: a failure after it is most likely about that code. */
	answered: boolean;
	stream: { stdout: string; stderr: string };
}

const LOGIN_TIMEOUT_MS = 5 * 60_000;
const LOGIN_TIMEOUT_ERROR = "the sign-in took too long; start it again";
const FINISHED_KEEP_MS = 2 * 60_000;
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007/g;
/** A device code as Codex prints it: `ABCD-EFGHI`. */
const DEVICE_CODE = /\b[A-Z0-9]{4}-[A-Z0-9]{4,6}(?=[^A-Z0-9-])/;
/** The marker a finished in-app login leaves in the profile's folder (Antigravity and Copilot have no status command). */
export const LOGIN_MARK = ".pipaya-login";

export class AcpLogins {
	private flows = new Map<string, Flow>();
	private directories = new Set<string>();

	constructor(
		private onDone: (profileId: string, status: AcpLoginState["status"]) => void = () => {},
		private now: () => number = () => performance.now(),
	) {}

	start(profileId: string, agent: AcpAgentKind, configDir: string, cmd: AcpLoginCommand, plaintext = false): AcpLoginState {
		const existing = this.active(profileId);
		if (existing) return existing;
		mkdirSync(configDir, { recursive: true, mode: 0o700 });
		const folderIdentity = () => {
			try {
				const dir = statSync(configDir, { bigint: true });
				return `${dir.dev}:${dir.ino}`;
			} catch { return undefined; }
		};
		const binding = folderIdentity();
		if (!binding) throw badRequest("the sign-in folder is not available");
		if (this.directories.has(binding)) throw conflict("a sign-in is already using this folder; try again shortly");
		// its own process group: the Claude adapter starts the CLI as a child, which must end with it (cancel, timeout)
		// Only the owner can opt a managed Copilot profile into the CLI's persistent file store.
		let configure = plaintext;
		if (plaintext) {
			const dir = lstatSync(configDir);
			if (agent !== "copilot" || !dir.isDirectory() || (process.platform !== "win32" && (dir.mode & 0o077 || dir.uid !== process.getuid?.()))) {
				throw badRequest("file storage requires a private Copilot profile directory");
			}
			// New profiles need only the documented user setting. Older CLIs may support
			// settings.json but not the config subcommand. Never read or replace an existing file.
			const settings = join(configDir, "settings.json");
			try {
				writeFileSync(settings, '{"storeTokenPlaintext":true}\n', { flag: "wx", mode: 0o600 });
				configure = false;
			} catch (error) {
				const file = (error as NodeJS.ErrnoException).code === "EEXIST" && lstatSync(settings, { throwIfNoEntry: false });
				if (!file || !file.isFile() || file.nlink !== 1) throw badRequest("Copilot needs a writable profile and a regular settings.json file");
			}
			if (folderIdentity() !== binding) throw conflict("the sign-in folder changed; start it again");
		}
		const launch = (args: string[]) => Bun.spawn([cmd.command, ...args], { windowsHide: true, cwd: configDir, env: cmd.env, stdin: "pipe", stdout: "pipe", stderr: "pipe", detached: process.platform !== "win32" });
		let proc = launch(configure ? ["config", "storeTokenPlaintext", "true"] : cmd.args);
		const deviceAuth = agent === "codex" || agent === "copilot" ? agent : undefined;
		const flow: Flow = {
			id: randomUUID(), profileId, status: "running", needsCode: !deviceAuth, output: [], proc, stream: { stdout: "", stderr: "" },
			deadline: this.now() + LOGIN_TIMEOUT_MS, deviceAuth, answered: false,
			timer: setTimeout(() => this.finish(flow, "error", LOGIN_TIMEOUT_ERROR), LOGIN_TIMEOUT_MS).unref(),
		};
		this.flows.set(flow.id, flow);
		this.directories.add(binding);
		const read = async (name: "stdout" | "stderr") => {
			const dec = new TextDecoder();
			for await (const chunk of proc[name] as ReadableStream<Uint8Array>) this.take(flow, name, dec.decode(chunk, { stream: true }));
		};
		// Reserve the folder and track cancellation across both commands. Never parse config output as a challenge.
		const run = async () => {
			try {
				if (configure) {
					void proc.stdout.pipeTo(new WritableStream()).catch(() => {});
					void proc.stderr.pipeTo(new WritableStream()).catch(() => {});
					const configured = await proc.exited;
					if (!this.running(flow)) return;
					if (configured !== 0 || folderIdentity() !== binding) {
						this.finish(flow, "error", "Copilot could not update the existing settings.json; check write access and update Copilot CLI");
						return;
					}
					flow.proc = proc = launch(cmd.args);
				}
				void Promise.all([read("stdout"), read("stderr")]).catch(() => {});
				const code = await proc.exited;
				if (!this.running(flow)) return;
				// Let the stream readers receive the trailing output before finishing a live challenge.
				await Bun.sleep(50);
				if (!this.running(flow)) return;
				if (folderIdentity() !== binding) {
					this.finish(flow, "error", "the sign-in folder changed; start it again");
				} else if (code === 0) {
					try {
						// Presence is enough; never overwrite an existing file in a profile folder.
						writeFileSync(join(configDir, LOGIN_MARK), `${new Date().toISOString()}\n`, { mode: 0o600, flag: "wx" });
					} catch { /* status still comes from the CLI */ }
					this.finish(flow, "done");
				} else if (!plaintext && agent === "copilot" && code === 1 && flow.userCode) {
					flow.canRetryPlaintext = true;
					this.finish(flow, "error", "Copilot sign-in failed. Check GitHub authorization and unlock the server credential store before retrying.");
				} else this.finish(flow, "error", flow.answered
					? "the sign-in failed after the code was entered (it may be wrong or expired); start it again and paste the new code"
					: `the sign-in command ended before it was finished (${proc.signalCode ?? `exit code ${code}`}); start it again`);
			} catch {
				this.finish(flow, "error", "the sign-in command could not run; start it again");
			} finally { this.directories.delete(binding); }
		};
		void run();
		return this.view(flow);
	}

	get(id: string): AcpLoginState {
		const f = this.flow(id);
		return this.view(f);
	}

	/** The running login of a profile, if any (the apps resume it after a reload). */
	active(profileId: string): AcpLoginState | undefined {
		for (const f of this.flows.values()) if (f.profileId === profileId && this.running(f)) return this.view(f);
		return undefined;
	}

	answer(id: string, code: string): AcpLoginState {
		const f = this.flow(id);
		if (!this.running(f)) throw conflict("this login has ended");
		if (!f.needsCode) throw conflict("this login is not waiting for a pasted code");
		const value = code.trim();
		if (!value || /[\r\n]/.test(value) || value.length > 4000) throw badRequest("paste the code the sign-in page shows");
		const stdin = f.proc.stdin as import("bun").FileSink;
		f.needsCode = false;
		f.answered = true;
		delete f.url;
		try {
			stdin.write(`${value}\n`);
			void Promise.resolve(stdin.flush()).catch(() => this.finish(f, "error", "the sign-in could not accept the code"));
		} catch {
			this.finish(f, "error", "the sign-in could not accept the code");
		}
		return this.view(f);
	}

	cancel(id: string): AcpLoginState {
		const f = this.flow(id);
		if (this.running(f)) this.finish(f, "cancelled");
		return this.view(f);
	}

	/** Deleted or rebound profiles must never advertise (or accept answers for) their old login. */
	invalidate(profileId: string): void {
		for (const f of this.flows.values()) {
			if (f.profileId !== profileId) continue;
			this.flows.delete(f.id);
			this.finish(f, "cancelled");
		}
	}

	close(): void {
		for (const f of this.flows.values()) this.finish(f, "cancelled");
		this.flows.clear();
	}

	private flow(id: string): Flow {
		const f = this.flows.get(id);
		if (!f) throw notFound("login");
		this.running(f);
		return f;
	}

	private running(f: Flow): boolean {
		if (f.status === "running" && this.now() >= f.deadline) this.finish(f, "error", LOGIN_TIMEOUT_ERROR);
		return f.status === "running";
	}

	private view(f: Flow): AcpLoginState {
		return { ...view(f), ...(f.status === "running" ? { expiresInMs: Math.max(0, f.deadline - this.now()) } : {}) };
	}

	private take(flow: Flow, name: "stdout" | "stderr", chunk: string) {
		if (!this.running(flow) || (flow.deviceAuth ? !!(flow.url && flow.userCode) : !flow.needsCode || !!flow.url)) return;
		const text = (flow.stream[name] + chunk).slice(-16_000);
		flow.stream[name] = text;
		const plain = text.replace(ANSI, "");
		// Wait for a delimiter: a stream chunk can end in the middle of a challenge URL or device code.
		if (flow.deviceAuth === "copilot") {
			// The device code may precede the URL, even on the other stream. Never take a code from a URL.
			const streams = Object.values(flow.stream).map((s) => s.replace(ANSI, ""));
			for (const clean of streams) flow.url ??= clean.match(/(?:^|[\s("'<>])(https:\/\/github\.com\/login\/device)(?=[\s)"'<>.,])/)?.[1];
			if (!flow.url) return;
			for (const clean of streams) {
				flow.userCode ??= clean.replace(/https?:\/\/\S+/g, "").match(/\b[A-Z0-9]{4}-[A-Z0-9]{4}(?=[^A-Za-z0-9-])/)?.[0];
			}
			if (flow.userCode) flow.stream = { stdout: "", stderr: "" };
			return;
		}
		flow.url ??= plain.match(/https:\/\/[^\s"'<>]+(?=[\s"'<>])/)?.[0];
		if (flow.deviceAuth && flow.url) {
			const start = plain.indexOf(flow.url);
			const after = start >= 0 ? plain.slice(start + flow.url.length) : plain;
			flow.userCode ??= after.match(DEVICE_CODE)?.[0];
		}
		if (flow.url && (!flow.deviceAuth || flow.userCode)) flow.stream = { stdout: "", stderr: "" };
	}

	private finish(flow: Flow, status: Exclude<AcpLoginState["status"], "running">, error?: string) {
		if (flow.status !== "running") return;
		flow.status = status;
		// Only a live request needs the link and device code. Do not retain them in terminal snapshots.
		if (error) flow.error = error;
		delete flow.url;
		delete flow.userCode;
		flow.needsCode = false;
		flow.stream = { stdout: "", stderr: "" };
		clearTimeout(flow.timer);
		forceKillProcess(flow.proc, process.platform !== "win32");
		setTimeout(() => this.flows.delete(flow.id), FINISHED_KEEP_MS).unref?.();
		this.onDone(flow.profileId, status);
	}
}

/** The active sign-in link stays whole so it works; never return raw provider diagnostics. */
const view = (f: Flow): AcpLoginState => ({
	id: f.id, profileId: f.profileId, status: f.status, needsCode: f.needsCode, output: [],
	...(f.canRetryPlaintext ? { canRetryPlaintext: true } : {}),
	...(f.url ? { url: f.url } : {}), ...(f.userCode ? { userCode: f.userCode } : {}), ...(f.error ? { error: f.error } : {}),
});
