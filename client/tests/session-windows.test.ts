import { expect, test } from "bun:test";
import { compile } from "svelte/compiler";

// Each window has its own module globals (platform, opener, BroadcastChannel and Svelte singleton).
// Isolate the rune loader and synthetic browser from other suites running in this Bun process.
for (const scenario of ["conversation", "desktop", "web", "phone", "mobile"]) {
	test(`session windows: ${scenario}`, async () => {
		const child = Bun.spawn([process.execPath, `${import.meta.dir}/window-fixture.ts`, scenario], {
			stdout: "pipe", stderr: "pipe", windowsHide: true,
		});
		const [code, error] = await Promise.all([child.exited, new Response(child.stderr).text()]);
		expect(code, error).toBe(0);
	}, 15_000);
}

test("the secondary shell exposes transcript errors, retry, legacy CLI notice and the handoff destination", async () => {
	const filename = "src/components/shell/SessionWindow.svelte";
	const source = await Bun.file(filename).text();
	expect(source).toContain("chat?.loadError");
	expect(source).toContain("app.ensureChat(route.session, true)");
	expect(source).toContain("needsCliChatUpdate(session)");
	expect(source).toContain("app.showInMain(route.server, destination)");
	for (const file of [filename, "src/components/shell/ConversationDialogs.svelte", "src/components/agent/GoalDialog.svelte"]) {
		const text = await Bun.file(file).text();
		expect(compile(text, { filename: file, generate: "client" }).warnings).toEqual([]);
	}
});
