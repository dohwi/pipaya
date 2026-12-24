import type { FastifyReply, FastifyRequest } from "fastify";

/**
 * Aborts when the client closes its connection before the response was sent, so work done only for that response can stop.
 * Not the request's own `close`: it fires as soon as the body has been read, whether or not the client is still there.
 * Under Bun the socket's `close` comes from `IdleSockets.closeGone()`, about a second after the client left.
 */
export function clientGone(req: FastifyRequest, reply: FastifyReply): AbortSignal {
	const gone = new AbortController();
	const { socket } = req.raw;
	if (typeof socket?.once !== "function") return gone.signal; // a request without a connection (`inject`)
	if (socket.destroyed) {
		gone.abort();
		return gone.signal;
	}
	const leave = () => gone.abort();
	socket.once("close", leave);
	// A kept-alive socket serves many requests: its later close is not about this one.
	reply.raw.once("finish", () => socket.off("close", leave));
	return gone.signal;
}
