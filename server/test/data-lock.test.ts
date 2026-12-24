import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DataInUseError, lockData } from "../src/data-lock.ts";
import { ECHO_MODEL, echoProviderBody, startEchoUpstream } from "./support/openai-upstream.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); });
const tempDir = () => {
	const dir = mkdtempSync(join(tmpdir(), "pipaya-lock-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
};

describe("one server per database", () => {
	test("a second one is refused while the first runs, and gets it once the first is gone", async () => {
		const dbPath = join(tempDir(), "data", "pipaya.db");
		const release = await lockData(dbPath);
		// Nothing but the empty lock file: the database itself is not created or opened.
		expect(readdirSync(join(dbPath, ".."))).toEqual(["pipaya.db.lock"]);
		await expect(lockData(dbPath, { waitMs: 0 })).rejects.toBeInstanceOf(DataInUseError);

		let waits = 0;
		const second = lockData(dbPath, { waitMs: 10_000, onWait: () => waits++ });
		await Bun.sleep(300);
		release();
		(await second)();
		expect(waits).toBe(1);
	});

	test("a killed process leaves no lock behind, and its children do not hold it", async () => {
		const dbPath = join(tempDir(), "pipaya.db");
		const code = `const { lockData } = await import(${JSON.stringify(join(import.meta.dir, "../src/data-lock.ts"))});
			await lockData(${JSON.stringify(dbPath)});
			const child = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 20000)"], { windowsHide: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
			console.log(child.pid); setInterval(() => {}, 1000);`;
		const holder = Bun.spawn([process.execPath, "-e", code], { windowsHide: true, stdin: "ignore", stdout: "pipe", stderr: "inherit" });
		cleanups.push(() => holder.kill("SIGKILL"));
		const childPid = Number(new TextDecoder().decode((await holder.stdout.getReader().read()).value));
		cleanups.push(() => { try { process.kill(childPid, "SIGKILL"); } catch { /* already gone */ } });
		await expect(lockData(dbPath, { waitMs: 0 })).rejects.toBeInstanceOf(DataInUseError);
		holder.kill("SIGKILL");
		await holder.exited;
		// Windows ends the children of a killed Bun process along with it.
		if (process.platform !== "win32") expect(() => process.kill(childPid, 0)).not.toThrow();
		(await lockData(dbPath, { waitMs: 0 }))();
	});

	test("a file that cannot be locked does not keep the server from starting", async () => {
		const dbPath = join(tempDir(), "pipaya.db");
		mkdirSync(`${dbPath}.lock`);
		const reasons: string[] = [];
		(await lockData(dbPath, { waitMs: 0, onSkip: (r) => reasons.push(r) }))();
		expect(reasons).toHaveLength(1);
	});

	// Creating a link needs extra rights on Windows, and nothing keeps root from writing a read-only file.
	test.skipIf(process.platform === "win32")("a link to the database leads to the same lock", async () => {
		const dir = tempDir();
		const dbPath = join(dir, "pipaya.db");
		writeFileSync(dbPath, "");
		symlinkSync(dbPath, join(dir, "link.db"));
		cleanups.push(await lockData(dbPath));
		await expect(lockData(join(dir, "link.db"), { waitMs: 0 })).rejects.toBeInstanceOf(DataInUseError);
	});

	test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a read-only lock file is reported, not taken for a lock", async () => {
		const dbPath = join(tempDir(), "pipaya.db");
		writeFileSync(`${dbPath}.lock`, "");
		chmodSync(`${dbPath}.lock`, 0o444);
		const reasons: string[] = [];
		(await lockData(dbPath, { waitMs: 0, onSkip: (r) => reasons.push(r) }))();
		expect(reasons).toHaveLength(1);
	});
});

const TOKEN = "data-lock-test-data-lock-test";
const outerEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith("PIPAYA_")));
/** The real process, as the service and the desktop app start it. `output` grows while it runs. */
function startServer(dir: string, env: Record<string, string> = {}, stdin: "ignore" | "pipe" = "ignore") {
	mkdirSync(join(dir, "home"), { recursive: true });
	const proc = Bun.spawn([process.execPath, "src/index.ts"], {
		cwd: join(import.meta.dir, ".."), windowsHide: true, stdin, stdout: "pipe", stderr: "pipe",
		env: { ...outerEnv, HOME: join(dir, "home"), USERPROFILE: join(dir, "home"), PIPAYA_HOST: "127.0.0.1", PIPAYA_PORT: "0", PIPAYA_DATA_DIR: join(dir, "data"), PIPAYA_WORKSPACE: dir, PIPAYA_TOKEN: TOKEN, PIPAYA_OPENROUTER: "0", ...env },
	});
	cleanups.push(async () => { proc.kill("SIGKILL"); await proc.exited; });
	const server = { proc, output: "", url: "" };
	for (const stream of [proc.stdout, proc.stderr]) void (async () => {
		const decoder = new TextDecoder();
		for await (const chunk of stream) server.output += decoder.decode(chunk, { stream: true });
	})();
	return server;
}
const until = async (what: string, ok: () => unknown, ms = 15_000) => {
	for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(20)) if (await ok()) return;
	throw new Error(`timed out waiting for ${what}`);
};
const listening = (s: ReturnType<typeof startServer>) => until("the server to listen", () => {
	s.url ||= /listening at (http:\/\/127\.0\.0\.1:\d+)/i.exec(s.output)?.[1] ?? "";
	if (!s.url && s.proc.exitCode !== null) throw new Error(`the server ended: ${s.output.slice(-800)}`);
	return s.url;
});

describe("the server process", () => {
	test("a second start leaves the chat the first server is answering alone", async () => {
		const dir = tempDir();
		let answer!: () => void;
		const held = new Promise<void>((resolve) => { answer = resolve; });
		let asked = false;
		const upstream = startEchoUpstream(async () => { asked = true; await held; return undefined; });
		cleanups.push(() => { answer(); upstream.stop(); });
		const first = startServer(dir);
		await listening(first);
		const api = async (method: string, path: string, body?: unknown) =>
			(await fetch(first.url + path, { method, headers: { authorization: `Bearer ${TOKEN}`, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined })).json() as any;
		await api("PUT", "/configuration/providers/echo", echoProviderBody(upstream.baseUrl));
		const { id } = await api("POST", "/sessions", { cwd: dir, provider: "echo", model: ECHO_MODEL.id });
		await api("POST", `/sessions/${id}/messages`, { text: "a long question" });
		await until("the model request", () => asked);

		const second = startServer(dir);
		await until("the second server to say why it waits", () => /another pipaya server is using .*pipaya\.db/.test(second.output));
		await Bun.sleep(500);
		expect(second.output).not.toContain("listening");
		second.proc.kill("SIGKILL");
		await second.proc.exited;

		const replies = async () => (await api("GET", `/sessions/${id}/messages`)).messages.map((m: any) => m.message?.stopReason ?? m.role);
		expect(await replies()).toEqual(["user"]);
		answer();
		await until("the run to end", async () => !(await api("GET", `/sessions/${id}/status`)).running);
		expect(await replies()).toEqual(["user", "stop"]);
	}, 40_000);

	test("the desktop app's server ends with the app, one without the app does not mind a closed stdin", async () => {
		const app = startServer(tempDir(), { PIPAYA_EXIT_ON_STDIN_END: "1" }, "pipe");
		const alone = startServer(tempDir());
		await Promise.all([listening(app), listening(alone)]);
		await Bun.sleep(300);
		expect([app.proc.exitCode, alone.proc.exitCode]).toEqual([null, null]);
		(app.proc.stdin as unknown as { end(): void }).end();
		expect(await Promise.race([app.proc.exited, Bun.sleep(11_000).then(() => "still running")])).toBe(0);
		expect(alone.proc.exitCode).toBeNull();
	}, 40_000);

	test("a server that still waits for the database ends with the app too", async () => {
		const dir = tempDir();
		cleanups.push(await lockData(join(dir, "data", "pipaya.db")));
		const app = startServer(dir, { PIPAYA_EXIT_ON_STDIN_END: "1" }, "pipe");
		await until("the server to wait", () => app.output.includes("waiting for it to stop"));
		(app.proc.stdin as unknown as { end(): void }).end();
		expect(await Promise.race([app.proc.exited, Bun.sleep(5_000).then(() => "still running")])).toBe(0);
	}, 40_000);

	test("a port that is taken ends the start with an error", async () => {
		const taken = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
		cleanups.push(() => taken.stop(true));
		const server = startServer(tempDir(), { PIPAYA_PORT: String(taken.port) });
		expect(await Promise.race([server.proc.exited, Bun.sleep(15_000).then(() => "still running")])).toBe(1);
		expect(server.output).toContain(`cannot listen on 127.0.0.1:${taken.port}`);
		expect(server.output).not.toContain("server kept running");
	}, 40_000);
});
