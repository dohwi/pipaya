import { expect, test } from "bun:test";

test("opening the server already in view again keeps what the user typed in it", async () => {
	const child = Bun.spawn([process.execPath, `${import.meta.dir}/reopen-fixture.ts`], { cwd: `${import.meta.dir}/..`, stdout: "pipe", stderr: "pipe", windowsHide: true });
	const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
	expect(err).toBe("");
	expect(out).toContain("sameConnectionKeepsTheObject");
	expect(code).toBe(0);
}, 30_000);
