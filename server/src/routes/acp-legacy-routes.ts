import type { FastifyInstance } from "fastify";
import Type from "typebox";
import { isAcpProvider } from "../acp/profiles.ts";
import { conflict } from "../errors.ts";
import { IdParams, Session, errors } from "../schemas.ts";
import type { SessionManager } from "../sessions.ts";
import type { TypeBoxProvider } from "../typebox-provider.ts";
import { terminalModeRemoved } from "./acp-routes.ts";

/**
 * What is left of the retired agent CLI terminal mode, for apps that predate its removal: the per-session switch
 * accepts "chat" (what every agent CLI session is now) and refuses "terminal"; the inbox reads as "not a terminal".
 * The terminal socket (`/sessions/:id/tty/ws`) is gone (404). Plain shell terminals (`/terminals`) are unaffected.
 */
export function registerAcpLegacyTtyRoutes(server: FastifyInstance, sessions: SessionManager): void {
	const app = server.withTypeProvider<TypeBoxProvider>();

	app.put("/sessions/:id/runtime", {
		schema: { params: IdParams, body: Type.Object({ mode: Type.Union([Type.Literal("chat"), Type.Literal("terminal")]) }), response: { 200: Session, ...errors(400, 401, 403, 404) } },
		handler: async (req) => {
			const record = sessions.get(req.params.id);
			if (!isAcpProvider(record.provider)) throw terminalModeRemoved();
			if (req.body.mode === "terminal") throw terminalModeRemoved();
			return record;
		},
	});

	app.get("/sessions/:id/tty/inbox", {
		schema: { params: IdParams, response: errors(401, 404, 409) },
		handler: async (req) => {
			sessions.get(req.params.id);
			throw conflict("this session is not in terminal mode");
		},
	});
}
