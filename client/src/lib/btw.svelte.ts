import { errorText } from "./api";
import { t } from "./i18n";
import { app } from "./store.svelte";

export const BTW_MAX_QUESTION_CHARS = 16_000;

export interface BtwState {
	id: number;
	sessionId: string;
	question: string;
	answer: string;
	streaming: boolean;
	stopped: boolean;
	error: string | null;
	model: string | null;
}

/**
 * Ephemeral in-memory state for `/btw` side questions, keyed per session so split panes never clobber each other.
 * Never persisted to localStorage, DB, or the chat transcript; destroyed on close or when the last pane leaves a session.
 */
class BtwStore {
	entries = $state<Record<string, BtwState>>({});
	private controllers = new Map<string, AbortController>();
	private runSeqs = new Map<string, number>();
	private mountedCounts = new Map<string, number>();
	private nextId = 0;
	private nextRunId = 0;

	get(sessionId: string | null): BtwState | null {
		if (!sessionId) return null;
		return this.entries[sessionId] ?? null;
	}

	/** Track how many mounted panes currently display `sessionId` so closing a peek doesn't kill the underlying pane's popover. */
	retain(sessionId: string | null): void {
		if (!sessionId) return;
		this.mountedCounts.set(sessionId, (this.mountedCounts.get(sessionId) ?? 0) + 1);
	}

	release(sessionId: string | null): void {
		if (!sessionId) return;
		const next = (this.mountedCounts.get(sessionId) ?? 1) - 1;
		if (next <= 0) {
			this.mountedCounts.delete(sessionId);
			this.close(sessionId);
		} else {
			this.mountedCounts.set(sessionId, next);
		}
	}

	ask(sessionId: string, question: string, system?: { provider: string; model: string }): void {
		const trimmed = question.trim();
		if (!trimmed) return;
		if (trimmed.length > BTW_MAX_QUESTION_CHARS) {
			app.toast(t("질문이 너무 깁니다 (최대 {max}자)", { max: BTW_MAX_QUESTION_CHARS.toLocaleString() }), "error", sessionId);
			return;
		}
		const api = app.api;
		if (!api || app.net !== "online") {
			app.toast(t("서버에 연결되어 있지 않아 질문할 수 없습니다"), "error", sessionId);
			return;
		}

		this.abortFor(sessionId);
		const runId = ++this.nextRunId;
		this.runSeqs.set(sessionId, runId);
		const controller = new AbortController();
		this.controllers.set(sessionId, controller);

		this.entries[sessionId] = {
			id: ++this.nextId,
			sessionId,
			question: trimmed,
			answer: "",
			streaming: true,
			stopped: false,
			error: null,
			model: null,
		};

		const current = () => (this.runSeqs.get(sessionId) === runId ? this.entries[sessionId] : undefined);

		void api
			.btw(
				sessionId,
				trimmed,
				{
					onStart: ({ model }) => {
						const e = current();
						if (e) e.model = model;
					},
					onDelta: (delta) => {
						const e = current();
						if (e) e.answer += delta;
					},
					onDone: ({ text }) => {
						const e = current();
						if (!e) return;
						if (text && !e.answer) e.answer = text;
						e.streaming = false;
					},
					onError: (message) => {
						const e = current();
						if (!e) return;
						e.error = message;
						e.streaming = false;
					},
				},
				controller.signal,
				system,
			)
			.then(() => {
				const e = current();
				if (e) e.streaming = false;
				if (this.controllers.get(sessionId) === controller) this.controllers.delete(sessionId);
				if (this.runSeqs.get(sessionId) === runId) this.runSeqs.delete(sessionId);
			})
			.catch((err) => {
				if (this.controllers.get(sessionId) === controller) this.controllers.delete(sessionId);
				const e = current();
				if (this.runSeqs.get(sessionId) === runId) this.runSeqs.delete(sessionId);
				if (!e) return;
				if ((err as Error)?.name === "AbortError" || controller.signal.aborted) {
					e.streaming = false;
					return;
				}
				e.error = errorText(err);
				e.streaming = false;
			});
	}

	stop(sessionId: string): void {
		const e = this.entries[sessionId];
		if (!e?.streaming) return;
		this.abortFor(sessionId);
		e.streaming = false;
		e.stopped = true;
	}

	close(sessionId: string): void {
		this.runSeqs.delete(sessionId);
		this.abortFor(sessionId);
		delete this.entries[sessionId];
	}

	/** Number of active run sequence tokens currently tracked (for leak-hygiene tests). */
	get trackedRunCount(): number {
		return this.runSeqs.size;
	}

	private abortFor(sessionId: string): void {
		const ctl = this.controllers.get(sessionId);
		if (!ctl) return;
		ctl.abort();
		this.controllers.delete(sessionId);
	}
}

export const btw = new BtwStore();
