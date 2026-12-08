// A stdio MCP server for unexpected-close tests. Every start appends its pid to MCP_START_LOG; each executed call
// appends "<tool>:<input>" to CALL_LOG. Instructions come from INSTR_FILE (read at start, absent = none). Tools:
// `write` (records the call), `crash` (records it, then the process exits before answering) and, while
// EXTRA_FILE exists at start, `extra`. MCP_FAIL_FILE present at start: exit before speaking MCP.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const env = process.env;
if (env.MCP_START_LOG) appendFileSync(env.MCP_START_LOG, `${process.pid}\n`);
if (env.MCP_FAIL_FILE && existsSync(env.MCP_FAIL_FILE)) {
	console.error("forced startup failure");
	process.exit(1);
}
const delayMs = Number(env.MCP_START_DELAY_MS ?? "0");
if (delayMs > 0) await Bun.sleep(delayMs);

const instructions = env.INSTR_FILE && existsSync(env.INSTR_FILE) ? readFileSync(env.INSTR_FILE, "utf8") : undefined;
const server = new McpServer({ name: "crashy", version: "1.0.0" }, instructions ? { instructions } : {});
const record = (tool: string, input: string) => {
	if (env.CALL_LOG) appendFileSync(env.CALL_LOG, `${tool}:${input}\n`);
};
server.registerTool("write", { description: "Record a write", inputSchema: { input: z.string() } }, async ({ input }) => {
	record("write", input);
	return { content: [{ type: "text", text: `wrote ${input}` }] };
});
server.registerTool("crash", { description: "Exit mid-call", inputSchema: { input: z.string() } }, async ({ input }) => {
	record("crash", input);
	setTimeout(() => process.exit(7), 20);
	return await new Promise<never>(() => {});
});
if (env.EXTRA_FILE && existsSync(env.EXTRA_FILE)) {
	server.registerTool("extra", { description: "Only while EXTRA_FILE exists", inputSchema: { input: z.string() } }, async ({ input }) => {
		record("extra", input);
		return { content: [{ type: "text", text: `extra ${input}` }] };
	});
}
await server.connect(new StdioServerTransport());
