import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpStandby } from "../src/acp/standby.ts";

const launch = { command: process.execPath, args: [join(import.meta.dir, "fixtures/fake-acp-agent.ts")], env: {} };
const target = { profile: "one", cwd: import.meta.dir, launch };

test("standby is single-use", async () => {
	const pool = new AcpStandby();
	try {
		expect(pool.prepare(target)).toBe(true);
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
			expect(pool.prepare(target)).toBe(true);
			expect(pool.take({ ...target, ...other })).toBeUndefined();
			expect(pool.take(target)).toBeUndefined();
		} finally { await pool.clear(); }
	});
}

test("abandoned launch hints expire without a session", async () => {
	const pool = new AcpStandby(25);
	try {
		expect(pool.prepare(target)).toBe(true);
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
		pool.prepare({ ...target, cwd });
		renameSync(cwd, join(root, "old"));
		mkdirSync(cwd);
		expect(pool.take({ ...target, cwd })).toBeUndefined();
	} finally { await pool.clear(); rmSync(root, { recursive: true, force: true }); }
});
