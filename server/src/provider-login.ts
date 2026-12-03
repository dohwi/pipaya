import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import type { AuthEvent, AuthPrompt, AuthType, Credential, MutableModels } from "@earendil-works/pi-ai";
import { badRequest, conflict, notFound } from "./errors.ts";
import { parseJson } from "./json-column.ts";

const LOGIN_TIMEOUT_MS = 10 * 60_000;
const FINISHED_KEEP_MS = 60_000;

export type LoginPrompt = { id: number } & (
	| { type: "text" | "secret" | "manual_code"; message: string; placeholder?: string }
	| { type: "select"; message: string; options: { id: string; label: string; description?: string }[] }
);

export interface LoginState {
	id: string;
	providerId: string;
	type: AuthType;
	status: "running" | "done" | "error" | "cancelled";
	/** Everything the flow has announced so far (links to open, device codes, progress), oldest first. */
	events: AuthEvent[];
	/** The question the flow is waiting on, if any. */
	prompt: LoginPrompt | null;
	error?: string;
}

interface Flow extends LoginState {
	abort: AbortController;
	answer?: { id: number; resolve: (v: string) => void; reject: (e: Error) => void };
	nextPromptId: number;
	timer: ReturnType<typeof setTimeout>;
}

/**
 * Runs pi-ai's provider login flows (OAuth, or API-key setup with extra prompts) on the server and
 * lets any client drive them over HTTP: the client polls the state, opens links, and answers prompts.
 * One flow per provider; starting another one cancels the previous.
 */
export class ProviderLogins {
	private flows = new Map<string, Flow>();
	private changing = new Map<string, number>();

	constructor(private models: MutableModels, private onChange: (providerId: string, credential: Credential) => void | Promise<void>, private opts: { agentName?: string; deviceId?: () => string } = {}) {}

	/** Cancel pending login writes and do not start another against the old provider while it is being changed. */
	async whileChanging<T>(providerId: string, change: () => Promise<T>): Promise<T> {
		this.changing.set(providerId, (this.changing.get(providerId) ?? 0) + 1);
		this.cancelProvider(providerId);
		try {
			return await change();
		} finally {
			const left = (this.changing.get(providerId) ?? 1) - 1;
			if (left) this.changing.set(providerId, left);
			else this.changing.delete(providerId);
		}
	}

	close() {
		for (const f of this.flows.values()) if (f.status === "running") this.cancel(f.id);
	}

	private cancelProvider(providerId: string) {
		for (const f of this.flows.values()) if (f.providerId === providerId && f.status === "running") this.cancel(f.id);
	}

	start(providerId: string, type: AuthType): LoginState {
		if (this.changing.has(providerId)) throw conflict("provider credentials are being changed; try again");
		const provider = this.models.getProvider(providerId);
		if (!provider) throw notFound("provider");
		const auth = type === "oauth" ? provider.auth.oauth : provider.auth.apiKey?.login ? provider.auth.apiKey : undefined;
		if (!auth) throw badRequest(type === "oauth" ? "this provider has no OAuth login" : "this provider has no interactive key setup");
		this.cancelProvider(providerId);

		const abort = new AbortController();
		const flow: Flow = {
			id: randomUUID(), providerId, type, status: "running", events: [], prompt: null,
			abort, nextPromptId: 1,
			timer: setTimeout(() => this.cancel(flow.id), LOGIN_TIMEOUT_MS),
		};
		this.flows.set(flow.id, flow);

		const interaction = {
			signal: abort.signal,
			notify: (event: AuthEvent) => {
				if (flow.status !== "running") return;
				flow.events.push(event);
				if (flow.events.length > 50) flow.events.shift();
			},
			prompt: (p: AuthPrompt) => new Promise<string>((resolve, reject) => {
				if (abort.signal.aborted || p.signal?.aborted) return reject(new Error("cancelled"));
				// The SDK uses this answer as a hostname. No enterprise hosts are authorized on this server.
				if (providerId === "github-copilot" && type === "oauth") {
					return p.type === "text" && p.message === "GitHub Enterprise URL/domain (blank for github.com)"
						? resolve("") : reject(new Error("unsupported Copilot login prompt"));
				}
				const id = flow.nextPromptId++;
				const { signal, ...shown } = p;
				flow.prompt = { id, ...shown } as LoginPrompt;
				const settle = () => {
					abort.signal.removeEventListener("abort", onAbort);
					signal?.removeEventListener("abort", onAbort);
					if (flow.answer?.id === id) { flow.answer = undefined; flow.prompt = null; }
				};
				const onAbort = () => { settle(); reject(new Error("cancelled")); };
				abort.signal.addEventListener("abort", onAbort, { once: true });
				signal?.addEventListener("abort", onAbort, { once: true }); // e.g. a manual_code prompt the callback server already answered
				flow.answer = {
					id,
					resolve: (v) => { settle(); resolve(v); },
					reject: (e) => { settle(); reject(e); },
				};
			}),
		};

		void Promise.resolve()
			.then(() => this.models.login(providerId, type, interaction, { agentName: this.opts.agentName, getDeviceId: this.opts.deviceId }))
			.then((credential) => {
				if (flow.status !== "running") return;
				this.finish(flow, "done");
				return this.onChange(providerId, credential);
			})
			.catch((e) => {
				if (flow.status !== "running") return;
				// OAuth SDK exceptions can contain an upstream token response. Never expose or log them.
				flow.error = type === "oauth" ? "subscription sign-in failed; try again" : e instanceof Error ? e.message.slice(0, 500) : "login failed";
				this.finish(flow, "error");
			});
		return this.view(flow);
	}

	get(id: string): LoginState {
		return this.view(this.find(id));
	}

	answer(id: string, promptId: number, value: string): LoginState {
		const flow = this.find(id);
		if (flow.status !== "running" || flow.answer?.id !== promptId) throw conflict("that question is no longer open");
		flow.answer.resolve(value);
		return this.view(flow);
	}

	cancel(id: string): LoginState {
		const flow = this.find(id);
		if (flow.status === "running") this.finish(flow, "cancelled");
		return this.view(flow);
	}

	private finish(flow: Flow, status: Exclude<LoginState["status"], "running">) {
		flow.status = status;
		if (status !== "done") flow.abort.abort();
		clearTimeout(flow.timer);
		flow.prompt = null;
		flow.answer = undefined;
		setTimeout(() => this.flows.delete(flow.id), FINISHED_KEEP_MS).unref?.();
	}

	private find(id: string): Flow {
		const flow = this.flows.get(id);
		if (!flow) throw notFound("login");
		return flow;
	}

	private view(f: Flow): LoginState {
		return { id: f.id, providerId: f.providerId, type: f.type, status: f.status, events: [...f.events], prompt: f.prompt, ...(f.error ? { error: f.error } : {}) };
	}
}

/** The stable ID of this server installation, created on first use (some providers want one at login). */
export function deviceId(db: Database): string {
	const row = db.query("SELECT data FROM settings WHERE key = 'device_id'").get() as { data: string } | null;
	const saved = row ? parseJson<unknown>(row.data, null) : null;
	if (typeof saved === "string" && saved) return saved;
	const id = randomUUID();
	db.query("INSERT INTO settings (key, data) VALUES ('device_id', $data) ON CONFLICT(key) DO UPDATE SET data = $data").run({ data: JSON.stringify(id) }); // also replaces a damaged value
	return id;
}
