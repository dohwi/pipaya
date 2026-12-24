import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { AcpBridge } from "../src/acp/bridge.ts";
import { IdleSockets } from "../src/idle-sockets.ts";
import { registerAcpBridgeRoutes } from "../src/routes/acp-bridge-routes.ts";
import type { SessionManager } from "../src/sessions.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });

/** The bridge route on a real socket, with a session whose only tool runs until its signal aborts. */
async function bridgeServer() {
	const dir = mkdtempSync(join(tmpdir(), "pipaya-bridge-left-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	const app = Fastify();
	const idle = new IdleSockets();
	idle.attach(app.server);
	app.addHook("onRequest", async (req, reply) => idle.requestStarted(req.raw.socket, reply.raw));
	idle.start(15_000, 50);
	cleanups.push(() => idle.stop());
	let base = "";
	const bridge = new AcpBridge(() => base, join(dir, "leases"));
	cleanups.push(() => bridge.close());
	const calls: { signal: AbortSignal; finish: () => void }[] = [];
	const sessions = {
		bridgeTools: () => [],
		callBridgeTool: (_id: string, _call: string, _name: string, _args: unknown, signal: AbortSignal) => new Promise((resolve, reject) => {
			calls.push({ signal, finish: () => resolve({ content: [{ type: "text", text: "answered" }] }) });
			signal.addEventListener("abort", () => reject(signal.reason), { once: true });
		}),
	} as unknown as SessionManager;
	registerAcpBridgeRoutes(app, bridge, sessions);
	base = await app.listen({ host: "127.0.0.1", port: 0 });
	cleanups.push(() => app.close());
	const { url, bearer } = bridge.open("one");
	const call = (signal?: AbortSignal) => fetch(url, {
		method: "POST",
		signal,
		headers: { authorization: `Bearer ${bearer}`, accept: "application/json, text/event-stream", "content-type": "application/json" },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ask_user", arguments: {} } }),
	});
	return { call, calls };
}
const until = async (ok: () => boolean) => {
	for (let i = 0; i < 100 && !ok(); i++) await Bun.sleep(20);
	expect(ok()).toBe(true);
};

test("a CLI that hangs up cancels its running tool call, and only that one", async () => {
	const { call, calls } = await bridgeServer();
	const cancel = new AbortController();
	const left = call(cancel.signal).then((r) => r.text()).catch(() => "cancelled");
	await until(() => calls.length === 1);
	const waiting = call().then((r) => r.text());
	await until(() => calls.length === 2);

	cancel.abort();
	expect(await left).toBe("cancelled");
	await until(() => calls[0]!.signal.aborted);
	await Bun.sleep(150);
	expect(calls[1]!.signal.aborted).toBe(false);

	calls[1]!.finish();
	expect(await waiting).toContain("answered");
}, 10_000);
