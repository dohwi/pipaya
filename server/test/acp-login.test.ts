import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { AcpLogins, LOGIN_MARK } from "../src/acp/login.ts";

function fixture() {
	const tmp = join(import.meta.dir, "../../tmp");
	mkdirSync(tmp, { recursive: true });
	const dir = mkdtempSync(join(tmp, "acp-login-"));
	let now = 0;
	const logins = new AcpLogins(undefined, () => now);
	const other = new AcpLogins();
	const start = (id: string, kind: "claude" | "codex" = "claude", script = "setTimeout(() => {}, 60000)") =>
		logins.start(id, kind, join(dir, id), { command: process.execPath, args: ["-e", script], env: { HOME: dir } });
	return {
		logins, other, start, dir,
		advance: (ms: number) => { now += ms; },
		close: () => { logins.close(); other.close(); rmSync(dir, { force: true, recursive: true }); },
	};
}

test("the same profile resumes the same request; polling and duplicate starts never extend its five minutes", async () => {
	const f = fixture();
	try {
		const a = f.start("a");
		const b = f.start("b");
		expect(a.expiresInMs).toBe(300_000);
		expect(b.id).not.toBe(a.id);
		expect(() => f.other.get(a.id)).toThrow();
		f.advance(299_999);
		expect(f.start("a")).toMatchObject({ id: a.id, expiresInMs: 1 });
		f.advance(1);
		expect(f.logins.active("a")).toBeUndefined();
		expect(f.logins.get(a.id)).toMatchObject({ status: "error", needsCode: false });
		expect(() => f.logins.answer(a.id, "past-deadline")).toThrow();
		await Bun.sleep(100);
		expect(f.start("a").id).not.toBe(a.id);
	} finally { f.close(); }
});

test("provider failure can end sooner; a cancelled or rebound request cannot complete or accept a code", async () => {
	const f = fixture();
	try {
		const b = f.start("b");
		const a = f.start("a", "codex", 'console.log("https://example.test/auth?state=fixture\\nABCD-1234"); setTimeout(() => process.exit(1), 300)');
		for (let i = 0; i < 100 && !f.logins.get(a.id).url; i++) await Bun.sleep(10);
		expect(f.logins.get(a.id).url).toBe("https://example.test/auth?state=fixture");
		expect(() => f.logins.answer(a.id, "wrong-profile-mode")).toThrow();
		for (let i = 0; i < 100 && f.logins.get(a.id).status === "running"; i++) await Bun.sleep(10);
		const failed = f.logins.get(a.id);
		expect(failed.status).toBe("error");
		expect(failed.url).toBeUndefined();
		expect(failed.userCode).toBeUndefined();
		expect(JSON.stringify(failed)).not.toMatch(/ABCD-1234|state=fixture/);
		const racing = f.start("a", "claude", "process.exit(0)");
		expect(f.logins.cancel(racing.id).status).toBe("cancelled");
		await Bun.sleep(100);
		expect(existsSync(join(f.dir, "a", LOGIN_MARK))).toBe(false);
		expect(f.logins.get(racing.id).status).toBe("cancelled");
		f.logins.invalidate("a");
		expect(() => f.logins.get(racing.id)).toThrow();
		expect(f.logins.get(b.id).status).toBe("running");
	} finally { f.close(); }
});

test("a failed sign-in says whether it ended before or after the code", async () => {
	const f = fixture();
	try {
		const ended = async (id: string) => {
			for (let i = 0; i < 200 && f.logins.get(id).status === "running"; i++) await Bun.sleep(10);
			return f.logins.get(id).error;
		};
		expect(await ended(f.start("a", "claude", "process.exit(3)").id)).toContain("exit code 3");
		const b = f.start("b", "claude", 'process.stdin.once("data", () => { console.error("secret detail"); process.exit(1); })');
		f.logins.answer(b.id, "bad-code");
		const error = await ended(b.id);
		expect(error).toContain("after the code was entered");
		expect(error).not.toMatch(/bad-code|secret detail/);
	} finally { f.close(); }
});

test("one physical folder cannot have concurrent login processes", async () => {
	const f = fixture();
	try {
		const a = f.start("a");
		symlinkSync(join(f.dir, "a"), join(f.dir, "alias"), "junction");
		expect(() => f.start("alias")).toThrow("already using this folder");
		f.logins.cancel(a.id);
		await Bun.sleep(100);
		expect(f.start("alias").status).toBe("running");
	} finally { f.close(); }
});
