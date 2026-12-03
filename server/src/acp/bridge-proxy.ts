import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, CallToolResultSchema, ListToolsRequestSchema, ListToolsResultSchema } from "@modelcontextprotocol/sdk/types.js";

/** The adapter receives only a private file's path, never its authorization header. */
export async function runAcpBridgeProxy(path: string | undefined): Promise<void> {
	try { await serve(path!); }
	catch { process.stderr.write("pipaya MCP bridge could not start\n"); process.exitCode = 1; }
}

async function serve(path: string): Promise<void> {
	const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
	let config: { url: string; authorization: string };
	try {
		const file = fstatSync(fd);
		if (!file.isFile() || file.size > 8192 || (process.getuid && file.uid !== process.getuid()) || (process.platform !== "win32" && (file.mode & 0o777) !== 0o600)) {
			throw new Error("invalid ACP bridge lease file");
		}
		config = JSON.parse(readFileSync(fd, "utf8"));
	} finally { closeSync(fd); }
	const { url, authorization } = config;
	const server = new Server({ name: "pipaya", version: "1" }, { capabilities: { tools: {} } });
	const lifetime = new AbortController();
	process.stdin.once("end", () => lifetime.abort());
	process.stdin.once("close", () => lifetime.abort());
	let next = 0;
	// Use a separate HTTP request per call so stdio cancellation aborts just that upstream request.
	// The stateless endpoint streams one JSON-RPC response, with SSE comments keeping long calls alive.
	async function forward(method: string, params: unknown, signal: AbortSignal): Promise<unknown> {
		let response: Response;
		try {
			response = await fetch(url, {
				method: "POST", redirect: "error", signal: AbortSignal.any([lifetime.signal, signal]),
				headers: { authorization, accept: "application/json, text/event-stream", "content-type": "application/json" },
				body: JSON.stringify({ jsonrpc: "2.0", id: ++next, method, params }),
			});
		} catch { throw new Error("pipaya MCP bridge is unavailable"); }
		if (!response.ok) {
			await response.body?.cancel();
			throw new Error(`pipaya MCP bridge refused the request (HTTP ${response.status})`);
		}
		if (!response.body) throw new Error("pipaya MCP bridge returned no stream");
		const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
		let pending = "";
		let data: string[] = [];
		try {
			for (;;) {
				const chunk = await reader.read();
				if (chunk.done) break;
				pending += chunk.value;
				let end: number;
				while ((end = pending.indexOf("\n")) >= 0) {
					const line = pending.slice(0, end).replace(/\r$/, "");
					pending = pending.slice(end + 1);
					if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
					if (line !== "" || data.length === 0) continue;
					const payload = data.join("\n");
					data = [];
					if (!payload.trim()) continue; // SSE priming event
					const body = JSON.parse(payload) as { result?: unknown; error?: unknown };
					if (body.result !== undefined) return body.result;
					if (body.error !== undefined) throw new Error("pipaya MCP bridge returned a protocol error");
				}
			}
		} finally { await reader.cancel().catch(() => {}); }
		throw new Error("pipaya MCP bridge closed without a result");
	}
	server.setRequestHandler(ListToolsRequestSchema, async ({ params }, { signal }) => ListToolsResultSchema.parse(await forward("tools/list", params, signal)));
	server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
		try { return CallToolResultSchema.parse(await forward("tools/call", params, signal)); }
		catch (error) {
			return { content: [{ type: "text", text: error instanceof Error ? error.message : "pipaya MCP tool call failed" }], isError: true };
		}
	});
	await server.connect(new StdioServerTransport());
}

if (import.meta.main) await runAcpBridgeProxy(process.argv[2]);
