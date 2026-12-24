/** The "model call is being retried" state the server announces with `run_retrying`. */
export interface RetryState {
	/** The failed call, not the selection for the next one. Older servers send neither field. */
	provider?: string;
	model?: string;
	attempt: number;
	maxRetries: number;
	/** Wait before the next try; 0 from an older server that did not send it */
	delayMs: number;
	/** Short cause (status code, ECONNREFUSED …); "" from an older server */
	reason: string;
	/** The server machine has no internet connection: it waits for that, not for the model. Absent from older servers. */
	offline?: true;
	/** When the event arrived (ms since epoch): the countdown runs from here */
	at: number;
}

/** Reads a `run_retrying` payload; every field but attempt/maxRetries is optional (older servers omit them). */
export function parseRetrying(d: Record<string, unknown>, at: number): RetryState {
	const delay = Number(d.delayMs);
	return {
		...(typeof d.provider === "string" && typeof d.model === "string" ? { provider: d.provider, model: d.model } : {}),
		attempt: Number(d.attempt) || 1,
		maxRetries: Number(d.maxRetries) || 1,
		delayMs: Number.isFinite(delay) && delay > 0 ? delay : 0,
		reason: typeof d.reason === "string" ? d.reason.slice(0, 200) : "",
		...(d.offline === true ? { offline: true as const } : {}),
		at,
	};
}

/** The "waiting for a free request slot" state the server announces with `run_queued` (the connection is at its limit). */
export interface QueuedState {
	/** Requests already running on the connection (or model) */
	active: number;
	limit: number;
	scope: "provider" | "model";
}

/** Reads a `run_queued` payload: a state while it waits, null once it got its slot (or for a malformed payload). */
export function parseQueued(d: Record<string, unknown>): QueuedState | null {
	if (d.queued !== true) return null;
	const limit = Number(d.limit);
	const active = Number(d.active);
	return {
		active: Number.isFinite(active) && active >= 0 ? Math.floor(active) : 0,
		limit: Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0,
		scope: d.scope === "model" ? "model" : "provider",
	};
}

/** Whole seconds until the next try, rounded up; 0 once it is due (or when the delay is unknown). */
export function secondsLeft(r: Pick<RetryState, "delayMs" | "at">, now: number): number {
	return Math.max(0, Math.ceil((r.at + r.delayMs - now) / 1000));
}
