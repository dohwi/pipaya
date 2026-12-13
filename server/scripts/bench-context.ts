/** Run `bun scripts/bench-context.ts [turns]` in server/ on each revision. No live server, provider or saved chats. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildApp } from "../src/app.ts";

const count = Number(process.argv[2] ?? 1000);
if (!Number.isSafeInteger(count) || count < 1) throw Error("expected a positive turn count");
const tmp = resolve(import.meta.dir, "../../tmp");
mkdirSync(tmp, { recursive: true });
const root = mkdtempSync(join(tmp, "bench-context-"));
process.env.PIPAYA_OPENROUTER = "0";
process.env.HOME = root;
const cfg = { host: "127.0.0.1", port: 0, dataDir: root, workspaceRoot: root, dbPath: ":memory:", token: "bench-only", logLevel: "silent" };
const app = await buildApp(cfg, { home: root, builtinSkills: false, extensionDirs: [] });
try {
	const id = "bench", store = app.sessions["store"];
	writeFileSync(join(root, "AGENTS.md"), "A project instruction.\n".repeat(64));
	store.create({ id, name: id, title: id, purpose: "", cwd: root, provider: "echo", model: "local", thinkingLevel: "medium", systemPrompt: "Base", tools: ["read"], parentId: null, closed: false, createdAt: 1, updatedAt: 1 });
	const text = "example line of code for the model\n".repeat(240);
	let seq = 0;
	function turn() {
		const toolCallId = `call_${seq}`, path = `file-${seq % 17}.ts`;
		store.appendMessage(id, seq++, { role: "user", content: "review a file", timestamp: seq });
		store.appendMessage(id, seq++, { role: "assistant", content: [{ type: "toolCall", id: toolCallId, name: "read", arguments: { path } }],
			api: "openai-completions", provider: "echo", model: "local", stopReason: "toolUse",
			usage: { input: 100, output: 10, cacheRead: 900, cacheWrite: 0, totalTokens: 1010,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, timestamp: seq });
		store.appendMessage(id, seq++, { role: "toolResult", toolName: "read", toolCallId, content: [{ type: "text", text }], details: { path, from: 1, to: 240 }, isError: false, timestamp: seq });
	}
	store.database.transaction(() => { for (let i = 0; i < count; i++) turn(); })();
	console.log(`${count} turns, ${count * text.length} read bytes, Bun ${Bun.version}`);
	async function measure(label: string, query: string, append = false) {
		const times: number[] = [];
		let bytes = 0, cold = 0;
		for (let i = 0; i <= 21; i++) {
			if (append) turn();
			const start = performance.now();
			const r = await app.server.inject({ method: "GET", url: `/sessions/${id}/context${query}`, headers: { authorization: `Bearer ${cfg.token}` } });
			const ms = performance.now() - start;
			if (i) times.push(ms); else cold = ms;
			const data = r.json();
			if (r.statusCode !== 200 || !data.instructions.some((f: { path: string }) => f.path === join(root, "AGENTS.md"))) throw Error("missing instructions");
			if (!query && (data.breakdown.historyBytes < (seq / 3) * text.length || data.readFiles.reduce((n: number, f: { reads: number }) => n + f.reads, 0) !== seq / 3)) throw Error("incorrect history");
			bytes = r.rawPayload.length;
		}
		times.sort((a, b) => a - b);
		console.log(`${label}: first=${cold.toFixed(3)}ms p50=${times[10]!.toFixed(3)}ms p95=${times[19]!.toFixed(3)}ms ${bytes} bytes`);
	}
	// Older servers ignore view=paths, returning the same full response the footer used before.
	await measure("footer", "?breakdown=0&view=paths");
	await measure("context dialog", "");
	await measure("context dialog after a new turn", "", true);
} finally {
	await app.close();
	rmSync(root, { recursive: true, force: true });
}
