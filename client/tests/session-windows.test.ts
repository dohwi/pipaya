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

test("secondary desktop windows can sync the title bar and toggle fullscreen without main-window permissions", async () => {
	const dir = `${import.meta.dir}/../src-tauri/capabilities`;
	const capabilities = await Promise.all(Array.from(new Bun.Glob("*.json").scanSync(dir), async file => {
		return await Bun.file(`${dir}/${file}`).json() as { windows: string[]; platforms?: string[]; permissions: string[] };
	}));
	for (const label of ["graph", "conversation-0123456789abcdef"]) {
		for (const platform of ["windows", "macOS", "linux"]) {
			const permissions = capabilities.filter(c => (!c.platforms || c.platforms.includes(platform)) &&
				c.windows.some(pattern => new Bun.Glob(pattern).match(label))).flatMap(c => c.permissions);
			expect(permissions).toContain("core:window:allow-set-theme");
			expect(permissions).toContain("core:window:allow-is-fullscreen");
			expect(permissions).toContain("core:window:allow-set-fullscreen");
			expect(permissions).not.toContain("core:window:allow-destroy");
			expect(permissions).not.toContain("updater:default");
		}
	}
});
