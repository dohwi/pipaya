import { expect, test } from "bun:test";

test("a rewind says when some files could not be restored", async () => {
	const child = Bun.spawn([process.execPath, `${import.meta.dir}/rewind-fixture.ts`], { cwd: `${import.meta.dir}/..`, stdout: "pipe", stderr: "pipe", windowsHide: true });
	const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
	expect(err).toBe("");
	expect(out).toContain("skippedFiles");
	expect(code).toBe(0);
}, 30_000);
