import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// Loaded first like the other MCP tests (mcp.ts and mcp-tool.ts import each other).
import "../src/app.ts";
import { openDb } from "../src/db.ts";
import { McpManager, type McpServerConfig } from "../src/mcp.ts";
import { startStatefulMcpHttp } from "./support/mcp-http-server.ts";

const SERVER = join(import.meta.dir, "support", "mcp-crash-server.ts");

function lines(file: string): string[] {
	return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function until(ok: () => boolean, ms = 5_000): Promise<void> {
	for (let t = 0; t < ms; t += 20) {
		if (ok()) return;
		await Bun.sleep(20);
	}
	throw new Error("condition never met");
}

/** A manager with one stdio "crashy" server; `kill()` ends its current process the way a crash would. */
async function setup(opts: { env?: Record<string, string>; extra?: boolean; instructions?: string; cfg?: Partial<McpServerConfig> } = {}) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pipaya-mcp-close-")));
	const f = {
		starts: join(root, "starts.log"),
		calls: join(root, "calls.log"),
		instr: join(root, "instr.txt"),
		extra: join(root, "extra"),
		fail: join(root, "fail"),
	};
	if (opts.instructions) writeFileSync(f.instr, opts.instructions);
	if (opts.extra) writeFileSync(f.extra, "1");
	const db = openDb(":memory:");
	const mgr = new McpManager(db);
	const cfg: McpServerConfig = {
		name: "crashy",
		enabled: true,
		transport: "stdio",
		command: process.execPath,
		args: [SERVER],
		env: { MCP_START_LOG: f.starts, CALL_LOG: f.calls, INSTR_FILE: f.instr, EXTRA_FILE: f.extra, MCP_FAIL_FILE: f.fail, ...opts.env },
		...opts.cfg,
	};
	mgr.add(cfg);
	await mgr.waitFor("crashy", 15_000);
	expect(mgr.info().servers[0]?.status).toBe("ready");
	const conn = () => (mgr as any).conns.get("crashy");
	const pids = () => lines(f.starts).map(Number);
	const kill = async () => {
		const pid = pids().at(-1)!;
		process.kill(pid, "SIGKILL");
		await until(() => !conn()?.client);
		return pid;
	};
	const tool = (name: string, atDispatch?: (server: string, hit: { block: string } | undefined) => string | undefined) =>
		mgr.toolDefs()[`mcp_crashy_${name}`]!.create("/", [], atDispatch ? { mcpInstructionsAtDispatch: atDispatch as any } : {});
	const close = async () => {
		await mgr.close();
		db.close();
		for (const pid of pids()) if (alive(pid)) await until(() => !alive(pid)).catch(() => {});
		rmSync(root, { recursive: true, force: true });
	};
	return { root, f, db, mgr, cfg, conn, pids, kill, tool, close };
}

describe("MCP: a connection that closes on its own (real stdio process exit)", () => {
	test("keeps the tool list, restarts once on the next calls (single-flight) and runs each call once", async () => {
		const t = await setup();
		try {
			const before = t.mgr.toolNames();
			const revision = t.mgr.catalogRevision;
			expect(t.mgr.info().servers[0]?.serverTitle).toBeTruthy();
			const pid = await t.kill();
			// Still offered and listed as ready; only the live client is gone.
			expect(t.mgr.toolNames()).toEqual(before);
			expect(t.mgr.info().servers[0]).toMatchObject({ status: "ready" });
			expect(t.mgr.info().servers[0]?.serverTitle).toBeUndefined();
			expect(t.mgr.catalogRevision).toBeGreaterThan(revision);
			expect(alive(pid)).toBe(false);

			const write = t.tool("write");
			const results = await Promise.all(["a", "b", "c"].map((x, i) => write.execute(`c${i}`, { input: x })));
			expect(results.map((r) => (r.content[0] as { text: string }).text)).toEqual(["wrote a", "wrote b", "wrote c"]);
			expect(t.pids()).toHaveLength(2); // one restart shared by the three callers
			expect(lines(t.f.calls).sort()).toEqual(["write:a", "write:b", "write:c"]);

			// The restarted connection is used as is afterwards.
			await write.execute("c4", { input: "d" });
			expect(t.pids()).toHaveLength(2);
			expect(lines(t.f.calls)).toHaveLength(4);
		} finally {
			await t.close();
		}
	}, 30_000);

	test("a call in flight when the process exits fails, is not replayed, and the next call restarts", async () => {
		const t = await setup();
		try {
			const err = await t.tool("crash").execute("c1", { input: "once" }).then(() => undefined, (e: Error) => e);
			expect(err?.message).toMatch(/connection closed during the call; it was not retried/);
			await until(() => !t.conn()?.client);
			expect(t.pids()).toHaveLength(1); // nothing restarted on its own
			expect(lines(t.f.calls)).toEqual(["crash:once"]);

			expect((await t.tool("write").execute("c2", { input: "next" })).content[0]).toEqual({ type: "text", text: "wrote next" });
			expect(t.pids()).toHaveLength(2);
			expect(lines(t.f.calls)).toEqual(["crash:once", "write:next"]); // the crashed call never ran again
		} finally {
			await t.close();
		}
	}, 30_000);

	test("the restart's new instructions go through the dispatch gate: held first, then the retry runs once", async () => {
		const t = await setup({ instructions: "Version one." });
		try {
			const seen = new Set<string>();
			const gate = (_s: string, hit: { block: string } | undefined) => {
				if (!hit || seen.has(hit.block)) return undefined;
				seen.add(hit.block);
				return `held: ${hit.block}`;
			};
			const write = t.tool("write", gate);
			expect((await write.execute("c1", { input: "a" })).content[0]).toMatchObject({ text: expect.stringContaining("Version one.") });
			expect((await write.execute("c2", { input: "a" })).content[0]).toEqual({ type: "text", text: "wrote a" });

			writeFileSync(t.f.instr, "Version two.");
			await t.kill();
			// While closed the instructions are unknown, never the stale ones.
			expect(t.mgr.serverInstructions("crashy")).toBeUndefined();
			expect(t.conn().instructionsKnown).toBe(false);
			const held = await write.execute("c3", { input: "b" });
			expect(held.isError).toBe(true);
			expect((held.content[0] as { text: string }).text).toContain("Version two.");
			expect(lines(t.f.calls)).toEqual(["write:a"]);
			expect((await write.execute("c4", { input: "b" })).content[0]).toEqual({ type: "text", text: "wrote b" });
			expect(lines(t.f.calls)).toEqual(["write:a", "write:b"]);
			expect(t.pids()).toHaveLength(2);

			// instructionsBeforeCall also restarts a closed server instead of reporting stale text.
			writeFileSync(t.f.instr, "Version three.");
			await t.kill();
			const hit = await t.mgr.instructionsBeforeCall("crashy");
			expect(hit).toMatchObject({ block: expect.stringContaining("Version three.") });
			expect(t.pids()).toHaveLength(3);
		} finally {
			await t.close();
		}
	}, 30_000);

	test("a tool the restarted server no longer lists is refused, not sent", async () => {
		const t = await setup({ extra: true });
		try {
			const extra = t.tool("extra");
			expect((await extra.execute("c1", { input: "1" })).content[0]).toEqual({ type: "text", text: "extra 1" });
			unlinkSync(t.f.extra);
			await t.kill();
			expect(t.mgr.toolNames()).toContain("mcp_crashy_extra"); // kept until the restart lists again
			await expect(extra.execute("c2", { input: "2" })).rejects.toThrow(/no longer offers the tool "extra"/);
			expect(lines(t.f.calls)).toEqual(["extra:1"]);
			expect(t.mgr.toolNames()).not.toContain("mcp_crashy_extra");
			expect((await t.tool("write").execute("c3", { input: "ok" })).content[0]).toEqual({ type: "text", text: "wrote ok" });
		} finally {
			await t.close();
		}
	}, 30_000);

	test("the current allowTools applies to the restart: a tool filtered out is refused", async () => {
		const t = await setup({ extra: true });
		try {
			const stale = t.tool("extra"); // created before the filter change (e.g. a running session's tool object)
			t.mgr.patch("crashy", { allowTools: ["write"] });
			await t.mgr.waitFor("crashy", 15_000);
			await t.kill();
			await expect(stale.execute("c1", { input: "x" })).rejects.toThrow(/no longer offers/);
			expect(lines(t.f.calls)).toEqual([]);
			expect(t.mgr.toolNames()).toEqual(["mcp_crashy_write"]);
		} finally {
			await t.close();
		}
	}, 30_000);

	test("a server that cannot start again reports the error and its tools are removed", async () => {
		const t = await setup();
		try {
			writeFileSync(t.f.fail, "1");
			await t.kill();
			await expect(t.tool("write").execute("c1", { input: "x" })).rejects.toThrow(/failed to start/);
			expect(t.mgr.info().servers[0]?.status).toBe("error");
			expect(t.mgr.toolNames()).toEqual([]);
			expect(lines(t.f.calls)).toEqual([]);
			// A reload after the cause is fixed brings it back.
			unlinkSync(t.f.fail);
			t.mgr.reload("crashy");
			await t.mgr.waitFor("crashy", 15_000);
			expect((await t.tool("write").execute("c2", { input: "back" })).content[0]).toEqual({ type: "text", text: "wrote back" });
		} finally {
			await t.close();
		}
	}, 30_000);

	test("remove, disable or a config change during the restart: no call on the old config, no leaked process", async () => {
		const t = await setup({ env: { MCP_START_DELAY_MS: "300" } });
		try {
			// Removed mid-restart.
			await t.kill();
			const pending = t.tool("write").execute("c1", { input: "removed" });
			await until(() => t.pids().length === 2);
			t.mgr.remove("crashy");
			await expect(pending).rejects.toThrow(/not connected/);
			expect(lines(t.f.calls)).toEqual([]);
			await until(() => !alive(t.pids().at(-1)!));
			expect(t.mgr.toolNames()).toEqual([]);

			// Disabled mid-restart.
			t.mgr.add(t.cfg);
			await t.mgr.waitFor("crashy", 15_000);
			await t.kill();
			const starts2 = t.pids().length;
			const pending2 = t.tool("write").execute("c2", { input: "disabled" });
			await until(() => t.pids().length === starts2 + 1);
			t.mgr.patch("crashy", { enabled: false });
			await expect(pending2).rejects.toThrow(/not connected/);
			await until(() => !alive(t.pids().at(-1)!));
			expect(t.mgr.info().servers[0]?.status).toBe("off");

			// Replaced mid-restart (other env): the call waits for and runs on the new config only.
			t.mgr.patch("crashy", { enabled: true });
			await t.mgr.waitFor("crashy", 15_000);
			await t.kill();
			const startsBefore = t.pids().length;
			const pending3 = t.tool("write").execute("c3", { input: "replaced" });
			await until(() => t.pids().length === startsBefore + 1);
			t.mgr.patch("crashy", { env: { MCP_START_DELAY_MS: "0" } });
			expect((await pending3).content[0]).toEqual({ type: "text", text: "wrote replaced" });
			expect(lines(t.f.calls)).toEqual(["write:replaced"]);
			const pids = t.pids();
			await until(() => pids.slice(0, -1).every((p) => !alive(p)));
		} finally {
			await t.close();
		}
	}, 30_000);

	test("an abort while waiting for the restart rejects that call only", async () => {
		const t = await setup({ env: { MCP_START_DELAY_MS: "300" } });
		try {
			await t.kill();
			const ac = new AbortController();
			const write = t.tool("write");
			const aborted = write.execute("c1", { input: "cancel" }, ac.signal);
			const healthy = write.execute("c2", { input: "keep" });
			await until(() => t.pids().length === 2);
			ac.abort("stop");
			await expect(aborted).rejects.toThrow("stop");
			expect((await healthy).content[0]).toEqual({ type: "text", text: "wrote keep" });
			expect(lines(t.f.calls)).toEqual(["write:keep"]);
			expect(t.pids()).toHaveLength(2);
		} finally {
			await t.close();
		}
	}, 30_000);
});

describe("MCP: closes over Streamable HTTP (SDK 1.32 fires onclose only on a local close: simulated)", () => {
	test("a closed HTTP client keeps the tools and reconnects once on the next call", async () => {
		const remote = startStatefulMcpHttp();
		remote.setInstructions("Http one.");
		const db = openDb(":memory:");
		const mgr = new McpManager(db);
		try {
			mgr.add({ name: "stateful", enabled: true, transport: "http", url: remote.url });
			await mgr.waitFor("stateful", 10_000);
			const conn = (mgr as any).conns.get("stateful");
			// Simulated: the transport's onclose (what an unexpected close would fire) via the client's own close().
			await conn.client.close();
			expect(conn.client).toBeUndefined();
			expect(mgr.toolNames()).toEqual(["mcp_stateful_shout"]);

			remote.setInstructions("Http two.");
			const asked: (string | undefined)[] = [];
			const tool = mgr.toolDefs().mcp_stateful_shout!.create("/", [], { mcpInstructionsAtDispatch: ((_s: string, hit: { block: string } | undefined) => { asked.push(hit?.block); return undefined; }) as any });
			const out = await Promise.all([tool.execute("c1", { text: "a" }), tool.execute("c2", { text: "b" })]);
			expect(out.map((r) => (r.content[0] as { text: string }).text)).toEqual(["A", "B"]);
			expect(remote.initializeCount).toBe(2);
			expect(remote.callCount).toBe(2);
			// Both calls were checked against the new connection's instructions.
			expect(asked.every((b) => b?.includes("Http two."))).toBe(true);
		} finally {
			await mgr.close();
			db.close();
			remote.stop();
		}
	}, 15_000);

	test("a call that already ran is not replayed when another call's 404 replaces the session; the 404 call retries once", async () => {
		const remote = startStatefulMcpHttp();
		const db = openDb(":memory:");
		const mgr = new McpManager(db);
		try {
			mgr.add({ name: "stateful", enabled: true, transport: "http", url: remote.url });
			await mgr.waitFor("stateful", 10_000);
			const tool = mgr.toolDefs().mcp_stateful_shout!.create("/", [], {});
			const gate = remote.holdNextCallAnswer();
			const first = tool.execute("a", { text: "written" }).then((r) => r, (e: Error) => e);
			await gate.waitUntilRan; // ran on the server, the answer is still on its way
			remote.expireAllSessions();
			expect((await tool.execute("b", { text: "expired" })).content[0]).toEqual({ type: "text", text: "EXPIRED" });
			const a = await first;
			gate.release();
			expect(a).toBeInstanceOf(Error);
			expect((a as Error).message).toMatch(/not retried and may or may not have run/);
			expect(remote.callCount).toBe(2); // "written" once, "expired" once on the new session
			expect(remote.initializeCount).toBe(2);
		} finally {
			await mgr.close();
			db.close();
			remote.stop();
		}
	}, 15_000);

	test("drop, reload and the 404 reconnect close their own clients without triggering a restart", async () => {
		const remote = startStatefulMcpHttp();
		const db = openDb(":memory:");
		const mgr = new McpManager(db);
		try {
			mgr.add({ name: "stateful", enabled: true, transport: "http", url: remote.url });
			await mgr.waitFor("stateful", 10_000);
			mgr.reload("stateful");
			await mgr.waitFor("stateful", 10_000);
			expect(remote.initializeCount).toBe(2);
			remote.expireAllSessions();
			const tool = mgr.toolDefs().mcp_stateful_shout!.create("/", [], {});
			expect((await tool.execute("c1", { text: "x" })).content[0]).toEqual({ type: "text", text: "X" });
			expect(remote.initializeCount).toBe(3);
			await Bun.sleep(50);
			expect((await tool.execute("c2", { text: "y" })).content[0]).toEqual({ type: "text", text: "Y" });
			expect(remote.initializeCount).toBe(3);
			mgr.patch("stateful", { enabled: false });
			await Bun.sleep(50);
			expect(remote.initializeCount).toBe(3);
			expect(mgr.toolNames()).toEqual([]);
		} finally {
			await mgr.close();
			db.close();
			remote.stop();
		}
	}, 15_000);
});
