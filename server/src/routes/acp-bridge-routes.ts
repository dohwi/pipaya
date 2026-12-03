import { randomUUID } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { FastifyInstance } from "fastify";
import { ACP_BRIDGE_PATH, type AcpBridge } from "../acp/bridge.ts";
import { HttpError } from "../errors.ts";
import type { SessionManager } from "../sessions.ts";

export function registerAcpBridgeRoutes(app: FastifyInstance, bridge: AcpBridge, sessions: SessionManager): void {
	const leases = new WeakMap<object, AbortSignal>();
	app.route<{ Params: { id: string } }>({
		method: ["POST", "GET", "DELETE"],
		url: ACP_BRIDGE_PATH,
		exposeHeadRoute: false,
		onRequest: async (req, reply) => {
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
			if (!lease || lease.aborted) throw new HttpError(401, "unauthorized", "missing or invalid session token");
			const id = req.params.id;
			const mcp = new Server({ name: "pipaya", version: "1" }, { capabilities: { tools: {} } });
			// Keep long-running tools (ask_user, delegate) alive on their POST response stream.
			// A separate stateless cancellation message cannot target it; disconnect, run abort and disposal can.
			const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, keepAliveMs: 5_000 });
			mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: lease.aborted ? [] : sessions.bridgeTools(id) }));
			mcp.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }): Promise<CallToolResult> => {
				try {
					lease.throwIfAborted();
					const result = await sessions.callBridgeTool(id, randomUUID(), params.name, params.arguments ?? {}, AbortSignal.any([lease, signal]));
					return { content: result.content, ...(result.isError ? { isError: true } : {}) };
				} catch (error) {
					return { content: [{ type: "text", text: error instanceof Error ? error.message : "Tool call failed" }], isError: true };
				}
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
		},
	});
}
