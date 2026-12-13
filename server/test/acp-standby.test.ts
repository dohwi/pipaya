import { expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpRpc } from "../src/acp/rpc.ts";
import { AcpStandby } from "../src/acp/standby.ts";

const launch = { command: process.execPath, args: [join(import.meta.dir, "fixtures/fake-acp-agent.ts")], env: {} };
const target = { profile: "one", cwd: import.meta.dir, launch };

test("standby is single-use", async () => {
	const pool = new AcpStandby();
	try {
		expect(pool.prepare(target, "claude")).toBe(true);
		const rpc = pool.take(target)!;
		try {
			expect((await rpc.initialize()).protocolVersion).toBe(1);
			expect(pool.take(target)).toBeUndefined();
		} finally { await rpc.close(); }
	} finally { await pool.clear(); }
});

for (const other of [{ profile: "two" }, { cwd: tmpdir() }, { launch: { ...launch, env: { CHANGED: "1" } } }]) {
	test(`standby is discarded on a different ${Object.keys(other)[0]}`, async () => {
		const pool = new AcpStandby();
		try {
			expect(pool.prepare(target, "claude")).toBe(true);
			expect(pool.take({ ...target, ...other })).toBeUndefined();
			expect(pool.take(target)).toBeUndefined();
		} finally { await pool.clear(); }
	});
}

test("typing renews the same CLI past the menu hint's original expiry", async () => {
	const pool = new AcpStandby(500);
	const requests = spyOn(AcpRpc.prototype, "request");
	try {
		expect(pool.prepare(target, "agy")).toBe(true);
		await Bun.sleep(300);
		expect(pool.prepare(target, "agy")).toBe(true);
		await Bun.sleep(300);
		const rpc = pool.take(target);
		expect(rpc).toBeDefined();
		await rpc?.close();
		expect(requests.mock.calls.filter(([method]) => method === "initialize")).toHaveLength(1);
	} finally { requests.mockRestore(); await pool.clear(); }
});

test("abandoned launch hints expire without a session", async () => {
	const pool = new AcpStandby(25);
	try {
		expect(pool.prepare(target, "claude")).toBe(true);
		await Bun.sleep(80);
		expect(pool.take(target)).toBeUndefined();
	} finally { await pool.clear(); }
});

test.skipIf(process.platform === "win32")("replacing a worktree at the same path invalidates standby", async () => {
	const root = mkdtempSync(join(tmpdir(), "acp-replace-"));
	const cwd = join(root, "work");
	const pool = new AcpStandby();
	try {
		mkdirSync(cwd);
		pool.prepare({ ...target, cwd }, "agy");
		renameSync(cwd, join(root, "old"));
		mkdirSync(cwd);
		expect(pool.take({ ...target, cwd })).toBeUndefined();
	} finally { await pool.clear(); rmSync(root, { recursive: true, force: true }); }
});

for (const [agent, list] of [["agy", "ok"], ["agy", "pending"], ["agy", "error"], ["agy", ""], ["codex", "ok"], ["claude", "ok"]] as const) {
	test(`${agent} (${list || "unsupported"} list): prime at most once without opening or blocking the conversation`, async () => {
		const pool = new AcpStandby();
		const spec = { ...target, launch: { ...launch, env: { FAKE_ACP_LIST: list } } };
		const requests = spyOn(AcpRpc.prototype, "request");
		try {
			expect(pool.prepare(spec, agent)).toBe(true);
			expect(pool.prepare(spec, agent)).toBe(true);
			// Wait for the same handshake as standby, not a fixed sleep or the optional list reply.
			await requests.mock.results[0]!.value;
			const rpc = pool.take(spec)!;
			try {
				await rpc.initialize();
				const opened = await rpc.request("session/new", { cwd: spec.cwd, mcpServers: [] });
				expect(opened.sessionId).toBe("fake-1");
				const prime = agent === "agy" && list;
				expect(requests.mock.calls.map(([method]) => method)).toEqual(prime ? ["initialize", "session/list", "session/new"] : ["initialize", "session/new"]);
				if (prime) expect(requests.mock.calls[1]![1]).toEqual({ cwd: spec.cwd });
			} finally { await rpc.close(); }
		} finally { requests.mockRestore(); await pool.clear(); }
	});
}
