import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { getPriority, tmpdir } from "node:os";
import { join } from "node:path";
import { BackgroundBashManager } from "../src/bg-bash.ts";
import { buildChildEnv } from "../src/child-env.ts";
import { nicePrefix, pickCommandShell } from "../src/command-shell.ts";
import { buildTools } from "../src/tools.ts";

const own = getPriority();
/** 10 above this process, which may itself run at a raised niceness; the maximum is 19 (20 on macOS). */
const lowered = Math.min(process.platform === "darwin" ? 20 : 19, own + 10);
// The child starts first, so it would show a niceness that is applied only after the shell is running.
const REPORT = `sh -c 'ps -o ni= -p $$; :' & wait; ps -o ni= -p $$`;
const numbers = (output: string) => output.trim().split(/\s+/).map(Number);

async function inTemp(run: (dir: string) => Promise<void> | void) {
	const dir = mkdtempSync(join(tmpdir(), "pipaya-nice-"));
	try {
		await run(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function script(path: string, body: string): string {
	writeFileSync(path, `#!/bin/sh\n${body}\n`);
	chmodSync(path, 0o755);
	return path;
}

const textOf = (result: { content: unknown }) => (result.content as { text: string }[])[0]!.text;

test("windows never looks for nice", () => {
	expect(nicePrefix(pickCommandShell("win32", () => null, {}), () => { throw new Error("looked up"); })).toEqual([]);
});

describe.skipIf(process.platform === "win32")("agent command priority", () => {
	test("a foreground command and its children run 10 nicer than the server", async () => {
		const result = await buildTools(["bash"], tmpdir())[0]!.execute("t", { command: REPORT } as never, undefined as never);
		expect(numbers(textOf(result))).toEqual([lowered, lowered]);
		expect(getPriority()).toBe(own);
	});

	test("a background command and its children run 10 nicer, with the job pid leading the group", async () => {
		const mgr = new BackgroundBashManager();
		const job = mgr.start("s", { command: `${REPORT}; echo $$; ps -o pgid= -p $$; exit 7`, cwd: tmpdir(), env: buildChildEnv() });
		const done = await mgr.wait("s", job.jobId, { waitSeconds: 10 });
		expect(numbers(done.output)).toEqual([lowered, lowered, job.pid, job.pid]);
		expect(done.job.exitCode).toBe(7);
	});

	test("nice is not used when it is missing, fails, hangs or prints anything", () => inTemp((dir) => {
		expect(nicePrefix(pickCommandShell(), () => null)).toEqual([]);
		const broken = script(join(dir, "broken"), "exit 1");
		expect(nicePrefix(pickCommandShell(), () => broken)).toEqual([]);
		const warns = script(join(dir, "warns"), 'echo "cannot set niceness" >&2; shift 2; exec "$@"');
		expect(nicePrefix(pickCommandShell(), () => warns)).toEqual([]);
		const notice = script(join(dir, "notice"), 'echo "lowering priority"; shift 2; exec "$@"');
		expect(nicePrefix(pickCommandShell(), () => notice)).toEqual([]);
		const hangs = script(join(dir, "hangs"), "exec sleep 60");
		expect(nicePrefix(pickCommandShell(), () => hangs)).toEqual([]);
		const works = script(join(dir, "works"), 'shift 2; exec "$@"');
		expect(nicePrefix(pickCommandShell(), () => works)).toEqual([works, "-n", "10"]);
	}));

	test("a deleted working directory is not reported as a missing nice", () => inTemp(async (dir) => {
		const cwd = join(dir, "gone");
		const run = buildTools(["bash"], cwd)[0]!.execute("t", { command: "echo hi" } as never, undefined as never);
		const shell = pickCommandShell().path;
		await expect(run).rejects.toMatchObject({ code: "ENOENT", path: shell });
		let error: unknown;
		try { new BackgroundBashManager().start("s", { command: "echo hi", cwd, env: buildChildEnv() }); } catch (e) { error = e; }
		expect(error).toMatchObject({ code: "ENOENT", path: shell });
	}));

	test("without a nice binary the command runs at the normal priority", () => inTemp((dir) => {
		symlinkSync(Bun.which("sh")!, join(dir, "sh"));
		const ps = Bun.which("ps")!;
		const tools = join(import.meta.dir, "../src/tools.ts");
		const code = `const { buildTools } = await import(${JSON.stringify(tools)});
const r = await buildTools(["bash"], ${JSON.stringify(dir)})[0].execute("t", { command: ${JSON.stringify(`${ps} -o ni= -p $$`)} });
console.log(JSON.stringify(r.content[0].text));
process.exit(0);`;
		const run = Bun.spawnSync([process.execPath, "-e", code], { windowsHide: true, env: { PATH: dir, HOME: dir }, stdout: "pipe", stderr: "pipe" });
		expect(run.stderr.toString()).toBe("");
		expect(numbers(JSON.parse(run.stdout.toString()))).toEqual([own]);
	}));
});
