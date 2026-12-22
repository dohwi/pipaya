import { expect, test } from "bun:test";

test("jumping to a chat on another server opens it, or says why not", async () => {
	const child = Bun.spawn([process.execPath, `${import.meta.dir}/jump-fixture.ts`], { cwd: `${import.meta.dir}/..`, stdout: "pipe", stderr: "pipe", windowsHide: true });
	const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
	expect(err).toBe("");
	expect(out).toContain("ok ");
	expect(code).toBe(0);
}, 30_000);
