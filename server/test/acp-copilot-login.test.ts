import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { AcpLoginState } from "../src/acp/login.ts";
import { AcpLogins } from "../src/acp/login.ts";

/**
 * `copilot login --device-code`, as far as the server cares: the CLI prints "https://github.com/login/device" and an
 * `XXXX-XXXX` code (in either order, through colour and hyperlinks, possibly split across chunks and streams) and then
 * waits for the account. Everything here is a stand-in process; no CLI and no account are involved.
 */

const PAGE = "https://github.com/login/device";
const HOLD = "setTimeout(() => {}, 60000)";
const ansi = (s: string) => `\u001b[1m${s}\u001b[0m`;
const log = (text: string) => `console.log(${JSON.stringify(text)});`;
const write = (text: string) => `process.stdout.write(${JSON.stringify(text)});`;
/** Output that is not the challenge: the parse has to pick it out of the rest. */
const NOISE = [
	log("Welcome to GitHub Copilot CLI"),
	log("Account: copilot@example — docs: https://docs.github.com/copilot"),
	log("Previous code NoN-0000 was reported twice at https://example.test/issues/NON-0000"),
].join("\n");
/** A pause, so the paced output really arrives as separate chunks. */
const sleep = () => `setTimeout(() => {`;

function fixture() {
	const tmp = join(import.meta.dir, "../../tmp");
	mkdirSync(tmp, { recursive: true });
	const dir = mkdtempSync(join(tmp, "acp-copilot-login-"));
	const logins = new AcpLogins();
	const start = (id: string, script: string) =>
		logins.start(id, "copilot", join(dir, id), { command: process.execPath, args: ["-e", script], env: { HOME: dir } });
	/** Poll a login until `done` holds, so the paced output of the stand-in is read as it is printed. */
	const until = async (id: string, done: (s: AcpLoginState) => boolean) => {
		for (let i = 0; i < 400; i++) {
			if (done(logins.get(id))) break;
			await Bun.sleep(10);
		}
		return logins.get(id);
	};
	return {
		logins, start, until,
		close: () => { logins.close(); rmSync(dir, { force: true, recursive: true }); },
	};
}

/** Exactly the page and the code: no other link or word from the CLI's output becomes part of the challenge. */
function expectChallenge(state: AcpLoginState, code: string) {
	expect(state).toMatchObject({ status: "running", needsCode: false, url: PAGE, userCode: code });
	expect(JSON.stringify(state)).not.toMatch(/docs\.github|example\.test|copilot@example|Account/i);
}

test("the page then the code, and the code then the page: both are read out of coloured, noisy output", async () => {
	const f = fixture();
	try {
		const cases = [
			// what `copilot login --device-code` prints today: the link in one sentence, the code in the next line
			`${log(`Please open ${ansi(PAGE)} in your browser.`)}
			${log(" ")}
			${log(`Then enter this one-time code: ${ansi("ABCD-1234")}. It expires in 15 minutes.`)}`,
			// and the same information the other way round
			`${log(`Your one-time code: ${ansi("WXYZ-9876")}`)}
			${log(`Open ${ansi(PAGE)} to sign in; press enter here when you are done.`)}`,
		];
		for (const [i, challenge] of cases.entries()) {
			const { id } = f.start(`a${i}`, `${NOISE}\n${challenge}\n${HOLD}`);
			const state = await f.until(id, (s) => Boolean(s.url && s.userCode));
			expectChallenge(state, i === 0 ? "ABCD-1234" : "WXYZ-9876");
			// a device sign-in is never asked to paste a code back: the CLI waits for the account itself
			expect(() => f.logins.answer(id, "pasted-elsewhere")).toThrow("not waiting for a pasted code");
		}
	} finally { f.close(); }
});

test("a challenge split across chunks, streams and escape sequences is put together before it is shown", async () => {
	const f = fixture();
	try {
		const { id } = f.start("a", `${NOISE}
			${write("\u001b[36mYour one-time code: AB")}
			${sleep()}
				// the code and the page both end in the middle of a chunk, and a hyperlink wraps the code
				${write(`CD-5678\u001b]8;;https://example.test/help\u0007 \u001b[0m`)}
				process.stderr.write("open https://github.com/log");
				${sleep()}
					console.error("in/device\u001b]8;;\u0007 and confirm there");
					${HOLD}
				}, 80);
			}, 80);`);
		// while either half is unfinished nothing is offered
		await Bun.sleep(120);
		const split = f.logins.get(id);
		expect(split.url).toBeUndefined();
		expect(split.userCode).toBeUndefined();
		expect(JSON.stringify(split)).not.toMatch(/github|ABCD/);
		expectChallenge(await f.until(id, (s) => Boolean(s.url && s.userCode)), "ABCD-5678");
	} finally { f.close(); }
});

test("another link, a lookalike page and a code-shaped token in a link are not the challenge", async () => {
	const f = fixture();
	try {
		const { id } = f.start("a", `${NOISE}
			${log("Help: https://docs.github.com/login/device-help or https://github.com.example.test/login/device")}
			${log("Reports: https://example.test/issues/ABCD-1234 and ab12-cd34")}
			${sleep()}
				${log(`Visit ${ansi(`(${PAGE})`)} and enter ${ansi("QWER-ASDF")}.`)}
				${HOLD}
			}, 150);`);
		// the earlier lines are in the stream before the challenge, and none of them was taken
		await Bun.sleep(120);
		expect(f.logins.get(id).url).toBeUndefined();
		expect(f.logins.get(id).userCode).toBeUndefined();
		expectChallenge(await f.until(id, (s) => Boolean(s.url && s.userCode)), "QWER-ASDF");
	} finally { f.close(); }
});

test("a code printed without the page, or the page alone, never becomes a half challenge", async () => {
	const f = fixture();
	try {
		// the code arrives, the page never does: still no challenge to show
		const alone = f.start("a", `${log(`Enter ${ansi("ABCD-1234")} at the sign-in page`)}\n${HOLD}`);
		await Bun.sleep(300);
		expect(alone && f.logins.get(alone.id)).toMatchObject({ status: "running", needsCode: false });
		expect(f.logins.get(alone.id).url).toBeUndefined();
		expect(f.logins.get(alone.id).userCode).toBeUndefined();
		// and the page without a whole code: the unfinished code is not offered
		const half = f.start("b", `${write("Your code: ABCD-12")}\n${write(`then open ${PAGE} `)}\n${HOLD}`);
		await Bun.sleep(300);
		expect(f.logins.get(half.id).url).toBe(PAGE);
		expect(f.logins.get(half.id).userCode).toBeUndefined();
	} finally { f.close(); }
});

test("a finished Copilot sign-in keeps the page and the code out of later views", async () => {
	const f = fixture();
	try {
		const { id } = f.start("a", `${log(`${PAGE} — code ABCD-1234`)}
			setTimeout(() => process.exit(0), 300);
			${HOLD}`);
		expectChallenge(await f.until(id, (s) => Boolean(s.url && s.userCode)), "ABCD-1234");
		const ended = await f.until(id, (s) => s.status !== "running");
		expect(ended.status).toBe("done");
		expect(ended.url).toBeUndefined();
		expect(ended.userCode).toBeUndefined();
		expect(JSON.stringify(ended)).not.toMatch(/github\.com|ABCD-1234/);
	} finally { f.close(); }
});

test("Codex keeps its own device sign-in: any https link and the code after it", async () => {
	const tmp = join(import.meta.dir, "../../tmp");
	mkdirSync(tmp, { recursive: true });
	const dir = mkdtempSync(join(tmp, "acp-codex-login-"));
	const logins = new AcpLogins();
	try {
		const state = logins.start("a", "codex", dir, {
			command: process.execPath,
			env: { HOME: dir },
			// a fresh link each time, and a longer code: the Copilot page is not what Codex prints
			args: ["-e", `console.log("https://auth.example.test/device?code=ABCD-1234\\nABCD-EFGHI"); ${HOLD}`],
		});
		let running = state;
		for (let i = 0; i < 100 && !running.userCode; i++) {
			await Bun.sleep(10);
			running = logins.get(state.id);
		}
		expect(running).toMatchObject({ needsCode: false, url: "https://auth.example.test/device?code=ABCD-1234", userCode: "ABCD-EFGHI" });
	} finally {
		logins.close();
		rmSync(dir, { force: true, recursive: true });
	}
});
