import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { buildApp } from "../src/app.ts";

test("whole-turn pages defer only heavy plain tool text, preserving boundaries, totals and exact seq reads", async () => {
	const tmp = resolve(import.meta.dir, "../../tmp");
	mkdirSync(tmp, { recursive: true });
	const root = mkdtempSync(join(tmp, "tool-text-"));
	const app = await buildApp({ host: "127.0.0.1", port: 0, dataDir: root, workspaceRoot: root, dbPath: join(root, "db"), token: "fixture", logLevel: "silent" }, { strictResponses: true, home: root, extensionDirs: [], builtinSkills: false });
	try {
		const store = app.sessions["store"], id = "history";
		store.create({ id, name: id, title: id, cwd: root, parentId: null, purpose: "", provider: "test", model: "test", thinkingLevel: "off", systemPrompt: "", tools: [], closed: false, createdAt: 1, updatedAt: 1 });
		const get = async (query: string) => {
			const r = await app.server.inject({ method: "GET", url: `/sessions/${id}/messages?${query}`, headers: { authorization: "Bearer fixture" } });
			expect(r.statusCode).toBe(200);
			return r;
		};
		const output = "line\n".repeat(3276) + "한!";
		const usage = { input: 2, output: 1, totalTokens: 3, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
		const assistant = { role: "assistant" as const, model: "test", provider: "test", api: "openai-completions" as const, usage, timestamp: 2, stopReason: "stop" as const, content: [] };
		const result = { role: "toolResult" as const, toolCallId: "call1", toolName: "read", isError: false, content: [{ type: "text" as const, text: output }], timestamp: 3 };
		store.database.transaction(() => {
			store.appendMessage(id, 0, { role: "user", content: "question", timestamp: 1 });
			for (let i = 0; i < 500; i++) {
				const call = `call${i}`;
				store.appendMessage(id, i * 2 + 1, { ...assistant, content: [{ type: "toolCall", name: "read", id: call, arguments: { path: "file" } }] });
				store.appendMessage(id, i * 2 + 2, { ...result, toolCallId: call, isError: i === 0 });
			}
			store.appendMessage(id, 1001, assistant);
		})();
		const page = "tail=12&turn=true&omitToolImages=true";
		const full = await get(page), slim = await get(`${page}&deferToolText=true`);
		const rows = slim.json().messages;
		expect(rows).toHaveLength(1002);
		expect(rows).toEqual(full.json().messages.map((r: typeof rows[number]) => r.role === "toolResult" ? { ...r, deferredTextBytes: 16384, message: { ...r.message, content: [] } } : r));
		expect(slim.rawPayload.byteLength).toBeLessThan(full.rawPayload.byteLength / 15);
		console.info(`500 × 16 KiB history JSON: ${full.rawPayload.byteLength} -> ${slim.rawPayload.byteLength} bytes`);
		expect((await get("after=1&limit=1&omitToolImages=true")).json().messages).toEqual([full.json().messages[2]]);
		expect((await get(`${page}&deferToolText=true&before=5`)).json().messages).toEqual(rows.slice(0, 5));
		const cases: AgentMessage[] = [ { ...result, toolName: "peer" }, { ...result, details: { acp: {} } }, { ...result, details: { image: true } }, { ...result, content: [...result.content, { type: "image" as const, mimeType: "image/png", data: "AA" }] }, { ...result, content: [{ type: "text" as const, text: "x".repeat(4096) }] } ];
		cases.forEach((m, i) => store.appendMessage(id, 1002 + i, m));
		expect((await get("after=1001&deferToolText=true")).json()).toEqual((await get("after=1001")).json());
	} finally { await app.close(); rmSync(root, { recursive: true, force: true }); }
});
