import type { EventBus } from "./events.ts";

/** One question. A request holds several when the agent asks them together (the client shows them as tabs). */
export interface QuestionItem {
	question: string;
	options?: string[];
	/** The option the agent recommends (one of `options`). */
	recommended?: string;
	/** The options are steps of one ordered scale (low → high). */
	scale?: boolean;
	/** Any number of the options may be picked (at least one); the answer holds them one per line. */
	multiple?: boolean;
	/** One short line per option, same order as `options`, shown under its label. */
	descriptions?: string[];
	allowFreeText: boolean;
}

/** Only the built-in tool passes the marker; never infer eligibility from a question ID or an extension payload. */
export const builtinAsk = Symbol("builtin ask_user");

export interface QuestionRequest {
	[builtinAsk]?: true;
	/** Server-generated session change confirmation, never answerable by automation. */
	sessionChange?: boolean;
	/** Display hint only. Never used to authorize an answer. */
	independentApproval?: boolean;
	adminHandoff?: boolean;
	sessionId: string;
	toolCallId: string;
	/** The first question, or the only one. */
	question: string;
	options?: string[];
	recommended?: string;
	scale?: boolean;
	multiple?: boolean;
	descriptions?: string[];
	allowFreeText: boolean;
	/** Set when several questions were asked at once; one entry per question, in order. */
	items?: QuestionItem[];
	/** An agent CLI asks before it runs a tool: only its own options answer it (nothing is left to the agent). */
	permission?: boolean;
	requestedAt: number;
}

export interface QuestionAnswer {
	requestedAt?: number;
	/** null: the user left this question to the agent ("알아서 정해 줘"). */
	answer?: string | null;
	/** One answer per entry of `items`, in order; null for a question left to the agent. */
	answers?: (string | null)[];
}

export type QuestionOutcome =
	| { status: "answered"; answer: string }
	| { status: "abort" };

interface Pending {
	request: QuestionRequest;
	resolve: (o: QuestionOutcome, source: "user" | "abort") => void;
	cleanup: () => void;
}

export type DecideResult = "ok" | "not_found" | "invalid";

export interface AskQuestionInput {
	adminHandoff?: boolean;
	question: string;
	options?: string[];
	recommended?: string;
	scale?: boolean;
	multiple?: boolean;
	descriptions?: string[];
	allowFreeText?: boolean;
	items?: (Omit<QuestionItem, "allowFreeText"> & { allowFreeText?: boolean })[];
}

/** Normalizes optional fields on a question request, asks the user, and throws if the wait was aborted. */
export async function askQuestion(
	questions: QuestionManager,
	sessionId: string,
	toolCallId: string,
	req: AskQuestionInput,
	signal?: AbortSignal,
	origin?: typeof builtinAsk,
): Promise<string> {
	const items = req.items?.map((q) => ({ ...q, allowFreeText: q.allowFreeText ?? true }));
	const outcome = await questions.ask(
		{
			sessionId,
			toolCallId,
			...(origin === builtinAsk ? { [builtinAsk]: true as const } : {}),
			question: req.question,
			...(req.adminHandoff ? { adminHandoff: true } : {}),
			options: req.options,
			...(req.recommended ? { recommended: req.recommended } : {}),
			...(req.scale ? { scale: true } : {}),
			...(req.multiple ? { multiple: true } : {}),
			...(req.descriptions ? { descriptions: req.descriptions } : {}),
			allowFreeText: req.allowFreeText ?? true,
			...(items?.length ? { items } : {}),
		},
		signal,
	);
	if (outcome.status === "abort") throw new Error("Run aborted while waiting for the user");
	return outcome.answer;
}

/** Chat choices are keyed by label. A multi-select response encodes one label per line. */
const cleanItem = <T extends QuestionItem>(item: T): T => {
	const label = (o: string) => (item.multiple ? o.replace(/\s*[\r\n]+\s*/g, " ") : o).trim();
	const raw = item.options ?? [];
	const labels = raw.map(label);
	const keep = labels.map((l, i) => !!l && labels.indexOf(l) === i);
	const options = labels.filter((_, i) => keep[i]);
	// a description belongs to its option: kept only when there is one per option, and thinned out with the dropped ones
	const descriptions = item.descriptions?.length === raw.length ? item.descriptions.filter((_, i) => keep[i]) : undefined;
	const wanted = item.recommended === undefined ? undefined : label(item.recommended);
	const recommended = wanted && options.includes(wanted) ? wanted : undefined;
	const { options: _o, descriptions: _d, recommended: _r, ...rest } = item;
	return {
		...rest,
		...(options.length ? { options } : {}),
		...(descriptions?.some((d) => d.trim()) ? { descriptions } : {}),
		...(recommended ? { recommended } : {}),
		allowFreeText: options.length === 0 || item.allowFreeText !== false,
	} as T;
};

/** The told-the-agent text of a question the user left to it. Exported so the tool can tell it from a typed answer. */
export const LEFT_TO_AGENT = "The user left this to you: decide with your best judgment (the recommended option if you gave one) and continue.";
const LEFT_SHORT = "(left to you: decide)";

/** The picks of a multiple-choice answer: one per line, trimmed, without repeats. */
export const picksOf = (answer: string): string[] => [...new Set(answer.split("\n").map((x) => x.trim()).filter(Boolean))];

const valid = (item: QuestionItem, answer: string | null) => {
	if (answer === null) return true;
	if (!answer) return false;
	const allowed = (x: string) => item.allowFreeText || !item.options?.length || item.options.includes(x);
	return item.multiple ? picksOf(answer).length > 0 && picksOf(answer).every(allowed) : allowed(answer);
};
/** An answer as the agent reads it: picks of a multiple-choice question joined, a left question said so. */
const shown = (item: QuestionItem, answer: string | null, short: boolean) =>
	answer === null ? (short ? LEFT_SHORT : LEFT_TO_AGENT) : item.multiple ? picksOf(answer).join(short ? " | " : "\n") : answer;

/**
 * Holds tool calls (any tool using ctx.ask) that are waiting for a human answer. A question waits until it is answered or the run is
 * aborted: nothing is spent while it waits, so there is no time limit.
 */
export class QuestionManager {
	private pending = new Map<string, Pending>();
	private lastRequest = 0;

	constructor(private bus: EventBus) {}

	private key = (sessionId: string, toolCallId: string) => `${sessionId}:${toolCallId}`;

	ask(req: Omit<QuestionRequest, "requestedAt">, signal?: AbortSignal): Promise<QuestionOutcome> {
		const key = this.key(req.sessionId, req.toolCallId);
		// Never replace another wait: its caller would hang and its abort could dismiss the new question.
		if (signal?.aborted || this.pending.has(key)) return Promise.resolve({ status: "abort" });

		// only a question a person answers in chat is normalized; an approval keeps exactly the options it was built with
		const approval = req.permission || req.adminHandoff || req.sessionChange || req.independentApproval;
		const question = approval ? req : cleanItem(req);
		const request: QuestionRequest = {
			...question,
			...(!approval && question.items ? { items: question.items.map(cleanItem) } : {}),
			requestedAt: Math.max(Date.now(), this.lastRequest + 1),
		};
		this.lastRequest = request.requestedAt;

		return new Promise<QuestionOutcome>((resolve) => {
			const finish = (outcome: QuestionOutcome, source: "user" | "abort") => {
				const entry = this.pending.get(key);
				// only the wait this ask registered may be resolved and cleaned up (never a later ask's)
				if (!entry || entry.request !== request) return;
				entry.cleanup();
				this.pending.delete(key);
				this.bus.publish(req.sessionId, "question_resolved", {
					toolCallId: req.toolCallId,
					requestedAt: request.requestedAt,
					answered: outcome.status === "answered",
					source,
				});
				resolve(outcome);
			};
			const onAbort = () => finish({ status: "abort" }, "abort");
			signal?.addEventListener("abort", onAbort, { once: true });

			this.pending.set(key, {
				request,
				resolve: finish,
				cleanup: () => signal?.removeEventListener("abort", onAbort),
			});
			this.bus.publish(req.sessionId, "question_requested", request);
		});
	}

	/**
	 * "not_found": nothing is waiting (already answered or the run was aborted).
	 * "invalid": an answer is empty, is not one of the options when free text is not allowed, or the count does not match.
	 */
	answer(sessionId: string, toolCallId: string, a: QuestionAnswer, source: "owner" | "client" | "automation" = "automation"): DecideResult {
		const entry = this.pending.get(this.key(sessionId, toolCallId));
		if (!entry) return "not_found";
		const { request } = entry;
		if (a.requestedAt !== undefined && a.requestedAt !== request.requestedAt) return "not_found";
		if ((request.adminHandoff || request.sessionChange) && source === "automation") return "invalid";
		if (request.sessionChange && source !== "owner" && a.answer !== null && a.answer !== request.options?.[0]) return "invalid";

		if (request.items?.length) {
			const values = a.answers ?? (request.items.length === 1 && a.answer !== undefined ? [a.answer] : undefined);
			if (!Array.isArray(values) || values.length !== request.items.length) return "invalid";
			const answers: (string | null)[] = [];
			for (const x of values) {
				if (x === null) answers.push(null);
				else if (typeof x === "string") answers.push(x.trim());
				else return "invalid";
			}
			if (!request.items.every((item, i) => valid(item, answers[i]!))) return "invalid";
			const text = request.items.map((item, i) => `${i + 1}. ${item.question}\n→ ${shown(item, answers[i]!, true)}`).join("\n\n");
			entry.resolve({ status: "answered", answer: text }, "user");
			return "ok";
		}

		if (a.answer !== null && a.answer !== undefined && typeof a.answer !== "string") return "invalid";
		const answer = a.answer === null ? null : (a.answer ?? "").trim();
		if (!valid(request, answer)) return "invalid";
		entry.resolve({ status: "answered", answer: shown(request, answer, false) }, "user");
		return "ok";
	}

	list(sessionId?: string): QuestionRequest[] {
		return [...this.pending.values()].map((p) => p.request).filter((r) => !sessionId || r.sessionId === sessionId);
	}
}
