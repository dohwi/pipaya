import type { Server } from "node:http";
import type { Socket } from "node:net";

/** A little past Node's own keep-alive default (Fastify sets 72 s), so a client reusing a socket is never cut mid-reuse. */
export const IDLE_SOCKET_MS = 75_000;
/** How often sockets with a request in flight are checked for a client that has left. */
export const GONE_CHECK_MS = 1_000;

/** `hadPeer`: the socket has shown a peer address, so losing it means the connection is gone. */
type Tracked = { busy: number; idleSince: number; hadPeer: boolean };

const isRealSocket = (socket: Socket | null | undefined): socket is Socket =>
	Boolean(socket && typeof socket.destroy === "function");

/**
 * Closes keep-alive sockets that sit with no request in flight. Under Bun `server.keepAliveTimeout` and socket timeouts
 * are not applied, so every device that went to sleep or off the network leaves its sockets open for the server's life.
 * A socket with a request still running (a long poll, an SSE stream, an upgraded WebSocket) is left alone for as long as
 * its client is there (see `closeGone`).
 */
export class IdleSockets {
	private sockets = new Map<Socket, Tracked>();
	private timers: ReturnType<typeof setInterval>[] = [];

	constructor(
		private readonly idleMs = IDLE_SOCKET_MS,
		private readonly now: () => number = Date.now,
	) {}

	attach(server: Server): void {
		server.on("connection", (socket: Socket) => {
			if (!isRealSocket(socket)) return;
			this.sockets.set(socket, { busy: 0, idleSince: this.now(), hadPeer: false });
			socket.once("close", () => this.sockets.delete(socket));
		});
	}

	/**
	 * Call at the start of every request with its response: the socket counts as busy until the response is finished or
	 * its connection closes. Not the request's own `close`: under Bun it fires once the request body is read, while a
	 * streamed response (SSE, a long MCP tool call) may still be running for minutes.
	 */
	requestStarted(socket: Socket | null | undefined, done: { once(event: "close" | "finish", fn: () => void): unknown }): void {
		if (!isRealSocket(socket)) return;
		let t = this.sockets.get(socket);
		if (!t) {
			t = { busy: 0, idleSince: this.now(), hadPeer: false };
			this.sockets.set(socket, t);
		}
		const tracked = t;
		tracked.busy++;
		if (socket.remoteAddress !== undefined) tracked.hadPeer = true;
		let ended = false;
		const end = () => {
			if (ended) return;
			ended = true;
			tracked.busy = Math.max(0, tracked.busy - 1);
			tracked.idleSince = this.now();
		};
		done.once("finish", end);
		done.once("close", end);
	}

	sweep(): number {
		const now = this.now();
		let closed = 0;
		for (const [socket, t] of this.sockets) {
			if (!isRealSocket(socket) || socket.destroyed) {
				this.sockets.delete(socket);
				continue;
			}
			if (t.busy === 0 && now - t.idleSince >= this.idleMs) {
				this.sockets.delete(socket);
				socket.destroy();
				closed++;
			}
		}
		return closed;
	}

	/**
	 * Closes sockets whose client left while its request was still running. Once a request body has been read, Bun reports
	 * that to nobody: the request, the response and the socket stay silent and only the peer address disappears. Destroying
	 * the socket gives everyone who waits for its `close` that event (see `clientGone`), and ends its tracking.
	 */
	closeGone(): number {
		let closed = 0;
		for (const [socket, t] of this.sockets) {
			if (t.busy === 0 || !t.hadPeer || socket.destroyed || socket.remoteAddress !== undefined) continue;
			socket.destroy();
			closed++;
		}
		return closed;
	}

	start(everyMs = 15_000, goneEveryMs = GONE_CHECK_MS): void {
		this.stop();
		this.timers = [setInterval(() => this.sweep(), everyMs), setInterval(() => this.closeGone(), goneEveryMs)];
		for (const timer of this.timers) timer.unref?.();
	}

	stop(): void {
		for (const timer of this.timers) clearInterval(timer);
		this.timers = [];
	}

	get size(): number {
		return this.sockets.size;
	}
}
