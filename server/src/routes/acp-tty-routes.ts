import type { FastifyInstance } from "fastify";
import Type from "typebox";
import { isAcpProvider } from "../acp/profiles.ts";
import type { AcpTtySessions } from "../acp/tty-sessions.ts";
import { HttpError, notFound } from "../errors.ts";
import { IdParams, errors } from "../schemas.ts";
import type { SessionStore } from "../store.ts";
import type { TypeBoxProvider } from "../typebox-provider.ts";
import { workDirOf } from "../work-tree.ts";

/** The terminal socket of an agent CLI session; the auth hook lets browsers pass a ticket as ?ticket= here. */
export const TTY_SOCKET = /^\/sessions\/[^/]+\/tty\/ws$/;

const InboxItem = Type.Object({ id: Type.String(), text: Type.String(), from: Type.String({ description: "user, handoff, or the sending session's run origin" }), at: Type.Integer() });

/**
 * An agent CLI session's terminal (the same WebSocket protocol as `/terminals/:id/ws`): attaching starts the CLI's TUI
 * when it is not running. Plus the session's inbox: messages from other sessions the person pastes into the CLI.
 *
 * server -> client   text   { type: "hello", terminal }   then the screen as it is now as one binary frame
 *                    binary  output bytes
 *                    text   { type: "exit", code }        the CLI ended; the socket closes after it (attach again to restart)
 * client -> server   text   { type: "input", data } | { type: "resize", cols, rows }
 */
export function registerAcpTtyRoutes(server: FastifyInstance, ttys: AcpTtySessions, store: SessionStore): void {
	const app = server.withTypeProvider<TypeBoxProvider>();
	const ttySession = (id: string) => {
		const rec = store.get(id);
		if (!rec) throw notFound("session");
		if (!isAcpProvider(rec.provider)) throw new HttpError(400, "not_a_cli_session", "this session is a chat, not an agent CLI session");
		return rec;
	};

	app.get("/sessions/:id/tty/inbox", {
		schema: { params: IdParams, response: { 200: Type.Object({ items: Type.Array(InboxItem), running: Type.Boolean() }), ...errors(400, 401, 404) } },
		handler: async (req) => {
			ttySession(req.params.id);
			return { items: ttys.inbox(req.params.id), running: ttys.has(req.params.id) };
		},
	});
	app.post("/sessions/:id/tty/inbox/:item", {
		schema: {
			params: Type.Object({ id: Type.String(), item: Type.String() }),
			body: Type.Object({ action: Type.Union([Type.Literal("paste"), Type.Literal("dismiss")], { description: "paste: put it in the CLI's input (the person submits it with Enter); dismiss: drop it" }) }),
			response: { 200: Type.Object({ ok: Type.Boolean() }), ...errors(400, 401, 404, 409) },
		},
		handler: async (req) => {
			ttySession(req.params.id);
			return { ok: ttys.take(req.params.id, req.params.item, req.body.action === "paste") };
		},
	});

	server.get("/sessions/:id/tty/ws", { websocket: true }, async (socket, req) => {
		const { id } = req.params as { id: string };
		const q = req.query as { cols?: string; rows?: string };
		const dimension = (value: string | undefined, min: number, max: number, fallback: number) => {
			const n = Number(value);
			return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
		};
		const size = { cols: dimension(q.cols, 2, 1000, 120), rows: dimension(q.rows, 1, 500, 32) };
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
		// messages that arrive while the CLI starts are kept and applied once attached
		const early: { raw: Buffer; isBinary: boolean }[] = [];
		let ready = false;
		const onMessage = (raw: Buffer, isBinary: boolean) => {
			if (!ready) return void (early.length < 64 && early.push({ raw, isBinary }));
			if (isBinary) return void ttys.write(id, raw.toString("utf8"));
			let msg: { type?: unknown; data?: unknown; cols?: unknown; rows?: unknown };
			try { msg = JSON.parse(raw.toString()); } catch { return; }
			if (msg.type === "input" && typeof msg.data === "string" && msg.data.length <= 1_000_000) ttys.write(id, msg.data);
			else if (msg.type === "resize" && typeof msg.cols === "number" && typeof msg.rows === "number") ttys.resize(id, msg.cols, msg.rows);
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

		const rec = store.get(id);
		if (!rec || !isAcpProvider(rec.provider)) return closeWith(4404, "session not found", { type: "exit", code: null, missing: true });
		try {
			const attached = await ttys.attach({ id: rec.id, cwd: workDirOf(rec), provider: rec.provider, model: rec.model, thinkingLevel: rec.thinkingLevel, closed: rec.closed }, {
				output: sendBinary,
				exit: (code) => closeWith(1000, "exited", { type: "exit", code }),
			}, size);
			if (gone) return attached.detach();
			detach = attached.detach;
			socket.send(JSON.stringify({ type: "hello", terminal: attached.info }));
			if (attached.snapshot.length) sendBinary(attached.snapshot);
			ready = true;
			for (const m of early.splice(0)) onMessage(m.raw, m.isBinary);
		} catch (e) {
			closeWith(4400, "cannot start", { type: "exit", code: null, error: e instanceof Error ? e.message.slice(0, 300) : "the agent CLI could not start" });
		}
	});
}
