import { forceKillProcess, isProcessGroupAlive } from "../bg-bash.ts";

export type Wire = Record<string, any>; // JSON parsed only at the stdio boundary
export class RpcError extends Error {
	/** The error's `data` as the CLI sent it (Claude Code `errorKind`, Codex `codexErrorInfo` …), read to tell a spent quota apart. */
	constructor(readonly code: number, message: string, readonly data?: unknown) { super(message); }
}
const MAX_LINE = 8 * 1024 * 1024;

/** One NDJSON connection. Request handlers run independently: an adapter may request
 * permission while our session/prompt request is still awaiting its response. */
export class AcpRpc {
	private readonly grouped = process.platform !== "win32";
	private readonly child;
	private sequence = 0;
	private pending = new Map<number, { resolve: (v: Wire) => void; reject: (e: Error) => void; onReply?: () => void }>();
	private tail = Buffer.alloc(0);
	private failure?: Error;
	private closing?: Promise<void>;
	private groupGone = false;
	get dead() { return !!this.failure || this.child.exitCode !== null || !!this.closing; }

	constructor(launch: { command: string; args: string[]; env: Record<string, string> }, cwd: string,
		private notifyHandler: (method: string, params: Wire) => void,
		private requestHandler: (method: string, params: Wire) => Promise<Wire>, private bridgeBearer?: string,
		private readonly setupTimeoutMs = 60_000) {
		this.child = Bun.spawn([launch.command, ...launch.args], {
			windowsHide: true,
			cwd, env: launch.env, detached: this.grouped, stdin: "pipe", stdout: "pipe", stderr: "pipe",
		});
		const drain = Promise.all([this.readLines(), this.readErrors()]).catch(() => {
			this.fail(new Error("invalid ACP stream (malformed or oversized frame)"));
			void this.close();
		});
		void this.child.exited.then(async code => {
			// Descendants can inherit these pipes; don't wait for EOF indefinitely.
			if (this.grouped && isProcessGroupAlive(this.child.pid)) void this.close();
			else this.groupGone = true;
			await Promise.race([drain, Bun.sleep(250)]);
			const tail = redactSecrets(this.redactBridgeBearer(this.tail.toString().trim())).slice(-600);
			this.fail(new Error(`agent process exited (code ${code})${tail ? `: ${tail}` : ""}`));
		});
	}
	private initialized?: Promise<Wire>;
	initialize() {
		return this.initialized ??= this.request("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "pipaya", version: "1" } });
	}
	/** Bind an unused standby process before the first session/new or session/load. */
	attach(notify: typeof this.notifyHandler, request: typeof this.requestHandler, bearer?: string) {
		this.notifyHandler = notify;
		this.requestHandler = request;
		this.bridgeBearer = bearer;
	}
	private redactBridgeBearer(text: string): string {
		return this.bridgeBearer ? text.replaceAll(this.bridgeBearer, "[redacted]") : text;
	}
	/** Redact decoded strings and object keys too, e.g. credential echoes encoded as JSON unicode escapes. */
	private redactFrame(msg: Wire): Wire {
		if (!this.bridgeBearer) return msg;
		const redact = (value: unknown): unknown => {
			if (typeof value === "string") return this.redactBridgeBearer(value);
			if (Array.isArray(value)) return value.map(redact);
			if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, v]) => [this.redactBridgeBearer(key), redact(v)]));
			return value;
		};
		return redact(msg) as Wire;
	}
	private fail(error: Error) {
		this.failure ??= error;
		for (const p of this.pending.values()) p.reject(this.failure);
		this.pending.clear();
	}
	private async readErrors() {
		for await (const chunk of this.child.stderr) {
			const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
			this.tail = Buffer.from(Buffer.concat([this.tail, bytes.subarray(-4096)]).subarray(-4096));
		}
	}
	private async readLines() {
		let parts: Uint8Array[] = [], size = 0;
		for await (const chunk of this.child.stdout) {
			let start = 0;
			while (start < chunk.length) {
				const newline = chunk.indexOf(10, start);
				const part = chunk.subarray(start, newline < 0 ? chunk.length : newline);
				size += part.length;
				if (size > MAX_LINE) throw new Error("frame too large");
				parts.push(part);
				if (newline < 0) break;
				const line = (parts.length === 1 ? Buffer.from(part.buffer, part.byteOffset, part.length) : Buffer.concat(parts, size)).toString().trim();
				if (line) {
					const frame = JSON.parse(line);
					const sensitive = this.bridgeBearer && (line.includes(this.bridgeBearer) || line.includes("\\u"));
					this.dispatch(sensitive ? this.redactFrame(frame) : frame);
				}
				parts = []; size = 0; start = newline + 1;
			}
		}
		if (size) throw new Error("incomplete frame");
	}
	private loading?: { sessionId: string; timer: ReturnType<typeof setTimeout> };
	private dispatch(msg: Wire) {
		if (msg.jsonrpc !== "2.0") throw new Error("invalid frame");
		if (typeof msg.method === "string") {
			if (msg.id === undefined) {
				if (this.loading && msg.method === "session/update" && msg.params?.sessionId === this.loading.sessionId && msg.params.update) this.loading.timer.refresh();
				this.notifyHandler(msg.method, msg.params ?? {});
			}
			else void this.requestHandler(msg.method, msg.params ?? {}).then(
				result => this.send({ id: msg.id, result }),
				e => this.send({ id: msg.id, error: { code: e instanceof RpcError ? e.code : -32603, message: e instanceof RpcError ? e.message : "internal error" } }),
			).catch(() => {});
		} else {
			const p = this.pending.get(msg.id);
			if (!p) return;
			this.pending.delete(msg.id);
			p.onReply?.();
			if (msg.error) p.reject(new RpcError(msg.error.code, redactSecrets(String(msg.error.message)), msg.error.data));
			else p.resolve(msg.result ?? {});
		}
	}
	private async send(frame: Wire) {
		if (this.dead) throw this.failure ?? new Error("ACP connection closed");
		this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
		await this.child.stdin.flush();
	}
	notify(method: string, params: Wire) { return this.send({ method, params }); }
	request(method: string, params: Wire, onReply?: () => void): Promise<Wire> {
		const id = ++this.sequence;
		// A prompt may be waiting for a person or a long-running tool. Only bound setup RPCs;
		// in particular a speculative standby session/list must never kill a claimed chat.
		const setup = method === "initialize" || method === "session/new" || method === "session/load" || method.startsWith("session/set_");
		const timer = setup ? setTimeout(() => {
			if (!this.pending.has(id)) return;
			this.abort(new Error(`agent CLI timed out during ${method}`));
		}, this.setupTimeoutMs) : undefined;
		const reply = new Promise<Wire>((resolve, reject) => {
			this.pending.set(id, { resolve, reject, onReply });
			void this.send({ id, method, params }).catch(e => {
				if (this.failure) { this.pending.delete(id); reject(this.failure); return; }
				// A write to a CLI that just died (EPIPE) fails before its exit is seen: let the exit say why, which rejects
				// every pending request with the exit code and stderr; give up waiting after a second.
				setTimeout(() => { if (this.pending.delete(id)) reject(this.failure ?? e); }, 1000);
			});
		});
		if (!timer) return reply;
		if (method === "session/load") this.loading = { sessionId: params.sessionId, timer };
		return reply.finally(() => {
			clearTimeout(timer);
			if (this.loading?.timer === timer) this.loading = undefined;
		});
	}
	/** Reject outstanding requests immediately; a late reply cannot change the next session. */
	abort(error: Error) {
		this.fail(error);
		void this.close();
	}
	close(): Promise<void> { return this.closing ??= this.terminate(); }
	private async terminate() {
		if (this.groupGone) return; // The OS may since have reassigned this pid.
		if (!this.grouped) forceKillProcess(this.child, false);
		else {
			try { process.kill(-this.child.pid, "SIGTERM"); } catch { /* already exited */ }
			const deadline = Date.now() + 2000;
			while (isProcessGroupAlive(this.child.pid) && Date.now() < deadline) await Bun.sleep(25);
			if (isProcessGroupAlive(this.child.pid)) forceKillProcess(this.child, true);
		}
		await this.child.exited;
	}
}

/**
 * The agent's stderr tail goes into an error message the apps show, so token-like text is masked first: bearer/API
 * keys, `key=value` secrets, JWTs, long hex/base64 runs and query-string credentials.
 */
export function redactSecrets(text: string): string {
	return text
		.replace(/((?:https?|socks5h?):\/\/)[^\s/@]+@/gi, "$1[redacted]@")
		.replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]")
		.replace(/\b((?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|token|secret|password|passwd|authorization|code)["']?\s*[:=]\s*["']?)[^\s"'&,;]{4,}/gi, "$1[redacted]")
		.replace(/\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/g, "[redacted-jwt]")
		.replace(/\b(?:sk|pk|rk|ghp|gho|ghs|github_pat|xox[abprs]|ya29|AIza)[-_A-Za-z0-9.]{12,}/g, "[redacted]")
		.replace(/\b[A-Za-z0-9+/_-]{40,}={0,2}/g, "[redacted]");
}
