import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AcpLogins, LOGIN_MARK, type AcpLoginState } from "../src/acp/login.ts";

import { copilotHandle } from "../src/acp/copilot-login.ts";
import { MOCK } from "./fake-copilot.ts";

const PAGE = "https://github.com/login/device";

function fixture() {
	const tmp = join(import.meta.dir, "../../tmp");
	mkdirSync(tmp, { recursive: true });
	const dir = mkdtempSync(join(tmp, "acp-copilot-login-"));
	const logins = new AcpLogins();
	const folder = (id: string) => join(dir, id);
	/** The profile's own folder, holding the marker files that stand in for the CLI's own conditions. */
	const profile = (id: string, ...marks: string[]) => {
		mkdirSync(folder(id), { recursive: true, mode: 0o700 });
		for (const name of marks) writeFileSync(join(folder(id), name), "");
		return folder(id);
	};
	/** A managed Copilot profile (the last argument): pipaya made the folder, so its owner may allow the file store. */
	const start = (id: string) =>
		logins.start(id, "copilot", folder(id), {
			command: process.execPath,
			args: ["-e", MOCK],
			env: { COPILOT_HOME: folder(id), GH_CONFIG_DIR: join(folder(id), "gh"), HOME: dir },
		}, true);
	/** Poll a login until `done` holds, so the framed answers of the stand-in are read as they arrive. */
	const until = async (id: string, done: (s: AcpLoginState) => boolean) => {
		for (let i = 0; i < 400; i++) {
			if (done(logins.get(id))) break;
			await Bun.sleep(10);
		}
		return logins.get(id);
	};
	/** The state as the apps would read it, including the pending file-store decision. */
	const state = (id: string) => logins.get(id);
	return {
		logins, folder, profile, start, state, until,
		close: () => { logins.close(); rmSync(dir, { force: true, recursive: true }); },
	};
}

/** Exactly the page and the code of the challenge: nothing else the CLI said becomes part of the state. */
function expectChallenge(state: AcpLoginState) {
	expect(state).toMatchObject({ status: "running", needsCode: false, url: PAGE, userCode: "ABCD-1234" });
	const seen = JSON.stringify(state);
	expect(seen).not.toMatch(/content-length|jsonrpc|flow-1|fake-bad/i);
}

test("the device-code challenge is read from the framed answers and waits for the account, not for a pasted code", async () => {
	const f = fixture();
	try {
		f.profile("a");
		const { id } = f.start("a");
		expectChallenge(await f.until(id, (s) => Boolean(s.url && s.userCode)));
		// a device sign-in never asks the owner to paste the code back: the CLI polls GitHub itself
		expect(() => f.logins.answer(id, "pasted-elsewhere")).toThrow("not waiting for a pasted code");
		expect(f.state(id).output).toEqual([]);
		expect(f.state(id).needsPlaintext).toBeUndefined();
	} finally { f.close(); }
});

test("a page that is not GitHub's device page, or a code that is not XXXX-XXXX, is never shown", async () => {
	const f = fixture();
	try {
		f.profile("url", ".fake-bad-url");
		const bad = f.start("url");
		await f.until(bad.id, s => s.status !== "running");
		// nothing whole enough to act on is offered, and half a challenge is not published either
		expect(existsSync(join(f.folder("url"), ".challenge"))).toBe(true);
		expect(f.logins.get(bad.id)).toMatchObject({ status: "error", needsCode: false });
		expect(f.logins.get(bad.id).url).toBeUndefined();
		expect(JSON.stringify(f.logins.get(bad.id))).not.toMatch(/github\.example\.test/i);
		f.profile("code", ".fake-bad-code");
		const lower = f.start("code");
		await f.until(lower.id, s => s.status !== "running");
		expect(existsSync(join(f.folder("code"), ".challenge"))).toBe(true);
		expect(f.logins.get(lower.id)).toMatchObject({ status: "error", needsCode: false });
		expect(f.logins.get(lower.id).userCode).toBeUndefined();
		expect(JSON.stringify(f.logins.get(lower.id))).not.toMatch(/abcd-1234/i);
	} finally { f.close(); }
});

test("the CLI's plaintext-consent question is a pending owner decision, and cancelling it leaves the profile untouched", async () => {
	const f = fixture();
	try {
		f.profile("a", ".fake-plaintext-required");
		const { id } = f.start("a");
		expectChallenge(await f.until(id, (s) => Boolean(s.url && s.userCode)));
		// the CLI cannot keep the token in the system keyring: the owner is asked, not told it failed
		const asking = await f.until(id, (s) => s.needsPlaintext === true);
		expect(asking).toMatchObject({ status: "running", needsPlaintext: true, needsCode: false });
		expect(asking.userCode).toBeUndefined();
		expect(asking.url).toBeUndefined();
		expect(asking.error).toBeUndefined();
		// the CLI's own wording and ids stay inside the server
		expect(JSON.stringify(asking)).not.toMatch(/plaintext-consent-required|flow-1/i);
		expect(f.logins.cancel(id).status).toBe("cancelled");
		await Bun.sleep(100);
		expect(f.state(id)).toMatchObject({ status: "cancelled" });
		expect(f.state(id).needsPlaintext).toBeUndefined();
		// no consent, no file storage: the login never wrote the CLI's settings
		expect(existsSync(join(f.folder("a"), "settings.json"))).toBe(false);
		expect(existsSync(join(f.folder("a"), LOGIN_MARK))).toBe(false);
	} finally { f.close(); }
});

test("a sign-in that ends before consent is a plain failure, not a consent question", async () => {
	const f = fixture();
	try {
		f.profile("a", ".fake-fail-after-code");
		const { id } = f.start("a");
		expectChallenge(await f.until(id, (s) => Boolean(s.url && s.userCode)));
		const ended = await f.until(id, (s) => s.status !== "running");
		expect(ended.status).toBe("error");
		expect(typeof ended.error).toBe("string");
		expect(ended.error?.length).toBeGreaterThan(0);
		expect(ended.needsPlaintext).toBeUndefined();
		expect(ended.output).toEqual([]);
		expect(JSON.stringify(ended)).not.toMatch(/ABCD-1234|github\.com\/login\/device|content-length/i);
	} finally { f.close(); }
});

test("a replacement for a stale account is selected in an isolated session that gets removed", async () => {
	const f = fixture();
	try {
		f.profile("a", ".existing", ".fake-confirm");
		const { id } = f.start("a");
		expect((await f.until(id, s => s.status !== "running")).status).toBe("done");
		expect(existsSync(join(f.folder("a"), ".cleaned"))).toBe(true);
	} finally { f.close(); }
});

test.skipIf(process.platform === "win32")("storage safety is rechecked after asking", async () => {
	const f = fixture();
	try {
		f.profile("a", ".fake-plaintext-required");
		const { id } = f.start("a");
		await f.until(id, s => !!s.needsPlaintext);
		symlinkSync("external", join(f.folder("a"), "config.json"));
		f.logins.consent(id);
		expect((await f.until(id, s => s.status !== "running")).status).toBe("error");
		expect(existsSync(join(f.folder("a"), LOGIN_MARK))).toBe(false);
	} finally { f.close(); }
});

test.skipIf(process.platform === "win32")("the private folder is rechecked when the fallback is used", async () => {
	const f = fixture();
	try {
		f.profile("a", ".fake-plaintext-required", ".fake-wait-device");
		const { id } = f.start("a");
		expect(() => f.logins.allowFallback(id)).toThrow();
		expectChallenge(await f.until(id, s => !!s.url));
		f.logins.allowFallback(id);
		symlinkSync("external", join(f.folder("a"), "config.json"));
		writeFileSync(join(f.folder("a"), ".fake-confirm"), "");
		expect((await f.until(id, s => s.status !== "running")).status).toBe("error");
		expect(existsSync(join(f.folder("a"), LOGIN_MARK))).toBe(false);
	} finally { f.close(); }
});

test("a finished sign-in writes the marker and keeps its challenge out of later views", async () => {
	const f = fixture();
	try {
		f.profile("a");
		const { id } = f.start("a");
		expectChallenge(await f.until(id, (s) => Boolean(s.url && s.userCode)));
		writeFileSync(join(f.folder("a"), ".fake-confirm"), "");
		const done = await f.until(id, (s) => s.status !== "running");
		expect(done.status).toBe("done");
		expect(existsSync(join(f.folder("a"), ".flushed"))).toBe(true);
		expect(done.url).toBeUndefined();
		expect(done.userCode).toBeUndefined();
		expect(JSON.stringify(done)).not.toMatch(/github\.com|ABCD-1234/);
		expect(existsSync(join(f.folder("a"), LOGIN_MARK))).toBe(true);
		// a cancelled sign-in writes no marker
		f.profile("b");
		const other = f.start("b");
		expect(f.logins.cancel(other.id).status).toBe("cancelled");
		await Bun.sleep(100);
		expect(existsSync(join(f.folder("b"), LOGIN_MARK))).toBe(false);
	} finally { f.close(); }
});

test("Copilot display hint requires a single available GitHub user, never a label or account id", () => {
	const user = { kind: "gitHub", host: "https://github.com", login: "octo-example", health: "available", supportsInference: true, label: "not a handle", accountId: "opaque" };
	expect(copilotHandle([user])).toBe("@octo-example");
	for (const accounts of [null, [], [null], [user, user], [user, null]]) expect(copilotHandle(accounts)).toBeUndefined();
	for (const change of [{ health: "unavailable" }, { kind: "other" }, { supportsInference: false }, { host: "https://example.org" }, { login: undefined }, { login: "a@example.org" }, { login: "a\nb" }, { login: "a".repeat(40) }]) {
		expect(copilotHandle([{ ...user, ...change }])).toBeUndefined();
	}
});
