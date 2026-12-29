import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Type from "typebox";
import { forceKillProcess } from "../bg-bash.ts";
import { badRequest, conflict, notFound } from "../errors.ts";
import { codexLogin } from "./codex-login.ts";
import { copilotLogin } from "./copilot-login.ts";
import type { AcpAgentKind } from "./profiles.ts";

/**
 * Logging a profile in from the apps: the server runs the official CLI's own login command in the profile's folder and
 * relays the sign-in challenge. Device logins use structured replies; pasted-code logins use terminal streams.
 * The CLI owns the credential exchange and storage.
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
	needsPlaintext?: boolean;
	canAllowFallback?: boolean;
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
	needsPlaintext: Type.Optional(Type.Boolean()),
	canAllowFallback: Type.Optional(Type.Boolean()),
});

interface Flow extends AcpLoginState {
	privateFolder?: () => boolean;
	fallbackAllowed?: boolean;
	decide?: (allow: boolean) => void;
	proc: ReturnType<typeof Bun.spawn>;
	timer: ReturnType<typeof setTimeout>;
	deadline: number;
	/** A code was pasted: a failure after it is most likely about that code. */
	answered: boolean;
	stream: { stdout: string; stderr: string };
}

const LOGIN_TIMEOUT_MS = 5 * 60_000;
const LOGIN_TIMEOUT_ERROR = "the sign-in took too long; start it again";
const FINISHED_KEEP_MS = 2 * 60_000;
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007/g;
export const LOGIN_MARK = ".pipaya-login";

export class AcpLogins {
	private flows = new Map<string, Flow>();
	private directories = new Set<string>();

	constructor(
		private onDone: (profileId: string, status: AcpLoginState["status"], ownerHandle?: string) => void = () => {},
		private now: () => number = () => performance.now(),
	) {}

	start(profileId: string, agent: AcpAgentKind, configDir: string, cmd: AcpLoginCommand, managed = false): AcpLoginState {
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
		const privateFolder = () => {
			if (!managed || folderIdentity() !== binding) return false;
			const dir = lstatSync(configDir, { throwIfNoEntry: false });
			if (!dir?.isDirectory() || (process.platform !== "win32" && (dir.mode & 0o077 || dir.uid !== process.getuid?.()))) return false;
			return ["settings.json", "config.json"].every(name => {
				const file = lstatSync(join(configDir, name), { throwIfNoEntry: false });
				return !file || (file.isFile() && file.nlink === 1);
			});
		};
		const proc = Bun.spawn([cmd.command, ...cmd.args], { windowsHide: true, cwd: configDir, env: cmd.env, stdin: "pipe", stdout: "pipe", stderr: "pipe", detached: process.platform !== "win32" });
		const deviceAuth = agent === "codex" || agent === "copilot";
		const flow: Flow = {
			id: randomUUID(), profileId, status: "running", needsCode: !deviceAuth, output: [], proc, stream: { stdout: "", stderr: "" },
			deadline: this.now() + LOGIN_TIMEOUT_MS, answered: false,
			timer: setTimeout(() => this.finish(flow, "error", LOGIN_TIMEOUT_ERROR), LOGIN_TIMEOUT_MS).unref(),
		};
		if (agent === "copilot" && managed) flow.privateFolder = privateFolder;
		this.flows.set(flow.id, flow);
		this.directories.add(binding);
		const read = async (name: "stdout" | "stderr") => {
			const dec = new TextDecoder();
			for await (const chunk of proc[name] as ReadableStream<Uint8Array>) this.take(flow, name, dec.decode(chunk, { stream: true }));
		};
		const run = async () => {
			try {
				let code = 0;
				let ownerHandle: string | undefined;
				if (deviceAuth) {
					void proc.stderr.pipeTo(new WritableStream()).catch(() => {});
					// A pending storage choice has no active reader to observe EOF.
					void proc.exited.then(() => {
						if (flow.decide) this.finish(flow, "error", "Copilot closed the sign-in; try again");
					});
					const ui = {
						displayHint: (handle: string) => { ownerHandle = handle; },
						running: () => this.running(flow),
						challenge: (url: string, userCode: string) => {
							Object.assign(flow, { url, userCode });
							if (flow.privateFolder?.()) flow.canAllowFallback = true;
						},
						consent: () => new Promise<boolean>(resolve => {
							delete flow.url;
							delete flow.userCode;
							delete flow.canAllowFallback;
							if (proc.exitCode !== null || proc.signalCode || !privateFolder()) return resolve(false);
							if (flow.fallbackAllowed) return resolve(this.running(flow));
							flow.needsPlaintext = true;
							flow.decide = allow => {
								try { resolve(allow && privateFolder()); } catch { resolve(false); }
							};
						}),
					};
					const login = agent === "codex" ? codexLogin : copilotLogin;
					const error = await login(proc.stdin, proc.stdout, ui);
					if (!proc.stdout.locked) void proc.stdout.pipeTo(new WritableStream()).catch(() => {});
					if (error) return this.finish(flow, "error", error);
					if (!this.running(flow)) return;
					delete flow.url;
					delete flow.userCode;
					// Give the CLI a bounded chance to flush credentials and release the profile before publishing it.
					const stop = setTimeout(() => this.finish(flow, "error", "the sign-in command did not shut down"), 5000);
					try {
						await proc.stdin.end();
						code = await proc.exited;
					} finally { clearTimeout(stop); }
				} else {
					const drained = Promise.all([read("stdout"), read("stderr")]).catch(() => {});
					code = await proc.exited;
					if (!this.running(flow)) return;
					await Promise.race([drained, Bun.sleep(50)]);
				}
				if (!this.running(flow)) return;
				if (folderIdentity() !== binding) {
					this.finish(flow, "error", "the sign-in folder changed; start it again");
				} else if (code === 0) {
					try {
						// Presence is enough; never overwrite an existing file in a profile folder.
						writeFileSync(join(configDir, LOGIN_MARK), `${new Date().toISOString()}\n`, { mode: 0o600, flag: "wx" });
					} catch { /* status still comes from the CLI */ }
					this.finish(flow, "done", undefined, ownerHandle);
				} else this.finish(flow, "error", flow.answered
					? "the sign-in failed after the code was entered (it may be wrong or expired); start it again and paste the new code"
					: `the sign-in command ended before it was finished (${proc.signalCode ?? `exit code ${code}`}); start it again`);
			} catch {
				this.finish(flow, "error", agent === "codex" ? "Codex device sign-in failed; update Codex CLI and try again" : agent === "copilot" ? "Copilot sign-in failed; check GitHub authorization and update Copilot CLI" : "the sign-in command could not run; start it again");
			} finally { await proc.exited; this.directories.delete(binding); }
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

	/** The owner chose to open GitHub with file fallback for this device challenge only. */
	allowFallback(id: string): AcpLoginState {
		const f = this.flow(id);
		if (!this.running(f) || !f.url || !f.userCode || !f.canAllowFallback || !f.privateFolder?.()) {
			throw conflict("no eligible Copilot device challenge");
		}
		delete f.canAllowFallback;
		f.fallbackAllowed = true;
		return this.view(f);
	}

	consent(id: string): AcpLoginState {
		const f = this.flow(id);
		if (!this.running(f) || !f.decide) throw conflict("this login is not waiting for storage consent");
		const decide = f.decide;
		delete f.decide;
		delete f.needsPlaintext;
		decide(true);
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
		if (!this.running(flow) || !flow.needsCode || flow.url) return;
		const text = (flow.stream[name] + chunk).slice(-16_000);
		flow.stream[name] = text;
		const plain = text.replace(ANSI, "");
		// Wait for a delimiter: a stream chunk can end in the middle of a challenge URL.
		flow.url ??= plain.match(/https:\/\/[^\s"'<>]+(?=[\s"'<>])/)?.[0];
		if (flow.url) flow.stream = { stdout: "", stderr: "" };
	}

	private finish(flow: Flow, status: Exclude<AcpLoginState["status"], "running">, error?: string, ownerHandle?: string) {
		if (flow.status !== "running") return;
		flow.status = status;
		delete flow.canAllowFallback;
		delete flow.fallbackAllowed;
		delete flow.privateFolder;
		flow.decide?.(false);
		delete flow.decide;
		delete flow.needsPlaintext;
		// Only a live request needs the link and device code. Do not retain them in terminal snapshots.
		if (error) flow.error = error;
		delete flow.url;
		delete flow.userCode;
		flow.needsCode = false;
		flow.stream = { stdout: "", stderr: "" };
		clearTimeout(flow.timer);
		forceKillProcess(flow.proc, process.platform !== "win32");
		setTimeout(() => this.flows.delete(flow.id), FINISHED_KEEP_MS).unref?.();
		this.onDone(flow.profileId, status, ownerHandle);
	}
}

/** The active sign-in link stays whole so it works; never return raw provider diagnostics. */
const view = (f: Flow): AcpLoginState => ({
	id: f.id, profileId: f.profileId, status: f.status, needsCode: f.needsCode, output: [],
	...(f.url && f.canAllowFallback ? { canAllowFallback: true } : {}),
	...(f.needsPlaintext ? { needsPlaintext: true } : {}),
	...(f.url ? { url: f.url } : {}), ...(f.userCode ? { userCode: f.userCode } : {}), ...(f.error ? { error: f.error } : {}),
});
