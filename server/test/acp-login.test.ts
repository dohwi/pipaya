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
	const start = (id: string, kind: "claude" | "agy" | "codex" = "claude", script = "setTimeout(() => {}, 60000)") =>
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

// Unrelated startup notifications and stderr text must never become the sign-in page or complete a login.
function codex(mode: string) {
	return `
	const mode = ${JSON.stringify(mode)};
	const send = value => console.log(JSON.stringify(value));
	const complete = (loginId, success) => send({ method: "account/login/completed", params: { loginId, success, error: "private-detail" } });
	console.error("https://example.test/irrelevant ABCD-1234");
	let ready = false;
	require("node:readline").createInterface({input:process.stdin}).on("line", line => {
		const { method, params, id } = JSON.parse(line);
		if (method === "initialize") return send({ id, result: {} });
		if (method === "initialized") { ready = true; return; }
		if (!ready || method !== "account/login/start" || params.type !== "chatgptDeviceCode") process.exit(2);
		const verificationUrl = mode === "invalid" ? "https://example.test/" : "https://auth.openai.com/codex/device";
		const response = JSON.stringify({ id, result: { type: params.type, loginId: "mine", userCode: "ABCD-EFGHI", verificationUrl } });
		process.stdout.write(response.slice(0, 20));
		setTimeout(() => {
			console.log(response.slice(20));
			complete("stale", true);
			if (mode === "exit") process.exit(0);
			if (mode !== "hold") setTimeout(() => complete("mine", mode !== "denied"), 200);
		}, 5);
	});
	process.stdin.on("end", () => {
		process.stdout.write(JSON.stringify({method:"account/updated",params:{padding:"x".repeat(256 * 1024)}}) + "\\n", () => process.exit(mode === "write-error" ? 3 : 0));
	});`;
}

for (const mode of ["ok", "invalid", "exit", "write-error", "hold"]) test(`Codex device sign-in: ${mode}`, async () => {
	const f = fixture();
	try {
		const { id } = f.start("c", "codex", codex(mode));
		const get = () => f.logins.get(id);
		for (let i = 0; i < 200 && get().status === "running"; i++) {
			if (get().url) {
				expect(mode).not.toBe("invalid");
				expect(get()).toMatchObject({ needsCode: false, url: "https://auth.openai.com/codex/device", userCode: "ABCD-EFGHI" });
				if (mode === "hold") { f.logins.cancel(id); break; }
			}
			await Bun.sleep(10);
		}
		expect(get().status).toBe(mode === "ok" ? "done" : mode === "hold" ? "cancelled" : "error");
		expect(JSON.stringify(get())).not.toMatch(/ABCD|private-detail|https:/);
		expect(existsSync(join(f.dir, "c", LOGIN_MARK))).toBe(mode === "ok");
	} finally { f.close(); }
});

test("provider failure can end sooner; a cancelled or rebound request cannot complete or accept a code", async () => {
	const f = fixture();
	try {
		const b = f.start("b");
		const a = f.start("a", "codex", codex("denied"));
		for (let i = 0; i < 100 && !f.logins.get(a.id).url; i++) await Bun.sleep(10);
		expect(f.logins.get(a.id).url).toBe("https://auth.openai.com/codex/device");
		expect(() => f.logins.answer(a.id, "wrong-profile-mode")).toThrow();
		for (let i = 0; i < 100 && f.logins.get(a.id).status === "running"; i++) await Bun.sleep(10);
		const failed = f.logins.get(a.id);
		expect(failed.status).toBe("error");
		expect(failed.url).toBeUndefined();
		expect(failed.userCode).toBeUndefined();
		expect(JSON.stringify(failed)).not.toMatch(/ABCD-EFGHI|private-detail/);
		// The denial is visible before the child exits. Its directory stays locked until then;
		// only the unrelated login b should still hold a directory before we reuse a.
		for (let i = 0; i < 200 && f.logins["directories"].size > 1; i++) await Bun.sleep(10);
		expect(f.logins["directories"].size).toBe(1);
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
