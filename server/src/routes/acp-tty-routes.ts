import type { FastifyInstance } from "fastify";
import Type from "typebox";
import { isAcpProvider } from "../acp/profiles.ts";
import { ttyDimension, TTY_COLS, TTY_ROWS } from "../acp/tty.ts";
import type { AcpTtySessions } from "../acp/tty-sessions.ts";
import { conflict, HttpError } from "../errors.ts";
import { AcpSessionMode } from "../acp/session-mode.ts";
import { IdParams, Session, errors } from "../schemas.ts";
import type { SessionManager } from "../sessions.ts";
import type { TypeBoxProvider } from "../typebox-provider.ts";
import { workDirOf } from "../work-tree.ts";

/** The terminal socket of an agent CLI session; the auth hook lets browsers pass a ticket as ?ticket= here. */
export const TTY_SOCKET = /^\/sessions\/[^/]+\/tty\/ws$/;

const InboxItem = Type.Object({ id: Type.String(), text: Type.String(), from: Type.String({ description: "user, handoff, or the sending session's run origin" }), at: Type.Integer() });

/**
 * An agent CLI session's terminal (the same WebSocket protocol as `/terminals/:id/ws`): attaching starts the CLI's TUI
 * when it is not running. Plus the session's inbox: messages from other sessions the person can copy.
 *
 * server -> client   text   { type: "hello", terminal }   then the screen as it is now as one binary frame
 *                    binary  output bytes
 *                    text   { type: "exit", code }        the CLI ended; the socket closes after it (attach again to restart)
 * client -> server   text   { type: "input", data } | { type: "resize", cols, rows }
 */
export function registerAcpTtyRoutes(server: FastifyInstance, ttys: AcpTtySessions, sessions: SessionManager): void {
	const app = server.withTypeProvider<TypeBoxProvider>();
	const ttySession = (id: string) => {
		const rec = sessions.get(id);
		if (!isAcpProvider(rec.provider)) throw new HttpError(400, "not_a_cli_session", "this session is a chat, not an agent CLI session");
		if (rec.runtime !== "acp-tty") throw conflict("this session is not in terminal mode");
		return rec;
	};

	// The tab's switch: this session as a chat or as the CLI's own terminal from now on (its conversation goes on).
	app.put("/sessions/:id/runtime", {
		schema: { params: IdParams, body: Type.Object({ mode: AcpSessionMode }), response: { 200: Session, ...errors(400, 401, 403, 404, 409) } },
		handler: async (req) => sessions.switchRuntime(req.params.id, req.body.mode),
	});

	app.get("/sessions/:id/tty/inbox", {
		schema: { params: IdParams, response: { 200: Type.Object({ items: Type.Array(InboxItem), running: Type.Boolean() }), ...errors(400, 401, 404, 409) } },
		handler: async (req) => {
			ttySession(req.params.id);
			return { items: ttys.inbox(req.params.id), running: ttys.has(req.params.id) };
		},
	});
	app.post("/sessions/:id/tty/inbox/:item", {
		schema: {
			params: Type.Object({ id: Type.String(), item: Type.String() }),
			body: Type.Object({ action: Type.Literal("dismiss") }),
			response: { 200: Type.Object({ ok: Type.Boolean() }), ...errors(400, 401, 404, 409) },
		},
		handler: async (req) => {
			ttySession(req.params.id);
			return { ok: ttys.dismiss(req.params.id, req.params.item) };
		},
	});

	server.get("/sessions/:id/tty/ws", { websocket: true, preValidation: async (req) => { ttySession((req.params as { id: string }).id); } }, async (socket, req) => {
		const { id } = req.params as { id: string };
		const q = req.query as { cols?: string; rows?: string };
		const size = { cols: ttyDimension(Number(q.cols), TTY_COLS, 120), rows: ttyDimension(Number(q.rows), TTY_ROWS, 32) };
		const MAX_BUFFERED = 4 * 1024 * 1024;
		const closeWith = (code: number, reason: string, msg: object) => {
			if (socket.readyState !== socket.OPEN) return;
			socket.send(JSON.stringify(msg));
			socket.close(code, reason);
		};
		const sendBinary = (data: Uint8Array) => {
			if (socket.readyState !== socket.OPEN) return;
			if (socket.bufferedAmount > MAX_BUFFERED) return void socket.close(1013, "client too slow");
			socket.send(data);
		};
		// No PTY input until attachment; one small text frame is enough for a resize or a user paste.
		let terminal: Awaited<ReturnType<AcpTtySessions["attach"]>> | undefined;
		const onMessage = (raw: Buffer, isBinary: boolean) => {
			if (isBinary || raw.byteLength > 256 * 1024) return void socket.close(1009, "invalid terminal frame size or type");
			if (!terminal) return;
			let msg: { type?: unknown; data?: unknown; cols?: unknown; rows?: unknown };
			try { msg = JSON.parse(raw.toString()); } catch { return; }
			if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;
			if (msg.type === "input" && typeof msg.data === "string") terminal.write(msg.data);
			else if (msg.type === "resize" && typeof msg.cols === "number" && typeof msg.rows === "number") terminal.resize(msg.cols, msg.rows);
		};
		socket.on("message", onMessage);
		let detach = () => {};
		let gone = false;
		let alive = true;
		socket.on("pong", () => (alive = true));
		const heartbeat = setInterval(() => {
			if (!alive) return void socket.terminate();
			alive = false;
			try { socket.ping(); } catch { socket.terminate(); }
		}, 30_000);
		heartbeat.unref?.();
		const cleanup = () => { gone = true; clearInterval(heartbeat); detach(); };
		socket.on("close", cleanup);
		socket.on("error", cleanup);

		try {
			await sessions.prepareTty(id);
			if (gone) return;
			const rec = ttySession(id);
			const attached = await ttys.attach({ id: rec.id, cwd: workDirOf(rec), provider: rec.provider, model: rec.model, thinkingLevel: rec.thinkingLevel, closed: rec.closed }, {
				output: sendBinary,
				exit: (code) => closeWith(1000, "exited", { type: "exit", code }),
			}, size);
			if (gone) return attached.detach();
			detach = attached.detach;
			socket.send(JSON.stringify({ type: "hello", terminal: attached.info }));
			if (attached.snapshot.length) sendBinary(attached.snapshot);
			terminal = attached;
		} catch (e) {
			closeWith(4400, "cannot start", { type: "exit", code: null, error: e instanceof Error ? e.message.slice(0, 300) : "the agent CLI could not start" });
		}
	});
}
