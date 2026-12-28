import { randomUUID } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { sharedEventEncoder, type EventBus, type PipayaEvent } from "./events.ts";
import type { CorsPolicy } from "./security.ts";

const HEARTBEAT_MS = 15_000;
const MAX_REPLAY_BUFFER = 2000;
const REPLAY_DRAIN_TIMEOUT_MS = 15_000;
/** A client this far behind (bytes queued in the socket, not yet sent) is cut off; it reconnects and replays from its cursor, like the WebSocket's limit. */
export const SSE_MAX_BUFFERED = 16 * 1024 * 1024;

/** Only the authenticated owner of an open stream can ask for a heartbeat on that stream. */
export class StreamProbes {
	private live = new Map<string, { device: string | null; ping: (nonce: string) => boolean }>();

	register(device: string | null, ping: (nonce: string) => boolean) {
		const id = randomUUID();
		this.live.set(id, { device, ping });
		return { id, remove: () => this.live.delete(id) };
	}

	ping(device: string | null, id: string, nonce: string): boolean {
		const stream = this.live.get(id);
		return stream?.device === device && stream.ping(nonce);
	}
}

export const encodeSse = (e: PipayaEvent): string =>
	`${e.id ? `id: ${e.id}\n` : ""}event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`;

// History rows belong to just one replay. Only live broadcasts share a frame.
const encodeLive = sharedEventEncoder(encodeSse);

/**
 * Stream events as Server-Sent Events.
 *
 * Reconnect: the browser's EventSource sends `Last-Event-ID` automatically; other clients may
 * pass `?after=<id>`. Persisted events after that cursor are replayed before going live.
 * With neither, the stream starts live ("tail -f" semantics).
 *
 * Subscribing before replaying, and de-duplicating by id, guarantees no gap and no duplicate.
 */
export function streamEvents(
	req: FastifyRequest,
	reply: FastifyReply,
	bus: EventBus,
	opts: { sessionId?: string; types?: Set<string>; corsPolicy: CorsPolicy; maxBuffered?: number; drainTimeoutMs?: number; heartbeatMs?: number; probe?: { streams: StreamProbes; device: string | null } },
): void {
	const query = req.query as { after?: string; ping?: string; recovery?: string };
	const header = req.headers["last-event-id"];
	// EventSource reconnects to the original URL; its newer cursor supersedes the initial query.
	const afterRaw = (Array.isArray(header) ? header[0] : header) ?? query.after;
	const after = afterRaw !== undefined && afterRaw !== "" ? Number.parseInt(afterRaw, 10) : undefined;
	const namedPing = query.ping === "1";
	const limit = opts.maxBuffered ?? SSE_MAX_BUFFERED;
	const drainTimeoutMs = opts.drainTimeoutMs ?? REPLAY_DRAIN_TIMEOUT_MS;

	reply.hijack();
	const res = reply.raw;
	const origin = req.headers.origin as string | undefined;
	res.writeHead(200, {
		...(origin && opts.corsPolicy.allows(origin) ? { "Access-Control-Allow-Origin": origin, Vary: "Origin" } : {}),
		"Content-Type": "text/event-stream; charset=utf-8",
		"Cache-Control": "no-cache, no-transform",
		Connection: "keep-alive",
		"X-Accel-Buffering": "no",
	});
	res.write("retry: 2000\n\n");
	// Opt-in named ping events (`?ping=1`) let EventSource clients arm an inactivity watchdog without breaking raw SSE
	// consumers that parse every `data:` frame or filter with `?types=...`.
	if (namedPing) res.write(`event: ping\ndata: ${Date.now()}\n\n`);

	let closed = false;
	// Transport frames carry no event id and never enter history, replay or other subscribers' queues.
	const probe = namedPing && opts.probe ? opts.probe.streams.register(opts.probe.device, (nonce) => {
		if (closed || res.destroyed || res.writableNeedDrain || res.writableLength >= limit) return false;
		res.write(`event: pong\ndata: ${nonce}\n\n`);
		return true;
	}) : undefined;
	let unsubscribe = () => {};
	function close(end = false) {
		if (closed) return;
		closed = true;
		clearInterval(heartbeat);
		probe?.remove();
		unsubscribe();
		if (end === true) res.destroy(); // too slow: drop the queue instead of holding it in memory
	}
	let heartbeat: ReturnType<typeof setInterval> | undefined;
	let lastSent = after ?? 0;
	let replaying = after !== undefined;
	const buffered: PipayaEvent[] = [];
	const wants = (e: PipayaEvent) => !opts.types || opts.types.has(e.type);

	const send = (e: PipayaEvent) => {
		if (closed || !wants(e)) return;
		if (e.id !== 0) {
			if (e.id <= lastSent) return;
			lastSent = e.id;
		}
		const before = res.writableLength;
		res.write(encodeLive(e));
		// Allow a single large event written into an empty socket to drain; cut off once more piles onto an un-drained queue.
		if (before > 0 && res.writableLength > limit) close(true);
	};

	const waitDrain = (): Promise<boolean> =>
		new Promise((resolve) => {
			if (closed || res.writableLength === 0) {
				resolve(!closed);
				return;
			}
			const cleanup = () => {
				clearTimeout(timer);
				res.off("drain", onDrain);
				req.raw.off("close", onClose);
				res.off("close", onClose);
				res.off("error", onClose);
			};
			const onDrain = () => {
				cleanup();
				resolve(!closed);
			};
			const onClose = () => {
				cleanup();
				resolve(false);
			};
			const timer = setTimeout(() => {
				cleanup();
				close(true);
				resolve(false);
			}, drainTimeoutMs);
			timer.unref?.();
			res.once("drain", onDrain);
			req.raw.once("close", onClose);
			res.once("close", onClose);
			res.once("error", onClose);
		});

	const replayOne = async (e: PipayaEvent): Promise<boolean> => {
		if (closed || !wants(e)) return !closed;
		if (e.id !== 0 && e.id <= lastSent) return true;
		const chunk = encodeSse(e);
		// A write below the socket high-water mark may never emit drain.
		if (res.writableNeedDrain !== false && res.writableLength > 0 && res.writableLength + Buffer.byteLength(chunk) > limit) {
			if (!(await waitDrain())) return false;
		}
		if (closed) return false;
		if (e.id !== 0) {
			if (e.id <= lastSent) return true;
			lastSent = e.id;
		}
		const ok = res.write(chunk);
		if ((!ok && res.writableLength >= limit / 2) || res.writableLength > limit) {
			if (!(await waitDrain())) return false;
		}
		return !closed;
	};

	unsubscribe = bus.subscribeStream((e) => {
		if (!replaying) return send(e);
		if (!wants(e)) return;
		if (buffered.length >= MAX_REPLAY_BUFFER) return close(true);
		buffered.push(e);
	}, opts.sessionId);

	if (after !== undefined) {
		void (async () => {
			// Check at the stream boundary, not just at /history: retention can run between requests
			// or while the socket drains between pages. Never send the surviving suffix after a gap.
			const reset = () => {
				if (query.recovery !== "1" || (lastSent >= bus.prunedThrough() && lastSent <= bus.latestId())) return false;
				res.write("event: replay_reset\ndata: 1\n\n");
				close();
				res.end();
				return true;
			};
			if (reset()) return;
			for (const { events, overflow } of bus.replay(after, opts.sessionId, opts.types)) {
				for (const e of events) {
					if (!(await replayOne(e))) return;
				}
				if (overflow) {
					close();
					res.end(); // reconnect from the last received ID instead of skipping to live
					return;
				}
				await new Promise<void>((resolve) => setImmediate(resolve));
				if (closed || reset()) return;
			}
			while (buffered.length > 0) {
				for (const e of buffered.splice(0)) {
					if (!(await replayOne(e))) return;
				}
			}
			replaying = false;
		})().catch(() => close(true));
	}

	heartbeat = setInterval(() => {
		if (!closed && res.writableLength === 0) {
			res.write(namedPing ? `event: ping\ndata: ${Date.now()}\n\n` : `: ping ${Date.now()}\n\n`);
		}
	}, opts.heartbeatMs ?? HEARTBEAT_MS);
	if (closed) clearInterval(heartbeat);
	req.raw.on("close", () => close());
	res.on("close", () => close());
	res.on("error", () => close());
	if (probe && !closed) res.write(`event: stream_id\ndata: ${probe.id}\n\n`);
}
