import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { compile, compileModule } from "svelte/compiler";
import ts from "typescript";
import type * as UiOverlayModule from "../src/lib/store/ui-overlay.svelte";

let UiOverlayState: typeof UiOverlayModule.UiOverlayState;
let dir: string;

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "pipaya-notice-nav-"));
	const build = await Bun.build({
		entrypoints: [resolve("src/lib/store/ui-overlay.svelte.ts")],
		target: "bun",
		plugins: [{
			name: "runes",
			setup(builder) {
				builder.onLoad({ filter: /\.svelte\.ts$/ }, async ({ path }) => {
					const source = ts.transpileModule(await Bun.file(path).text(), {
						compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
					}).outputText;
					return { contents: compileModule(source, { filename: path, generate: "client" }).js.code, loader: "js" };
				});
			},
		}],
	});
	if (!build.success) throw new Error(build.logs.join("\n"));
	const file = join(dir, "ui-overlay.mjs");
	await writeFile(file, await build.outputs[0]!.text());
	({ UiOverlayState } = await import(file));
});

afterAll(async () => {
	if (dir) await rm(dir, { recursive: true, force: true });
});

describe("notice navigation & actionable feedback", () => {
	test("UiOverlayState.closeBlockingOverlays clears every modal overlay", () => {
		const ui = new UiOverlayState();
		ui.settingsOpen = true;
		ui.sessionsDialog = "srv1";
		ui.sessionsFilter = { cwd: "/work" };
		ui.skillsDialog = { cwd: "/work", sessionId: "s1" };
		ui.mcpDialog = true;
		ui.tabOverview = true;
		ui.schedulesDialog = true;
		ui.scheduleFor = "s1";
		ui.scheduleEdit = "sch1";
		ui.subagentsDialog = { cwd: "/work" };
		ui.commandsDialog = { cwd: "/work" };
		ui.templatesDialog = { cwd: "/work" };
		ui.goalDialog = "s1";
		ui.dirPicker = true;
		ui.serverForm = "new";
		ui.rewindDialog = { serverId: "srv1", sessionId: "s1", turnSeq: 1, userText: "hi" };
		ui.viewer = { images: [], index: 0 };
		ui.palette = { placeholder: "p", items: [], onpick: () => {} };
		ui.graphPeek = { server: "srv1", session: "s1" };
		ui.chatPeek = { server: "srv1", session: "s2" };

		ui.closeBlockingOverlays();

		expect(ui.settingsOpen).toBe(false);
		expect(ui.sessionsDialog).toBeNull();
		expect(ui.sessionsFilter).toBeNull();
		expect(ui.skillsDialog).toBeNull();
		expect(ui.mcpDialog).toBe(false);
		expect(ui.tabOverview).toBe(false);
		expect(ui.schedulesDialog).toBe(false);
		expect(ui.scheduleFor).toBeNull();
		expect(ui.scheduleEdit).toBeNull();
		expect(ui.subagentsDialog).toBeNull();
		expect(ui.commandsDialog).toBeNull();
		expect(ui.templatesDialog).toBeNull();
		expect(ui.goalDialog).toBeNull();
		expect(ui.dirPicker).toBe(false);
		expect(ui.serverForm).toBeNull();
		expect(ui.rewindDialog).toBeNull();
		expect(ui.viewer).toBeNull();
		expect(ui.palette).toBeNull();
		expect(ui.graphPeek).toBeNull();
		expect(ui.chatPeek).toBeNull();
	});

	test("updated Svelte components compile cleanly", async () => {
		const files = [
			"src/App.svelte",
			"src/components/shell/ToastStrip.svelte",
			"src/components/agent/SessionsPanel.svelte",
			"src/components/chat/ScheduleRow.svelte",
			"src/components/chat/GoalRow.svelte",
			"src/components/settings/GeneralPane.svelte",
		];
		for (const f of files) {
			const src = await Bun.file(f).text();
			expect(() => compile(src, { filename: f, generate: "client" }), f).not.toThrow();
		}
	});

	test("SessionsPanel opens a single selection directly and offers jump action for bulk restore", async () => {
		const src = await Bun.file("src/components/agent/SessionsPanel.svelte").text();
		expect(src).toContain("if (ids.length === 1) return open(ids[0]!);");
		expect(src).toContain("if (await app.resume(id, serverId))");
		expect(src).toContain('t("최근 대화 열기")');
		expect(src).toContain('app.openNoticeSession(latest.id, serverId, false, "restored")');
	});

	test("ToastStrip supports restored/asking notices and off-screen session jump fallback", async () => {
		const src = await Bun.file("src/components/shell/ToastStrip.svelte").text();
		expect(src).toContain('if (tone === "asking") return t("확인 필요")');
		expect(src).toContain('if (tone === "restored") return t("복원됨")');
		expect(src).toContain('app.openNoticeSession(n.sid, n.server, e.ctrlKey || e.metaKey, n.tone)');
		expect(src).toContain('label: t("대화로 이동")');
	});

	test("ConversationDialogs mounts SessionQuickModal after management modals and before lightbox/preview/goal dialogs", async () => {
		const src = await Bun.file("src/components/shell/ConversationDialogs.svelte").text();
		const templatesPos = src.indexOf("{#if app.templatesDialog");
		expect(src).toContain('chatPeek: () => import("./SessionQuickModal.svelte")');
		const peekPos = src.indexOf("<Lazy load={load.chatPeek}");
		const viewerPos = src.indexOf("{#if app.viewer");
		expect(templatesPos).toBeGreaterThan(-1);
		expect(peekPos).toBeGreaterThan(templatesPos);
		expect(viewerPos).toBeGreaterThan(peekPos);
		for (const file of ["src/App.svelte", "src/components/shell/SessionWindow.svelte"]) {
			expect(await Bun.file(file).text()).toContain("<ConversationDialogs />");
		}
		expect(await Bun.file("src/App.svelte").text()).toContain("app.dismissOverlaysForNavigation()");
	});
});
