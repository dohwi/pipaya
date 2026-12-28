import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp, type App } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import { autoTitle, detectPtySupport, detectShells, foreground, isPowerShell, POWERSHELL_PIPE_LOOP, parseWindowsBuild, scanOscTitle, Scrollback, shellArgs, shellEnv, stripEscapes } from "../src/terminals.ts";

const TOKEN = "terminal-test-token-0123456789abcdef";
let dir: string;
let app: App;
let base: string;

beforeAll(async () => {
	dir = realpathSync(mkdtempSync(join(tmpdir(), "pipaya-term-")));
	// Use an in-memory DB so afterAll strictly tests terminal cwd/child handle release rather than SQLite file handles.
	const cfg: Config = { host: "127.0.0.1", port: 0, dataDir: dir, dbPath: ":memory:", token: TOKEN, workspaceRoot: dir, logLevel: "silent" };
	app = await buildApp(cfg, { home: dir, builtinSkills: false, extensionDirs: [], selfUpdate: { env: { PIPAYA_SELF_UPDATE: "0" } } });
	await app.server.listen({ host: "127.0.0.1", port: 0 });
	const addr = app.server.server.address() as { port: number };
	base = `http://127.0.0.1:${addr.port}`;
});
afterAll(async () => {
	await app.close();
	rmSync(dir, { recursive: true, force: true });
});

const api = async (method: string, path: string, body?: unknown) => {
	const res = await fetch(base + path, {
		method,
		headers: { Authorization: `Bearer ${TOKEN}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
		body: body !== undefined ? JSON.stringify(body) : undefined,
	});
	return { status: res.status, json: (await res.json().catch(() => null)) as any };
};

/** A plain POSIX shell from the server's own list (keeps the user's rc files out of the test). */
const sh = async () => {
	const shells = (await api("GET", "/terminals/info")).json.shells as { name: string; path: string }[];
	return (shells.find((s) => s.name === "sh") ?? shells.find((s) => s.name === "bash") ?? shells[0])!.path;
};

const until = async (check: () => boolean, ms = 5000) => {
	for (let t = 0; t < ms; t += 20) {
		if (check()) return;
		await Bun.sleep(20);
	}
	throw new Error("timed out");
};

function attach(id: string) {
	const ws = new WebSocket(`${base.replace("http", "ws")}/terminals/${id}/ws?token=${TOKEN}`);
	ws.binaryType = "arraybuffer";
	const decoder = new TextDecoder();
	const state = { text: "", frames: [] as any[], closed: false };
	ws.onmessage = (m) => {
		if (typeof m.data === "string") state.frames.push(JSON.parse(m.data));
		else state.text += decoder.decode(m.data as ArrayBuffer, { stream: true });
	};
	ws.onclose = () => (state.closed = true);
	const open = new Promise((r, j) => ((ws.onopen = r), (ws.onerror = j)));
	return { ws, state, open };
}

describe("helpers", () => {
	test("shells: PowerShell first on Windows, $SHELL first elsewhere", () => {
		const fakeSh = join(dir, "sh");
		writeFileSync(fakeSh, "");
		const which = (c: string) => ({ pwsh: "C:\\pwsh.exe", powershell: "C:\\powershell.exe", cmd: "C:\\cmd.exe", bash: "/bin/bash", sh: fakeSh })[c] ?? null;
		expect(detectShells("win32", {}, which).map((s) => s.name)).toEqual(["PowerShell", "Windows PowerShell", "Command Prompt"]);
		expect(detectShells("win32", {}, (c) => (c === "pwsh" ? null : which(c)))[0]!.path).toBe("C:\\powershell.exe");
		expect(detectShells("linux", { SHELL: fakeSh }, which).map((s) => s.path)).toEqual([fakeSh, "/bin/bash"]);
	});
	test("PowerShell starts in UTF-8; POSIX shells as login shells; cmd echoes under ConPTY", () => {
		const pipe = shellArgs("C:\\Windows\\powershell.exe", false);
		expect(pipe).toContain("-EncodedCommand");
		expect(Buffer.from(pipe.at(-1)!, "base64").toString("utf16le")).toBe(POWERSHELL_PIPE_LOOP);
		const psPty = shellArgs("pwsh", true).join(" ");
		expect(psPty).toContain("UTF8Encoding");
		expect(psPty).toContain("$OutputEncoding");
		expect(shellArgs("C:\\Windows\\System32\\cmd.exe", true)).toEqual(["/K", "chcp 65001>nul"]);
		expect(shellArgs("C:\\Windows\\System32\\cmd.exe", false)).toEqual(["/Q", "/K", "chcp 65001>nul"]);
		expect(shellArgs("/bin/bash", true)).toEqual(["-l"]);
	});
	test("Windows build parsing and PTY capability detection", () => {
		expect(parseWindowsBuild("10.0.22631")).toBe(22631);
		expect(parseWindowsBuild("10.0.19045")).toBe(19045);
		expect(parseWindowsBuild("10.0.0")).toBeUndefined();
		expect(parseWindowsBuild("6.8.0-55-generic")).toBeUndefined();
		expect(parseWindowsBuild("")).toBeUndefined();
		expect(detectPtySupport("linux", "linux")).toBe(true);
		expect(detectPtySupport("win32", "linux")).toBe(true);
		expect(detectPtySupport("win32", "win32", () => true)).toBe(true);
		expect(detectPtySupport("win32", "win32", () => false)).toBe(false);
	});
	test("escape sequences never reach a shell over pipes", () => {
		expect(stripEscapes("\x1b[A\x1b[A")).toBe("");
		expect(stripEscapes("ls\x1b[D\x1b[1;5C\x1bOP\r")).toBe("ls\r");
		expect(stripEscapes("한글\r")).toBe("한글\r");
	});
	test("PowerShell over pipes runs its own UTF-8 prompt loop", () => {
		expect(isPowerShell("C:\\Windows\\System32\\powershell.exe")).toBe(true);
		expect(isPowerShell("pwsh")).toBe(true);
		expect(isPowerShell("/bin/bash")).toBe(false);
		expect(POWERSHELL_PIPE_LOOP).toContain("UTF8Encoding");
		expect(POWERSHELL_PIPE_LOOP).toContain("2>&1");
		expect(POWERSHELL_PIPE_LOOP).toContain("IncompleteInput");
	});
	test("the server token never reaches a shell", () => {
		const env = shellEnv({ PIPAYA_TOKEN: "x", pipaya_secret: "y", PATH: "/bin", PIPAYA_PORT: "1" });
		expect(env.PIPAYA_TOKEN).toBeUndefined();
		expect(env.pipaya_secret).toBeUndefined();
		expect(env.PATH).toBe("/bin");
		expect(env.TERM).toBe("xterm-256color");
	});
	test("a title the shell sets (OSC 0 / 2) is read, also when split across chunks", () => {
		expect(scanOscTitle("a\x1b]0;user@host: ~/app\x07b")).toEqual({ title: "user@host: ~/app", carry: "" });
		expect(scanOscTitle("\x1b]2;one\x1b\\ \x1b]0;two\x07").title).toBe("two");
		const first = scanOscTitle("out\x1b]0;vim no");
		expect(first).toEqual({ title: null, carry: "\x1b]0;vim no" });
		expect(scanOscTitle(first.carry + "tes.md\x07").title).toBe("vim notes.md");
		expect(scanOscTitle("plain text").title).toBeNull();
	});
	test("an unnamed terminal is titled by what runs in it", () => {
		const base = { shell: "zsh", osc: null, shellPid: 10 };
		expect(autoTitle({ ...base, fg: { pid: 10, argv: ["-zsh"], cwd: "/home/u/app" } })).toBe("zsh · app");
		expect(autoTitle({ ...base, fg: { pid: 42, argv: ["/usr/bin/vim", "-p", "/home/u/app/notes.md"], cwd: "/home/u/app" } })).toBe("vim notes.md");
		expect(autoTitle({ ...base, fg: { pid: 43, argv: ["bun", "run", "dev", "--host"], cwd: null } })).toBe("bun run dev");
		expect(autoTitle({ ...base, osc: "htop", fg: null })).toBe("htop");
		expect(autoTitle({ ...base, fg: null })).toBe("zsh");
	});
	test.skipIf(process.platform !== "linux")("the foreground process is read from /proc", () => {
		const fg = foreground(process.pid);
		expect(fg?.argv.length).toBeGreaterThan(0);
		expect(foreground(2 ** 30)).toBeNull();
	});
	test("scrollback keeps only the tail", () => {
		const s = new Scrollback(10);
		s.push(new TextEncoder().encode("hello "));
		s.push(new TextEncoder().encode("world, again"));
		expect(new TextDecoder().decode(s.bytes())).toBe("rld, again");
	});
});

describe.skipIf(process.platform === "win32")("terminals API", () => {
	test("info names the platform and a shell", async () => {
		const r = await api("GET", "/terminals/info");
		expect(r.status).toBe(200);
		expect(r.json.platform).toBe(process.platform);
		expect(r.json.pty).toBe(true);
		expect(r.json.shell?.path).toBeTruthy();
	});

	test("open, type, resize, re-attach, close", async () => {
		const made = await api("POST", "/terminals", { shell: await sh(), cols: 90, rows: 20 });
		expect(made.status).toBe(201);
		const id = made.json.id as string;
		expect(id.startsWith("term_")).toBe(true);
		expect(made.json.cwd).toBe(dir);
		expect((await api("GET", "/terminals")).json.terminals.map((t: { id: string }) => t.id)).toContain(id);
		expect((await api("GET", "/server/update")).json.restartBlocker).toBe("terminal");

		const a = attach(id);
		await a.open;
		await until(() => a.state.frames.some((f) => f.type === "hello"));
		a.ws.send(JSON.stringify({ type: "input", data: "echo pi$((1+2))ya\r" }));
		await until(() => a.state.text.includes("pi3ya"));
		a.ws.send(JSON.stringify({ type: "resize", cols: 123, rows: 30 }));
		await Bun.sleep(50);
		a.ws.send(JSON.stringify({ type: "input", data: "stty size\r" }));
		await until(() => a.state.text.includes("30 123"));
		a.ws.close();

		// A second viewer sees what was already on screen, marked as a replay; the first one answers the shell's own queries.
		const b = attach(id);
		await b.open;
		await until(() => b.state.text.includes("pi3ya"));
		const replay = (v: typeof a) => (v.state.frames.find((f) => f.type === "hello") as { replay?: boolean }).replay;
		expect(replay(a)).toBe(false);
		expect(replay(b)).toBe(true);

		// unnamed: the title follows what runs in it (here the shell in its folder), until the user names it
		for (let i = 0; i < 150 && !String((await api("GET", "/terminals")).json.terminals.find((t: { id: string }) => t.id === id)?.title).includes("·"); i++) await Bun.sleep(20);
		const shell = (await api("GET", "/terminals")).json.terminals.find((t: { id: string }) => t.id === id)?.title as string;
		if (process.platform === "linux") expect(shell).toContain(dir.split("/").pop()!);
		const renamed = await api("PATCH", `/terminals/${id}`, { title: "빌드" });
		expect(renamed.json.title).toBe("빌드");
		await Bun.sleep(1700);
		expect((await api("GET", "/terminals")).json.terminals.find((t: { id: string }) => t.id === id)?.title).toBe("빌드");

		expect((await api("DELETE", `/terminals/${id}`)).status).toBe(200);
		await until(() => b.state.closed);
		expect(b.state.frames.some((f) => f.type === "exit")).toBe(true);
		for (let i = 0; i < 100 && (await api("GET", "/terminals")).json.terminals.some((t: { id: string }) => t.id === id); i++) await Bun.sleep(20);
		expect((await api("GET", "/terminals")).json.terminals.some((t: { id: string }) => t.id === id)).toBe(false);
		expect((await api("DELETE", `/terminals/${id}`)).status).toBe(404);
	});

	test("the socket needs the token", async () => {
		const made = await api("POST", "/terminals", { shell: await sh() });
		const res = await fetch(`${base}/terminals/${made.json.id}/ws`);
		expect(res.status).toBe(401);
		await api("DELETE", `/terminals/${made.json.id}`);
	});

	test("a missing directory or unknown shell is refused", async () => {
		expect((await api("POST", "/terminals", { cwd: join(dir, "nope") })).status).toBe(400);
		expect((await api("POST", "/terminals", { shell: "/usr/bin/evil" })).status).toBe(400);
	});

	test("a terminal can share a group with a session, and leaves it when it exits", async () => {
		const s = await api("POST", "/sessions", {});
		// Sessions need a model; without one configured the server refuses, so only check when it worked.
		const t = await api("POST", "/terminals", { shell: await sh() });
		const t2 = await api("POST", "/terminals", { shell: await sh() });
		const other = s.status === 201 ? s.json.id : t2.json.id;
		const g = await api("POST", "/groups", { layout: { type: "split", dir: "row", ratio: 0.5, a: { type: "pane", sessionId: other }, b: { type: "pane", sessionId: t.json.id } } });
		expect(g.status).toBe(201);
		await api("DELETE", `/terminals/${t.json.id}`);
		for (let i = 0; i < 100; i++) {
			const list = (await api("GET", "/groups")).json.groups as { id: string }[];
			if (!list.some((x) => x.id === g.json.id)) break;
			await Bun.sleep(30);
		}
		expect(((await api("GET", "/groups")).json.groups as { id: string }[]).some((x) => x.id === g.json.id)).toBe(false);
		await api("DELETE", `/terminals/${t2.json.id}`);
	});
});

describe.skipIf(process.platform !== "win32")("windows ConPTY terminals API", () => {
	// ConPTY re-encodes screen updates with VT escapes; strip CSI/OSC sequences when asserting visible output.
	const plain = (s: string) => s.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g, "");
	const conPtyReady = process.platform === "win32" && detectPtySupport("win32");

	test("info reports win32 ConPTY with build number", async () => {
		const r = await api("GET", "/terminals/info");
		expect(r.status).toBe(200);
		expect(r.json.platform).toBe("win32");
		// On pinned CI runners (windows-2022 + Bun 1.3.14), ConPTY must be available; elsewhere match host capability.
		expect(r.json.pty).toBe(process.env.CI === "true" ? true : conPtyReady);
		expect(r.json.windowsBuild).toBeGreaterThan(0);
		expect(r.json.shell?.path).toBeTruthy();
	});

	test.skipIf(!conPtyReady)("PowerShell ConPTY handles arrow keys, UTF-8, resize, re-attach and close without CLIXML", async () => {
		const made = await api("POST", "/terminals", { cols: 90, rows: 24 });
		expect(made.status).toBe(201);
		expect(made.json.pty).toBe(true);
		const id = made.json.id as string;

		const a = attach(id);
		try {
			await a.open;
			expect((await api("GET", "/server/update")).json.restartBlocker).toBe("terminal");
			await until(() => a.state.frames.some((f) => f.type === "hello"));
			await until(() => plain(a.state.text).includes("PS "), 15_000);

			// Basic command execution + no pipe-mode CLIXML noise
			a.ws.send(JSON.stringify({ type: "input", data: 'Write-Output "pi$(1+2)ya"\r' }));
			await until(() => plain(a.state.text).includes("pi3ya"), 15_000);
			expect(a.state.text).not.toContain("#< CLIXML");

			// Up Arrow recalls the previous command via PSReadLine
			const beforeUp = a.state.text.length;
			a.ws.send(JSON.stringify({ type: "input", data: 'Write-Output ("hist-" + (40+2))\r' }));
			await until(() => {
				const tail = plain(a.state.text.slice(beforeUp));
				const idx = tail.indexOf("hist-42");
				return idx >= 0 && tail.indexOf("PS ", idx) > idx;
			}, 15_000);
			await Bun.sleep(150);
			const afterFirst = a.state.text.length;
			a.ws.send(JSON.stringify({ type: "input", data: "\x1b[A" }));
			await Bun.sleep(200);
			a.ws.send(JSON.stringify({ type: "input", data: "\r" }));
			await until(() => plain(a.state.text.slice(afterFirst)).includes("hist-42"), 15_000);

			// Left Arrow moves cursor inside the current line for editing
			await until(() => {
				const tail = plain(a.state.text.slice(afterFirst));
				const idx = tail.indexOf("hist-42");
				return idx >= 0 && tail.indexOf("PS ", idx) > idx;
			}, 15_000);
			await Bun.sleep(150);
			const beforeLeft = a.state.text.length;
			a.ws.send(JSON.stringify({ type: "input", data: 'Write-Output "abef"' }));
			await Bun.sleep(200);
			a.ws.send(JSON.stringify({ type: "input", data: "\x1b[D\x1b[D\x1b[D" }));
			await Bun.sleep(150);
			a.ws.send(JSON.stringify({ type: "input", data: "cd\r" }));
			await until(() => plain(a.state.text.slice(beforeLeft)).includes("abcdef"), 15_000);

			// UTF-8 Korean round-trip
			a.ws.send(JSON.stringify({ type: "input", data: 'Write-Output ("한글" + "터미널")\r' }));
			await until(() => plain(a.state.text).includes("한글터미널"), 15_000);

			// Resize updates the ConPTY window size
			a.ws.send(JSON.stringify({ type: "resize", cols: 123, rows: 31 }));
			await Bun.sleep(200);
			a.ws.send(JSON.stringify({ type: "input", data: 'Write-Output "SZ:$($Host.UI.RawUI.WindowSize.Width)x$($Host.UI.RawUI.WindowSize.Height)"\r' }));
			await until(() => plain(a.state.text).includes("SZ:123x31"), 15_000);
			a.ws.close();

			// Re-attaching viewer sees scrollback
			const b = attach(id);
			await b.open;
			await until(() => plain(b.state.text).includes("pi3ya"), 10_000);

			// Clean close
			expect((await api("DELETE", `/terminals/${id}`)).status).toBe(200);
			await until(() => b.state.closed, 10_000);
			expect(b.state.frames.some((f) => f.type === "exit")).toBe(true);
			for (let i = 0; i < 100 && (await api("GET", "/terminals")).json.terminals.some((t: { id: string }) => t.id === id); i++) await Bun.sleep(30);
			expect((await api("GET", "/terminals")).json.terminals.some((t: { id: string }) => t.id === id)).toBe(false);
		} finally {
			a.ws.close();
			await api("DELETE", `/terminals/${id}`).catch(() => {});
		}
	}, 60_000);

	test.skipIf(!conPtyReady)("cmd.exe ConPTY shows its prompt and runs commands", async () => {
		const shells = (await api("GET", "/terminals/info")).json.shells as { name: string; path: string }[];
		const cmd = shells.find((s) => /cmd(?:\.exe)?$/i.test(s.path));
		expect(cmd).toBeDefined();
		const made = await api("POST", "/terminals", { shell: cmd!.path, cols: 80, rows: 24 });
		expect(made.status).toBe(201);
		expect(made.json.pty).toBe(true);
		const a = attach(made.json.id);
		try {
			await a.open;
			await until(() => plain(a.state.text).includes(">"), 10_000);
			a.ws.send(JSON.stringify({ type: "input", data: "echo cmd-^conpty-ok\r" }));
			await until(() => plain(a.state.text).includes("cmd-conpty-ok"), 10_000);
		} finally {
			a.ws.close();
			expect((await api("DELETE", `/terminals/${made.json.id}`)).status).toBe(200);
			await until(() => a.state.closed, 10_000).catch(() => {});
			for (let i = 0; i < 100 && (await api("GET", "/terminals")).json.terminals.some((t: { id: string }) => t.id === made.json.id); i++) await Bun.sleep(30);
		}
	}, 30_000);

	test.skipIf(!conPtyReady)("normal shell exit releases its working directory immediately without retries", async () => {
		const cwd = realpathSync(mkdtempSync(join(dir, "normal-exit-")));
		const made = await api("POST", "/terminals", { cwd, cols: 90, rows: 24 });
		expect(made.status).toBe(201);
		expect(made.json.pty).toBe(true);
		const id = made.json.id as string;
		const a = attach(id);
		try {
			await a.open;
			await until(() => a.state.frames.some((f) => f.type === "hello"));
			await until(() => plain(a.state.text).includes("PS "), 15_000);
			a.ws.send(JSON.stringify({ type: "input", data: "exit\r" }));
			await until(() => a.state.closed, 15_000);
			expect(a.state.frames.some((f) => f.type === "exit")).toBe(true);
			for (let i = 0; i < 100 && (await api("GET", "/terminals")).json.terminals.some((t: { id: string }) => t.id === id); i++) await Bun.sleep(30);
			expect((await api("GET", "/terminals")).json.terminals.some((t: { id: string }) => t.id === id)).toBe(false);
			// No retries: normal exit must release the working directory handle immediately.
			rmSync(cwd, { recursive: true, force: true });
		} finally {
			a.ws.close();
			await api("DELETE", `/terminals/${id}`).catch(() => {});
		}
	}, 30_000);

	test.skipIf(!conPtyReady)("closing a Windows ConPTY terminal terminates its foreground child process", async () => {
		const cwd = realpathSync(mkdtempSync(join(dir, "pty-child-")));
		const made = await api("POST", "/terminals", { cwd, cols: 90, rows: 24 });
		expect(made.status).toBe(201);
		expect(made.json.pty).toBe(true);
		const id = made.json.id as string;
		const a = attach(id);
		let kidPid = 0;
		try {
			await a.open;
			await until(() => a.state.frames.some((f) => f.type === "hello"));
			await until(() => plain(a.state.text).includes("PS "), 15_000);
			a.ws.send(JSON.stringify({ type: "input", data: 'bun -e "console.log(\'KID:\' + process.pid); setInterval(() => {}, 1000)"\r' }));
			await until(() => /KID:(\d+)/.test(plain(a.state.text)), 15_000);
			kidPid = Number(/KID:(\d+)/.exec(plain(a.state.text))![1]);
			expect(kidPid).toBeGreaterThan(0);

			expect((await api("DELETE", `/terminals/${id}`)).status).toBe(200);
			await until(() => a.state.closed, 10_000);
			// The foreground child process must exit as well (no orphaned process left behind).
			await until(() => {
				try {
					process.kill(kidPid, 0);
					return false;
				} catch {
					return true;
				}
			}, 10_000);
			kidPid = 0;
			rmSync(cwd, { recursive: true, force: true });
		} finally {
			a.ws.close();
			await api("DELETE", `/terminals/${id}`).catch(() => {});
			if (kidPid > 0) {
				try {
					process.kill(kidPid, "SIGKILL");
				} catch {
					/* already dead */
				}
			}
		}
	}, 40_000);

	test("pipe fallback (pty: false) runs PowerShell, terminates child processes, and releases cwd on Windows", async () => {
		const { TerminalManager } = await import("../src/terminals.ts");
		const { EventBus } = await import("../src/events.ts");
		const { openDb } = await import("../src/db.ts");
		const cwd = realpathSync(mkdtempSync(join(dir, "pipe-fb-")));
		const db = openDb(":memory:");
		const manager = new TerminalManager(new EventBus(db), { enabled: true, defaultWorkdir: () => cwd, pty: false });
		expect(manager.support().pty).toBe(false);
		let out = "";
		let exited = false;
		let kidPid = 0;
		const decoder = new TextDecoder();
		const info = manager.create({});
		expect(info.pty).toBe(false);
		const attached = manager.attach(info.id, {
			output: (chunk) => {
				out += decoder.decode(chunk, { stream: true });
			},
			exit: () => {
				exited = true;
			},
		});
		try {
			await until(() => out.includes("PS "), 15_000);
			manager.write(info.id, '\x1b[AWrite-Output ("fb-" + (20+22))\r');
			await until(() => out.includes("fb-42"), 15_000);
			manager.write(info.id, 'bun -e "console.log(\'PKID:\' + process.pid); setInterval(() => {}, 1000)"\r');
			await until(() => /PKID:(\d+)/.test(out), 15_000);
			kidPid = Number(/PKID:(\d+)/.exec(out)![1]);
			expect(kidPid).toBeGreaterThan(0);

			manager.kill(info.id);
			await manager.shutdown();
			expect(exited).toBe(true);
			expect(manager.has(info.id)).toBe(false);
			// After awaited shutdown(), the child must already be gone and cwd immediately removable without polling/retries.
			expect(() => process.kill(kidPid, 0)).toThrow();
			kidPid = 0;
			rmSync(cwd, { recursive: true, force: true });
		} finally {
			attached.detach();
			await manager.shutdown();
			db.close();
			if (kidPid > 0) {
				try {
					process.kill(kidPid, "SIGKILL");
				} catch {
					/* already dead */
				}
			}
		}
	}, 40_000);

	test.skipIf(!conPtyReady)("app.close() tears down live ConPTY + child and releases temp cwd immediately", async () => {
		const subDir = realpathSync(mkdtempSync(join(tmpdir(), "pipaya-term-close-")));
		const subCfg: Config = { host: "127.0.0.1", port: 0, dataDir: subDir, dbPath: ":memory:", token: TOKEN, workspaceRoot: subDir, logLevel: "silent" };
		const subApp = await buildApp(subCfg, { home: subDir, builtinSkills: false, extensionDirs: [] });
		await subApp.server.listen({ host: "127.0.0.1", port: 0 });
		const subPort = (subApp.server.server.address() as { port: number }).port;
		const subBase = `http://127.0.0.1:${subPort}`;
		let kidPid = 0;
		let ws: WebSocket | undefined;
		try {
			const res = await fetch(`${subBase}/terminals`, {
				method: "POST",
				headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
				body: JSON.stringify({ cols: 90, rows: 24 }),
			});
			expect(res.status).toBe(201);
			const created = (await res.json()) as { id: string; pty: boolean };
			expect(created.pty).toBe(true);

			ws = new WebSocket(`${subBase.replace("http", "ws")}/terminals/${created.id}/ws?token=${TOKEN}`);
			ws.binaryType = "arraybuffer";
			const decoder = new TextDecoder();
			let text = "";
			let hello = false;
			ws.onmessage = (m) => {
				if (typeof m.data === "string") {
					if (JSON.parse(m.data).type === "hello") hello = true;
				} else {
					text += decoder.decode(m.data as ArrayBuffer, { stream: true });
				}
			};
			await new Promise((r, j) => ((ws!.onopen = r), (ws!.onerror = j)));
			await until(() => hello && plain(text).includes("PS "), 15_000);
			ws.send(JSON.stringify({ type: "input", data: 'bun -e "console.log(\'SKID:\' + process.pid); setInterval(() => {}, 1000)"\r' }));
			await until(() => /SKID:(\d+)/.test(plain(text)), 15_000);
			kidPid = Number(/SKID:(\d+)/.exec(plain(text))![1]);
			expect(kidPid).toBeGreaterThan(0);

			// Do NOT DELETE the terminal first: server shutdown alone must tear down the ConPTY, its child, and release subDir.
			ws.close();
			await subApp.close();
			// Immediately after close() (no polling, no retries): the child must already be gone and subDir removable.
			expect(() => process.kill(kidPid, 0)).toThrow();
			kidPid = 0;
			rmSync(subDir, { recursive: true, force: true });
		} finally {
			ws?.close();
			try {
				await subApp.close();
			} catch {
				/* already closed */
			}
			if (kidPid > 0) {
				try {
					process.kill(kidPid, "SIGKILL");
				} catch {
					/* already dead */
				}
			}
		}
	}, 45_000);
});

describe("TerminalManager limits", () => {
	const make = async (enabled: boolean, extra: Partial<import("../src/terminals.ts").TerminalOptions> = {}) => {
		const { TerminalManager, MAX_TERMINALS } = await import("../src/terminals.ts");
		const { EventBus } = await import("../src/events.ts");
		const { openDb } = await import("../src/db.ts");
		const manager = new TerminalManager(new EventBus(openDb(":memory:")), { enabled, defaultWorkdir: () => dir, ...extra });
		return { manager, MAX_TERMINALS };
	};

	test("support reports win32 ConPTY metadata and honors explicit pty fallback", async () => {
		const win = (await make(true, { platform: "win32", pty: true, windowsBuild: 22631, shells: [{ name: "PowerShell", path: "C:\\pwsh.exe" }] })).manager;
		expect(win.support()).toMatchObject({ platform: "win32", pty: true, windowsBuild: 22631 });
		const pipe = (await make(true, { platform: "win32", pty: false, shells: [{ name: "PowerShell", path: "C:\\pwsh.exe" }] })).manager;
		expect(pipe.support().pty).toBe(false);
	});

	test("falls back to pipes when Windows ConPTY spawn throws after probe succeeds", async () => {
		const localShell = (await sh());
		const { manager } = await make(true, {
			platform: "win32",
			pty: true,
			shells: [{ name: "sh", path: localShell }],
			spawnPty: () => {
				throw new Error("ConPTY attach failed");
			},
		});
		const info = manager.create({});
		expect(info.pty).toBe(false);
		let out = "";
		const decoder = new TextDecoder();
		const attached = manager.attach(info.id, {
			output: (chunk) => {
				out += decoder.decode(chunk, { stream: true });
			},
			exit: () => {},
		});
		try {
			manager.write(info.id, "\x1b[Aecho runtime-fb\r");
			await until(() => out.includes("runtime-fb"), 5000);
		} finally {
			attached.detach();
			await manager.shutdown();
		}
	});

	test("Windows stop sequences root fallback after delayed tree-kill and deduplicates concurrent kills", async () => {
		const localShell = await sh();
		let treeKillCalls = 0;
		let finishTreeKill!: () => void;
		const treeKillPending = new Promise<void>((resolve) => {
			finishTreeKill = resolve;
		});
		const { manager } = await make(true, {
			platform: "win32",
			pty: false,
			shells: [{ name: "sh", path: localShell }],
			killWinTree: async () => {
				treeKillCalls++;
				await treeKillPending;
			},
		});
		const info = manager.create({});
		try {
			// Concurrent kill() calls must share one tree-kill attempt.
			manager.kill(info.id);
			manager.kill(info.id);
			// shutdown(timeoutMs) bounds caller wait independently while tree-kill is still pending; root is not killed early.
			const started = Date.now();
			await manager.shutdown(150);
			expect(Date.now() - started).toBeLessThan(1500);
			expect(treeKillCalls).toBe(1);
			expect(manager.has(info.id)).toBe(true);
			// Once tree-kill settles, the root fallback completes and removes the terminal.
			finishTreeKill();
			await manager.shutdown();
			expect(manager.has(info.id)).toBe(false);
		} finally {
			finishTreeKill();
			await manager.shutdown();
		}
	});

	test("shutdown awaits in-flight Windows tree-kill even after the root shell already exited", async () => {
		const localShell = await sh();
		let releaseTreeKill!: () => void;
		const treeKillPending = new Promise<void>((resolve) => {
			releaseTreeKill = resolve;
		});
		let treeKillSettled = false;
		const { manager } = await make(true, {
			platform: "win32",
			pty: false,
			shells: [{ name: "sh", path: localShell }],
			killWinTree: async () => {
				await treeKillPending;
				treeKillSettled = true;
			},
		});
		const info = manager.create({});
		try {
			manager.kill(info.id);
			// Terminate the root shell immediately so finish() removes it from `live` while tree-kill is still pending.
			process.kill(info.pid, "SIGKILL");
			await until(() => !manager.has(info.id), 5000);
			let shutdownDone = false;
			const shutting = manager.shutdown().then(() => {
				shutdownDone = true;
			});
			await Bun.sleep(100);
			expect(treeKillSettled).toBe(false);
			expect(shutdownDone).toBe(false);
			releaseTreeKill();
			await shutting;
			expect(treeKillSettled).toBe(true);
			expect(shutdownDone).toBe(true);
		} finally {
			releaseTreeKill();
			await manager.shutdown();
		}
	});

	test("shutdown awaits deferred stdin.end() during normal exit finalization", async () => {
		let releaseExit!: (code: number) => void;
		const exited = new Promise<number>((resolve) => {
			releaseExit = resolve;
		});
		let releaseStdinEnd!: () => void;
		const stdinEndPending = new Promise<void>((resolve) => {
			releaseStdinEnd = resolve;
		});
		let stdinEndSettled = false;
		const fakeProc = {
			pid: 999999,
			exitCode: null as number | null,
			signalCode: null,
			exited,
			kill: () => {},
			terminal: { write: () => {}, resize: () => {}, close: () => {} },
			stdin: {
				end: () =>
					stdinEndPending.then(() => {
						stdinEndSettled = true;
					}),
			},
		} as unknown as Bun.Subprocess;
		const { manager } = await make(true, {
			platform: "linux",
			pty: true,
			shells: [{ name: "sh", path: "/bin/sh" }],
			spawnPty: () => fakeProc,
		});
		const info = manager.create({});
		let clientExited = false;
		const attached = manager.attach(info.id, {
			output: () => {},
			exit: () => {
				clientExited = true;
			},
		});
		try {
			// Normal exit (no kill() called): finish() removes from live and awaits stdin.end().
			releaseExit(0);
			await until(() => !manager.has(info.id), 2000);
			let shutdownDone = false;
			const shutting = manager.shutdown().then(() => {
				shutdownDone = true;
			});
			await Bun.sleep(80);
			expect(stdinEndSettled).toBe(false);
			expect(clientExited).toBe(false);
			expect(shutdownDone).toBe(false);
			releaseStdinEnd();
			await shutting;
			expect(stdinEndSettled).toBe(true);
			expect(clientExited).toBe(true);
			expect(shutdownDone).toBe(true);
		} finally {
			attached.detach();
			releaseExit(0);
			releaseStdinEnd();
			await manager.shutdown();
		}
	});

	test("shutdown started before process exit waits for deferred finish() cleanup", async () => {
		let releaseExit!: (code: number) => void;
		const exited = new Promise<number>((resolve) => {
			releaseExit = resolve;
		});
		let releaseStdinEnd!: () => void;
		const stdinEndPending = new Promise<void>((resolve) => {
			releaseStdinEnd = resolve;
		});
		let stdinEndSettled = false;
		const fakeProc = {
			pid: 999998,
			exitCode: null as number | null,
			signalCode: null,
			exited,
			kill: () => {},
			terminal: { write: () => {}, resize: () => {}, close: () => {} },
			stdin: {
				end: () =>
					stdinEndPending.then(() => {
						stdinEndSettled = true;
					}),
			},
		} as unknown as Bun.Subprocess;
		const { manager } = await make(true, {
			platform: "linux",
			pty: true,
			shells: [{ name: "sh", path: "/bin/sh" }],
			spawnPty: () => fakeProc,
		});
		const info = manager.create({});
		let secondClientExited = false;
		const a = manager.attach(info.id, {
			output: () => {},
			exit: () => {
				throw new Error("boom");
			},
		});
		const b = manager.attach(info.id, {
			output: () => {},
			exit: () => {
				secondClientExited = true;
			},
		});
		try {
			// Start shutdown BEFORE exited resolves so finish() begins after shutdown snapshot.
			let shutdownDone = false;
			const shutting = manager.shutdown(4000).then(() => {
				shutdownDone = true;
			});
			await Bun.sleep(50);
			releaseExit(0);
			await until(() => !manager.has(info.id), 2000);
			await Bun.sleep(50);
			expect(stdinEndSettled).toBe(false);
			expect(shutdownDone).toBe(false);
			releaseStdinEnd();
			await shutting;
			expect(stdinEndSettled).toBe(true);
			expect(secondClientExited).toBe(true);
			expect(shutdownDone).toBe(true);
		} finally {
			a.detach();
			b.detach();
			releaseExit(0);
			releaseStdinEnd();
			await manager.shutdown();
		}
	});

	test("a server with terminals turned off refuses to open one", async () => {
		const { manager } = await make(false);
		expect(() => manager.create({})).toThrow(/turned off/);
		expect(manager.support().enabled).toBe(false);
	});

	test("opening more than the limit is refused with a conflict, and closing one frees a slot", async () => {
		const { manager, MAX_TERMINALS } = await make(true);
		const fastShell = process.platform === "win32" ? manager.shells.find((s) => /cmd(?:\.exe)?$/i.test(s.path))?.path : undefined;
		const made: string[] = [];
		try {
			for (let i = 0; i < MAX_TERMINALS; i++) made.push(manager.create(fastShell ? { shell: fastShell } : {}).id);
			expect(() => manager.create(fastShell ? { shell: fastShell } : {})).toThrow(/at most/);
			manager.kill(made[0]!);
			for (let i = 0; i < 100 && manager.has(made[0]!); i++) await Bun.sleep(30);
			expect(manager.has(made[0]!)).toBe(false);
			made.push(manager.create(fastShell ? { shell: fastShell } : {}).id);
		} finally {
			await manager.shutdown();
		}
	}, 30_000);
});
