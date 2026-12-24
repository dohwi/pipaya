import { createHash } from "node:crypto";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { isAcpProvider } from "./acp/profiles.ts";
import {
	attachTouchedFiles,
	compactionSummarySystemPrompt,
	completeSummaryWithShrinkRetry,
	estimateTokens,
	keepRecentFor,
	pickCut,
	summaryMessage,
	thresholdFor,
	type CompactionSettings,
} from "./compaction.ts";
import { beforeDispatch, givingWay } from "./concurrency-gate.ts";
import { reasoningOption, type ModelRegistry } from "./models.ts";
import { withoutNotes } from "./session-helpers.ts";
import type { SessionRecord, SessionStore, StoredMessage } from "./store.ts";
import { COMPLETION_RETRY, completeWithUpstreamRetry, retryReason } from "./upstream-retry.ts";

/** Preparation starts this far below the threshold: a share of it, capped so a large window does not start far too early. */
const LEAD_SHARE = 0.15;
const LEAD_MAX_TOKENS = 40_000;

/** Context size from which the next summary is written ahead of time. */
export const prepareFrom = (threshold: number): number => threshold - Math.min(LEAD_MAX_TOKENS, Math.floor(threshold * LEAD_SHARE));

export interface PreparedSummary {
	uptoSeq: number;
	/** What the model wrote, without the touched-files block. */
	summary: string;
	/** Where its tokens were counted (see SessionStore.addCompactionUsage). */
	usageRows: number[];
}

/** What the context is when a prepared summary would be applied. */
export interface TakeInput {
	/** Tokens of the transcript as it is. */
	tokens: number;
	/** Tokens about to be sent on top of it. */
	incoming: number;
	signal: AbortSignal;
}

interface Job {
	/** Session model, summary model and compaction settings it was started with. */
	config: string;
	/** The compaction it continues from. */
	previous: string;
	/** Hash of `previous` and every message it summarizes. */
	basis: string;
	uptoSeq: number;
	controller: AbortController;
	/** A request has been sent. */
	sent: boolean;
	usageRows: number[];
	/** A compaction is waiting for it. */
	awaited: boolean;
	/** Kept after it failed or gave way to a chat, so the same stretch of history is not tried again. */
	failed: boolean;
	/** The summary, or undefined when it failed or was cancelled. Never rejects. */
	result: Promise<string | undefined>;
	settle: (summary?: string) => void;
}

export interface CompactionAheadDeps {
	store: SessionStore;
	registry: ModelRegistry;
	settings: CompactionSettings;
	/** Nothing is prepared now (shutdown, or an extension that wants to see each compaction before it starts). */
	blocked: () => boolean;
	/** Throws when the session's token budget is used up; asked before every request. */
	guard: (id: string) => void;
	/** The session's usage has grown by a reply. */
	onSpent: (id: string) => void;
}

/**
 * Writes a session's next compaction summary in the background once its context gets close to the threshold, so that
 * the compaction itself does not have to wait for the model. At most one per session, in memory only. It never holds up
 * a chat: it only starts on a free slot of the connection and gives it back when a chat has to wait for one.
 * A summary stays usable while what it summarizes, the compaction before it, the models and the settings are the same;
 * messages added after it do not matter, and neither does dropping an idle session from memory. One that failed or gave
 * way is remembered, so the same stretch of history is not tried again.
 */
export class CompactionAhead {
	private jobs = new Map<string, Job>();
	private pending = new Set<Promise<void>>();

	constructor(private deps: CompactionAheadDeps) {}

	/** Starts writing when the next request is close enough to the threshold. Returns at once, never throws. */
	consider(id: string, request: () => { tokens: number; contextWindow: number } | null): void {
		try {
			this.start(id, request);
		} catch (e) {
			this.log(id, e);
		}
	}

	private start(id: string, request: () => { tokens: number; contextWindow: number } | null): void {
		const record = this.deps.store.get(id);
		if (!record || record.closed || isAcpProvider(record.provider) || this.deps.blocked()) return;
		const settings = this.deps.settings.forModel(record);
		if (!settings.auto || !settings.prepareAhead) return;
		const next = request();
		if (!next || next.tokens < prepareFrom(thresholdFor(next.contextWindow, settings.thresholdPercent))) return;
		if (!this.maySpend(id)) return;
		const config = this.config(record), previous = this.previous(id);
		const job = this.jobs.get(id);
		if (job?.config === config && job.previous === previous) return;
		this.cancel(id);

		const target = this.deps.settings.resolveModel(record);
		const model = this.deps.registry.models.getModel(target.provider, target.model);
		if (!model || this.wouldHoldUpChat(record, model)) return;
		const stored = this.deps.store.projection(id);
		const cutAt = pickCut(stored.messages.map((m) => m.message), keepRecentFor(settings, next.contextWindow), true);
		if (cutAt === null) return;
		const messages = withoutNotes(stored.messages.slice(0, cutAt).map((m) => m.message));
		const maxTokens = model.maxTokens ? Math.min(settings.summaryMaxTokens, model.maxTokens) : settings.summaryMaxTokens;
		// A part no longer than its summary may get leaves nothing to win.
		if (messages.reduce((n, m) => n + estimateTokens(m), 0) <= maxTokens) return;

		const uptoSeq = stored.messages[cutAt - 1]!.seq;
		const controller = new AbortController();
		const { promise: result, resolve: settle } = Promise.withResolvers<string | undefined>();
		const started: Job = { config, previous, basis: this.basis(previous, stored.messages, uptoSeq), uptoSeq, controller, sent: false, usageRows: [], awaited: false, failed: false, result, settle };
		this.jobs.set(id, started);

		const { signal } = controller;
		const work = (async () => {
			let summary: string | undefined;
			try {
				// `result` settles on a cancel: an auth check that ignores the signal is not waited for.
				const auth = await Promise.race([this.deps.registry.models.checkAuth(target.provider, { signal }), result]);
				signal.throwIfAborted();
				if (!auth) throw new Error(`provider ${target.provider} is not configured`);
				const options = beforeDispatch(
					givingWay({ maxTokens, signal, ...reasoningOption(target.thinkingLevel, model) }, (noSlot) => {
						if (started.awaited && !noSlot) return false; // its own chat waits for it
						// Before anything was sent there is nothing to regret: it may start again at the next turn.
						if (started.sent) started.failed = true;
						else if (this.jobs.get(id) === started) this.jobs.delete(id);
						controller.abort();
						settle();
						return true;
					}),
					() => {
						this.deps.guard(id);
						started.sent = true;
					},
				);
				const reply = await completeSummaryWithShrinkRetry(
					(context) => completeWithUpstreamRetry(async (ctx) => {
						const one = await this.deps.registry.models.completeSimple(model, ctx, options);
						// Every reply is paid for, also one that is retried or thrown away. Counted at once, for the budget check
						// before the next.
						this.record(id, started, one.usage);
						return one;
					}, context, COMPLETION_RETRY, signal),
					{ previousSummary: stored.summary, messages, systemPrompt: compactionSummarySystemPrompt(settings.prompt), contextWindow: model.contextWindow, signal },
				);
				if (reply.stopReason === "error" || reply.stopReason === "aborted" || reply.stopReason === "length") throw new Error(reply.errorMessage || `the summary ended with "${reply.stopReason}"`);
				summary = reply.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("").trim() || undefined;
				if (!summary) throw new Error("the summary model returned nothing");
			} catch (e) {
				// Out of budget is not a failure: it may start again with a larger one.
				if (this.jobs.get(id) === started && !this.maySpend(id)) this.cancel(id);
				else if (!signal.aborted) {
					started.failed = true;
					this.log(id, e);
				}
			}
			settle(summary);
		})();
		this.pending.add(work);
		void work.finally(() => this.pending.delete(work));
	}

	/**
	 * The prepared summary for a compaction that is due now, waiting for one still being written. Undefined when there is
	 * none that fits; whatever there was is dropped then, so the caller can write its own.
	 */
	async take(id: string, { tokens, incoming, signal }: TakeInput): Promise<PreparedSummary | undefined> {
		const job = this.jobs.get(id);
		if (!job) return;
		const record = this.deps.store.get(id);
		const model = record && this.deps.registry.models.getModel(record.provider, record.model);
		const cancel = () => this.cancel(id);
		signal.addEventListener("abort", cancel, { once: true });
		try {
			if (!record || !model || signal.aborted || this.deps.blocked()) return;
			const settings = this.deps.settings.forModel(record);
			const stored = this.deps.store.projection(id);
			if (job.config !== this.config(record) || job.basis !== this.basis(this.previous(id), stored.messages, job.uptoSeq)) return;
			const covered = stored.messages.filter((m) => m.seq <= job.uptoSeq).map((m) => m.message);
			const size = (messages: StoredMessage["message"][]) => messages.reduce((n, m) => n + estimateTokens(m), 0);
			const removed = size(covered) + (stored.summary ? estimateTokens(summaryMessage(stored.summary)) : 0);
			const kept = size(stored.messages.slice(covered.length).map((m) => m.message));
			// Measured size less what goes, or the estimate of what stays (all there is right after a compaction): the larger.
			const left = incoming + Math.max(tokens - removed, kept);
			// As it will be applied, with the list of touched files.
			const fits = (summary: string) => left + estimateTokens(summaryMessage(attachTouchedFiles(summary, covered, stored.summary))) < thresholdFor(model.contextWindow, settings.thresholdPercent);
			if (!fits("")) return; // too much has been added since: not worth waiting for
			job.awaited = true;
			const summary = await job.result;
			// A model or settings change meanwhile has replaced or outdated it.
			const now = this.deps.store.get(id);
			if (summary === undefined || signal.aborted || this.jobs.get(id) !== job || !now || job.config !== this.config(now) || !fits(summary)) return;
			return { uptoSeq: job.uptoSeq, summary, usageRows: job.usageRows };
		} finally {
			signal.removeEventListener("abort", cancel);
			// Used or not, it is over; a job that replaced it meanwhile is left alone.
			if (this.jobs.get(id) === job && !job.failed) this.cancel(id);
		}
	}

	/** Forgets the session's summary and stops writing it. */
	cancel(id: string): void {
		const job = this.jobs.get(id);
		if (!job) return;
		this.jobs.delete(id);
		job.controller.abort();
		job.settle();
	}

	cancelAll(): void {
		for (const id of [...this.jobs.keys()]) this.cancel(id);
	}

	/** Models or settings changed: drops the summaries that were written for other ones. */
	refresh(): void {
		for (const [id, job] of [...this.jobs]) {
			const record = this.deps.store.get(id);
			if (!record || job.config !== this.config(record)) this.cancel(id);
		}
	}

	/** Work still under way, cancelled jobs included until their usage is recorded. */
	pendingJobs(): Promise<void>[] {
		return [...this.pending];
	}

	private maySpend(id: string): boolean {
		try {
			this.deps.guard(id);
			return true;
		} catch { return false; }
	}

	/** The session model, summary model and settings a summary depends on. */
	config(record: SessionRecord): string {
		return JSON.stringify([record.provider, record.model, this.deps.settings.resolveModel(record), this.deps.settings.forModel(record)]);
	}

	private previous(id: string): string {
		const last = this.deps.store.latestCompaction(id);
		return last ? `${last.uptoSeq}:${last.createdAt}:${last.summary}` : "";
	}

	private basis(previous: string, messages: StoredMessage[], uptoSeq: number): string {
		const hash = createHash("sha256").update(previous);
		for (const m of messages) if (m.seq <= uptoSeq) hash.update(`\0${m.seq}\0${JSON.stringify(m.message)}`);
		return hash.digest("hex");
	}

	/** On a connection or model that takes one request at a time the summary would keep the chat's next request waiting. */
	private wouldHoldUpChat(record: SessionRecord, model: { provider: string; id: string }): boolean {
		const limits = model as { providerMaxConcurrent?: number; maxConcurrent?: number };
		return model.provider === record.provider && (limits.providerMaxConcurrent === 1 || (model.id === record.model && limits.maxConcurrent === 1));
	}

	private record(id: string, job: Job, u: AssistantMessage["usage"] | undefined): void {
		if (!u || !(u.totalTokens || u.input || u.output || u.cacheRead || u.cacheWrite)) return;
		try {
			const row = this.deps.store.addCompactionUsage(id, { input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, totalTokens: u.totalTokens, cost: u.cost.total });
			if (row !== undefined) job.usageRows.push(row);
			this.deps.onSpent(id);
		} catch (e) {
			this.log(id, e); // not a failure of the reply: it must not be asked for again
		}
	}

	private log(id: string, e: unknown): void {
		const message = e instanceof Error ? e.message : String(e);
		console.warn(`[compaction] session=${id} could not prepare a summary ahead: ${retryReason(message) || "unknown error"}`);
	}
}
