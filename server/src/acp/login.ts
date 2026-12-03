import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Type from "typebox";
import { forceKillProcess } from "../bg-bash.ts";
import { badRequest, conflict, notFound } from "../errors.ts";
import type { AcpAgentKind } from "./profiles.ts";
import { redactSecrets } from "./rpc.ts";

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
	/** A device code to type on the sign-in page (Codex). */
	userCode?: string;
	/** The CLI waits for the code the sign-in page shows, pasted back here. */
	needsCode: boolean;
	/** The last lines the CLI printed, for when something goes wrong. */
	output: string[];
	error?: string;
}

export const AcpLoginStateSchema = Type.Object({
	id: Type.String(),
	profileId: Type.String(),
	status: Type.Union([Type.Literal("running"), Type.Literal("done"), Type.Literal("error"), Type.Literal("cancelled")]),
	url: Type.Optional(Type.String({ description: "The sign-in page to open" })),
	userCode: Type.Optional(Type.String({ description: "Device code to enter on the sign-in page" })),
	needsCode: Type.Boolean({ description: "Paste the code the sign-in page shows via POST /acp/logins/:id/answer" }),
	output: Type.Array(Type.String()),
	error: Type.Optional(Type.String()),
});

interface Flow extends AcpLoginState {
	proc: ReturnType<typeof Bun.spawn>;
	timer: ReturnType<typeof setTimeout>;
	text: string;
}

const LOGIN_TIMEOUT_MS = 15 * 60_000;
const FINISHED_KEEP_MS = 2 * 60_000;
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007/g;
/** A device code as Codex prints it: `ABCD-EFGHI`. */
const DEVICE_CODE = /\b[A-Z0-9]{4}-[A-Z0-9]{4,6}\b/;
/** The marker a finished in-app login leaves in the profile's folder (Antigravity has no status command). */
export const LOGIN_MARK = ".pipaya-login";

export class AcpLogins {
	private flows = new Map<string, Flow>();

	constructor(private onDone: (profileId: string, status: AcpLoginState["status"]) => void = () => {}) {}

	start(profileId: string, agent: AcpAgentKind, configDir: string, cmd: AcpLoginCommand): AcpLoginState {
		for (const f of this.flows.values()) if (f.profileId === profileId && f.status === "running") this.cancel(f.id);
		if (!existsSync(configDir)) mkdirSync(configDir, { recursive: true, mode: 0o700 });
		// its own process group: the Claude adapter starts the CLI as a child, which must end with it (cancel, timeout)
		const proc = Bun.spawn([cmd.command, ...cmd.args], { cwd: configDir, env: cmd.env, stdin: "pipe", stdout: "pipe", stderr: "pipe", detached: process.platform !== "win32" });
		const flow: Flow = {
			id: randomUUID(), profileId, status: "running", needsCode: agent !== "codex", output: [], proc, text: "",
			timer: setTimeout(() => this.finish(flow, "error", "the sign-in took too long; start it again"), LOGIN_TIMEOUT_MS),
		};
		this.flows.set(flow.id, flow);
		const read = async (stream: ReadableStream<Uint8Array>) => {
			const dec = new TextDecoder();
			for await (const chunk of stream) this.take(flow, dec.decode(chunk, { stream: true }));
		};
		void Promise.all([read(proc.stdout as ReadableStream<Uint8Array>), read(proc.stderr as ReadableStream<Uint8Array>)]).catch(() => {});
		void proc.exited.then(async (code) => {
			await Bun.sleep(50);
			if (flow.status !== "running") return;
			if (code === 0) {
				try { writeFileSync(join(configDir, LOGIN_MARK), `${new Date().toISOString()}\n`, { mode: 0o600 }); } catch { /* status still comes from the CLI */ }
				this.finish(flow, "done");
			} else this.finish(flow, "error", lastLine(flow.output) ?? `the login command exited with code ${code}`);
		});
		return view(flow);
	}

	get(id: string): AcpLoginState {
		const f = this.flows.get(id);
		if (!f) throw notFound("login");
		return view(f);
	}

	/** The running login of a profile, if any (the apps resume it after a reload). */
	active(profileId: string): AcpLoginState | undefined {
		for (const f of this.flows.values()) if (f.profileId === profileId && f.status === "running") return view(f);
		return undefined;
	}

	answer(id: string, code: string): AcpLoginState {
		const f = this.flows.get(id);
		if (!f) throw notFound("login");
		if (f.status !== "running") throw conflict("this login has ended");
		const value = code.trim();
		if (!value || /[\r\n]/.test(value) || value.length > 4000) throw badRequest("paste the code the sign-in page shows");
		const stdin = f.proc.stdin as import("bun").FileSink;
		stdin.write(`${value}\n`);
		void stdin.flush();
		return view(f);
	}

	cancel(id: string): AcpLoginState {
		const f = this.flows.get(id);
		if (!f) throw notFound("login");
		if (f.status === "running") this.finish(f, "cancelled");
		return view(f);
	}

	close(): void {
		for (const f of this.flows.values()) if (f.status === "running") this.finish(f, "cancelled");
	}

	private take(flow: Flow, chunk: string) {
		flow.text = (flow.text + chunk.replace(ANSI, "")).slice(-16_000);
		flow.output = flow.text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-8);
		if (!flow.url) {
			const url = flow.text.match(/https:\/\/[^\s"'<>]+/)?.[0];
			if (url) flow.url = url;
		}
		if (!flow.userCode && !flow.needsCode) {
			const after = flow.url ? flow.text.slice(flow.text.indexOf(flow.url) + flow.url.length) : flow.text;
			const code = after.match(DEVICE_CODE)?.[0];
			if (code) flow.userCode = code;
		}
	}

	private finish(flow: Flow, status: Exclude<AcpLoginState["status"], "running">, error?: string) {
		if (flow.status !== "running") return;
		flow.status = status;
		if (error) flow.error = error;
		clearTimeout(flow.timer);
		if (process.platform !== "win32") try { process.kill(-flow.proc.pid, "SIGTERM"); } catch { /* group gone */ }
		else forceKillProcess(flow.proc, false);
		if (flow.proc.exitCode === null) try { flow.proc.kill(); } catch { /* gone */ }
		setTimeout(() => this.flows.delete(flow.id), FINISHED_KEEP_MS).unref?.();
		this.onDone(flow.profileId, status);
	}
}

/** What the CLI printed goes to the apps masked (a CLI may echo a token); the sign-in link stays whole, it must work. */
const view = (f: Flow): AcpLoginState => ({
	id: f.id, profileId: f.profileId, status: f.status, needsCode: f.needsCode, output: f.output.map(redactSecrets),
	...(f.url ? { url: f.url } : {}), ...(f.userCode ? { userCode: f.userCode } : {}), ...(f.error ? { error: redactSecrets(f.error) } : {}),
});

const lastLine = (lines: string[]) => lines.filter((l) => !/^https:\/\//.test(l)).at(-1);
