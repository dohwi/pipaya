import { randomUUID } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, isJSONRPCRequest, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { ACP_BRIDGE_HOOK_PATH, ACP_BRIDGE_PATH, isAcpBridgePeer, type AcpBridge, type AcpBridgeLease } from "../acp/bridge.ts";
import type { AcpTtySessions } from "../acp/tty-sessions.ts";
import { HttpError } from "../errors.ts";
import type { SessionManager } from "../sessions.ts";

export function registerAcpBridgeRoutes(app: FastifyInstance, bridge: AcpBridge, sessions: SessionManager, ttys?: AcpTtySessions): void {
	const leases = new WeakMap<object, AcpBridgeLease>();
	// A terminal session's CLI hooks report the turn status here, with the session's own capability (see acp/tty-hook.ts).
	app.post<{ Params: { id: string } }>(ACP_BRIDGE_HOOK_PATH, {
		bodyLimit: 16 * 1024,
		onRequest: async (req) => {
			if (!isAcpBridgePeer(req.raw.socket.remoteAddress, app.server.address())) throw new HttpError(403, "forbidden", "only local socket peers are allowed");
			if (req.headers.origin !== undefined) throw new HttpError(403, "forbidden", "browser origins are not allowed");
			const lease = bridge.authorize(req.params.id, req.headers.authorization);
			if (!lease || lease.signal.aborted) throw new HttpError(401, "unauthorized", "missing or invalid session token");
			leases.set(req.raw, lease);
		},
		handler: async (req, reply) => {
			const lease = leases.get(req.raw);
			if (!lease || lease.signal.aborted) throw new HttpError(401, "unauthorized", "missing or invalid session token");
			const body = req.body && typeof req.body === "object" ? (req.body as Record<string, unknown>) : {};
			ttys?.hook(req.params.id, lease.signal, body);
			return reply.code(204).send();
		},
	});
	app.route<{ Params: { id: string } }>({
		method: ["POST", "GET", "DELETE"],
		url: ACP_BRIDGE_PATH,
		bodyLimit: 2 * 1024 * 1024,
		exposeHeadRoute: false,
		onRequest: async (req, reply) => {
			// Defense in depth only: a same-host reverse proxy is itself a local peer. The lease is still required.
			if (!isAcpBridgePeer(req.raw.socket.remoteAddress, app.server.address())) throw new HttpError(403, "forbidden", "only local socket peers are allowed");
			const lease = bridge.authorize(req.params.id, req.headers.authorization);
			if (!lease) throw new HttpError(401, "unauthorized", "missing or invalid session token");
			// This endpoint is for native agent clients, not cross-origin browser requests.
			if (req.headers.origin !== undefined) throw new HttpError(403, "forbidden", "browser origins are not allowed");
			// Stateless MCP has no separate listening stream or protocol session to delete.
			if (req.method !== "POST") { void reply.header("Allow", "POST").code(405).send(); return; }
			leases.set(req.raw, lease);
		},
		handler: async (req, reply) => {
			const lease = leases.get(req.raw);
			if (!lease || lease.signal.aborted) throw new HttpError(401, "unauthorized", "missing or invalid session token");
			// Reserve before yielding so separate requests and JSON-RPC batches share the same cap.
			const frames = Array.isArray(req.body) ? req.body : [req.body];
			const calls = frames.filter((frame: unknown) => isJSONRPCRequest(frame) && frame.method === "tools/call").length;
			if (!lease.reserve(calls)) throw new HttpError(429, "too_many_requests", "too many in-flight session tool calls");
			let notStarted = calls;
			try { await serve(req, reply, lease, () => notStarted > 0 ? (--notStarted, true) : lease.reserve(1)); }
			finally { lease.release(notStarted); }
		},
	});

	async function serve(req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply, lease: AcpBridgeLease, startCall: () => boolean) {
		const id = req.params.id;
		const mcp = new Server({ name: "pipaya", version: "1" }, { capabilities: { tools: {} } });
		// Keep long-running tools (ask_user, delegate) alive on their POST response stream.
		// A separate stateless cancellation message cannot target it; disconnect, run abort and disposal can.
		const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, keepAliveMs: 5_000 });
		mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: lease.signal.aborted ? [] : sessions.bridgeTools(id) }));
		mcp.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }): Promise<CallToolResult> => {
			if (!startCall()) return { content: [{ type: "text", text: "Too many in-flight session tool calls" }], isError: true };
			try {
				lease.signal.throwIfAborted();
				const result = await sessions.callBridgeTool(id, randomUUID(), params.name, params.arguments ?? {}, AbortSignal.any([lease.signal, signal]));
				return { content: result.content, ...(result.isError ? { isError: true } : {}) };
			} catch (error) {
				return { content: [{ type: "text", text: error instanceof Error ? error.message : "Tool call failed" }], isError: true };
			} finally { lease.release(1); }
		});
		await mcp.connect(transport);
		reply.hijack();
		const close = () => { void mcp.close(); };
		reply.raw.once("close", close);
		try {
			await transport.handleRequest(req.raw, reply.raw, req.body);
		} catch {
			// Do not log arbitrary SDK or request data (the request carries the capability).
			if (!reply.raw.headersSent) reply.raw.statusCode = 500;
			reply.raw.end();
		} finally {
			reply.raw.off("close", close);
			await mcp.close();
		}
	}
}
