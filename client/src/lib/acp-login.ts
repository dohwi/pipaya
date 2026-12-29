import { ApiError } from "./api";
import type { AcpLoginState } from "./types";

interface LoginApi {
	startAcpLogin(profileId: string): Promise<AcpLoginState>;
	consentAcpLogin(id: string, action?: "consent" | "allow-fallback"): Promise<AcpLoginState>;
	acpLogin(id: string, signal: AbortSignal): Promise<AcpLoginState>;
	answerAcpLogin(id: string, code: string): Promise<AcpLoginState>;
	cancelAcpLogin(id: string): Promise<AcpLoginState>;
}

export interface LoginView {
	state?: AcpLoginState;
	pending: boolean;
	answered?: boolean;
}

interface Watch extends LoginView {
	id?: string;
	deadline: number;
	timer?: ReturnType<typeof setTimeout>;
	expiry?: ReturnType<typeof setTimeout>;
	replacement?: string;
	advertised?: boolean;
	hidden?: boolean;
	poll?: AbortController;
}

const MAX_MS = 5 * 60_000;

/** One mounted pane's watches, bound to one server. The server, not browser storage, remembers live requests. */
export class AcpLoginWatches {
	private watches = new Map<string, Watch>();
	private closed = false;
	private installs = new Map<string, string>();

	constructor(
		private api: LoginApi,
		private update: (profile: string, view: LoginView | null) => void,
		private done: (state: AcpLoginState) => void,
		private error: (error: unknown) => void,
		private now = () => performance.now(),
		private interval = 1500,
	) {}

	/** Only an explicit add or install in this pane can chain installation to sign-in. */
	afterInstall(id: string, agent: string) {
		if (!this.closed) this.installs.set(id, agent);
	}

	sync(profiles: readonly { id: string; agent: string; enabled: boolean; setup: {
		login?: string; installed: boolean; installing: boolean; pending?: boolean; manual?: boolean; installError?: string;
	} }[]) {
		if (this.closed) return;
		const live = new Set(profiles.map((p) => p.id));
		for (const [id, w] of this.watches) if (!live.has(id)) this.drop(id, w);
		for (const [id, agent] of this.installs) {
			const p = profiles.find((v) => v.id === id);
			const setup = p?.setup;
			const requested = p?.agent === agent && p.enabled && setup?.pending && !setup.login && !setup.manual && !setup.installError;
			if (requested && setup.installing) continue;
			this.installs.delete(id);
			if (requested && setup.installed) void this.start(id);
		}
		for (const { id, setup: { login } } of profiles) {
			const w = this.watches.get(id);
			if (w?.id && w.id === login) w.advertised = true;
			if (w?.advertised && w.state?.status === "running" && !login) {
				// The list no longer advertises this challenge. Hide it now and fetch the final status separately.
				w.hidden = true;
				this.emit(id, w);
				if (!w.pending && !w.poll) {
					clearTimeout(w.timer);
					void this.read(id, w, w.id!);
				}
			}
			if (w?.pending) {
				// A response to our POST may still be on its way; reconcile with its id once it arrives.
				w.replacement = login === w.id ? undefined : login;
				continue;
			}
			if (login && login !== w?.id) this.watch(id, login);
		}
	}

	async start(profile: string) {
		if (this.closed) return;
		this.installs.delete(profile);
		const prior = this.watches.get(profile);
		if (prior?.pending || prior?.state?.status === "running" || (prior?.id && !prior.state)) return;
		const w = this.watch(profile);
		await this.act(profile, w, () => this.api.startAcpLogin(profile));
	}

	/** Only the explicit Open GitHub action, never a restored watch or a polling response. */
	async allowFallback(profile: string, id: string) {
		const w = this.watches.get(profile);
		if (!w || w.hidden || id !== w.id || w.state?.status !== "running" || !w.state.canAllowFallback || !w.state.userCode || !w.state.url) return;
		await this.act(profile, w, () => this.api.consentAcpLogin(id, "allow-fallback"));
	}

	async consent(profile: string, id: string) {
		const w = this.watches.get(profile);
		if (!w || w.hidden || id !== w.id || !w.state?.needsPlaintext) return;
		await this.act(profile, w, () => this.api.consentAcpLogin(id));
	}

	async answer(profile: string, code: string) {
		const w = this.watches.get(profile);
		if (w?.hidden || !w?.id || !w.state?.needsCode || !code.trim()) return;
		const id = w.id;
		await this.act(profile, w, () => this.api.answerAcpLogin(id, code.trim()));
	}

	async cancel(profile: string) {
		const w = this.watches.get(profile);
		if (!w?.id || w.state?.status !== "running") return;
		const id = w.id;
		await this.act(profile, w, () => this.api.cancelAcpLogin(id));
	}

	/** Recheck immediately on foregrounding; browser background timers can be throttled. */
	refresh() {
		for (const [profile, w] of this.watches) {
			if (!w.id || (w.state && w.state.status !== "running")) continue;
			this.armExpiry(profile, w);
			if (this.now() < w.deadline && !w.pending && !w.poll) {
				clearTimeout(w.timer);
				void this.read(profile, w, w.id);
			}
		}
	}

	close() {
		this.closed = true;
		this.installs.clear();
		for (const w of this.watches.values()) this.stop(w);
		this.watches.clear();
	}

	private watch(profile: string, id?: string): Watch {
		const prior = this.watches.get(profile);
		if (prior) this.stop(prior);
		const w: Watch = { id, advertised: !!id, pending: false, deadline: this.now() + MAX_MS };
		this.watches.set(profile, w);
		if (id) {
			this.armExpiry(profile, w);
			this.emit(profile, w);
			void this.read(profile, w, id);
		}
		return w;
	}

	private stopPoll(w: Watch) {
		clearTimeout(w.timer);
		w.poll?.abort();
		w.poll = undefined;
	}

	private stop(w: Watch) {
		this.stopPoll(w);
		clearTimeout(w.expiry);
	}

	private drop(profile: string, w: Watch) {
		this.stop(w);
		this.watches.delete(profile);
		this.update(profile, null);
	}

	private emit(profile: string, w: Watch) {
		const state = w.hidden && w.state?.status === "running" ? undefined : w.state;
		this.update(profile, { state, answered: w.answered, pending: w.pending || Boolean(w.id && !state) });
	}

	private accept(profile: string, w: Watch, state: AcpLoginState, askedAt: number) {
		if (state.profileId !== profile || (w.id && w.id !== state.id)) return false;
		w.id = state.id;
		if (state.expiresInMs !== undefined) w.deadline = Math.min(w.deadline, askedAt + state.expiresInMs);
		w.answered = state.status === "running" && !state.needsCode && Boolean(w.answered || w.state?.needsCode);
		w.state = state;
		if (state.status !== "running") {
			clearTimeout(w.expiry);
			this.done(state);
		} else this.armExpiry(profile, w);
		return true;
	}

	private armExpiry(profile: string, w: Watch) {
		clearTimeout(w.expiry);
		const expire = () => {
			if (!w.id || (w.state && w.state.status !== "running")) return;
			this.stopPoll(w);
			w.state = { id: w.id, profileId: profile, status: "error", needsCode: false, output: [] };
			this.emit(profile, w);
		};
		const remaining = w.deadline - this.now();
		if (remaining <= 0) expire();
		else w.expiry = setTimeout(expire, remaining);
	}

	private schedule(profile: string, w: Watch) {
		if (!w.id || (w.state && w.state.status !== "running")) return;
		const id = w.id;
		w.timer = setTimeout(() => void this.read(profile, w, id), this.interval);
	}

	private async read(profile: string, w: Watch, id: string) {
		const poll = new AbortController();
		w.poll = poll;
		const askedAt = this.now();
		const timeout = setTimeout(() => poll.abort(), 10_000);
		try {
			const state = await this.api.acpLogin(id, poll.signal);
			if (w.poll === poll && !poll.signal.aborted && !this.accept(profile, w, state, askedAt)) this.unavailable(profile, w, id);
		} catch (e) {
			if (w.poll === poll && !poll.signal.aborted && e instanceof ApiError && [401, 403, 404].includes(e.status)) this.unavailable(profile, w, id);
		} finally {
			clearTimeout(timeout);
			if (w.poll === poll) {
				w.poll = undefined;
				this.schedule(profile, w);
				this.emit(profile, w);
			}
		}
	}

	private unavailable(profile: string, w: Watch, id: string) {
		clearTimeout(w.expiry);
		w.state = { id, profileId: profile, status: "cancelled", needsCode: false, output: [] };
	}

	private async act(profile: string, w: Watch, run: () => Promise<AcpLoginState>) {
		if (w.pending) return;
		w.pending = true;
		this.stopPoll(w);
		this.emit(profile, w);
		const askedAt = this.now();
		try {
			const state = await run();
			if (this.watches.get(profile) === w && !this.accept(profile, w, state, askedAt) && w.id) this.unavailable(profile, w, w.id);
		} catch (e) {
			if (this.watches.get(profile) !== w) return;
			if (w.id && e instanceof ApiError && [401, 403, 404].includes(e.status)) this.unavailable(profile, w, w.id);
			this.error(e);
		} finally {
			if (this.watches.get(profile) === w) {
				w.pending = false;
				if (w.replacement && w.replacement !== w.id) this.watch(profile, w.replacement);
				else {
					this.schedule(profile, w);
					this.emit(profile, w);
				}
			}
		}
	}
}
