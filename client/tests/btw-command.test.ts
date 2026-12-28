import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { consumeBtwSse } from "../src/lib/api";
import type { COMMANDS, matchCommands, parseSlash } from "../src/lib/commands";
import { enterPlan } from "../src/lib/composer/input-keys";
import { hasBlockingOverlayFor, shouldBtwHandleEscape } from "../src/lib/keys";

let dir: string;
let commands: {
	parseSlash: typeof parseSlash;
	matchCommands: typeof matchCommands;
	COMMANDS: typeof COMMANDS;
	app: { cli?: boolean; palette?: { onpick(item: { id: string }): void }; activeId: string | null; toasts: { text: string; tone?: string; id?: string | null }[] };
	btw: { calls: { id: string; q: string }[] };
};

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "pipaya-btw-command-"));
	const build = await Bun.build({
		entrypoints: [resolve("src/lib/commands.ts")],
		target: "bun",
		plugins: [
			{
				name: "btw-command-stubs",
				setup(builder) {
					builder.onLoad({ filter: /extensions\/host\.svelte\.ts$/ }, () => ({
						contents: `export const extensions = { commands: [] };`,
						loader: "js",
					}));
					builder.onLoad({ filter: /store\.svelte\.ts$/ }, () => ({
						contents: `export const app = { activeId: "sess-1", session() { return this.cli ? { runtime: "acp" } : undefined; }, api: { async systemModelSettings() { return { settings: { model: { provider: "echo", model: "small" } } }; } }, toasts: [], toast(text, tone, id) { this.toasts.push({ text, tone, id }); } };`,
						loader: "js",
					}));
					builder.onLoad({ filter: /btw\.svelte\.ts$/ }, () => ({
						contents: `export const btw = { calls: [], ask(id, q, system) { this.calls.push({ id, q, ...(system && { system }) }); } };`,
						loader: "js",
					}));
					builder.onLoad({ filter: /\/commands\.ts$/ }, async ({ path }) => ({
						contents: `${await Bun.file(path).text()}\nexport { app, btw };`,
						loader: "ts",
					}));
				},
			},
		],
	});
	if (!build.success) throw new Error(build.logs.join("\n"));
	const file = join(dir, "commands.mjs");
	await writeFile(file, await build.outputs[0]!.text());
	commands = await import(file);
});

afterAll(async () => {
	if (dir) await rm(dir, { recursive: true, force: true });
});

describe("/btw slash command", () => {
	test("registers /btw in COMMANDS and matches autocomplete queries", () => {
		const cmd = commands.COMMANDS.find((c) => c.name === "btw");
		expect(cmd).toBeDefined();
		expect(cmd?.needsChat).toBe(true);
		expect(cmd?.args).toBe("<question>");

		const hits = commands.matchCommands("btw");
		expect(hits[0]?.name).toBe("btw");
	});

	test("parses /btw with question and calls btw.ask", async () => {
		commands.btw.calls.length = 0;
		commands.app.toasts.length = 0;
		commands.app.activeId = "sess-42";

		const parsed = commands.parseSlash("  /BTW   이 함수 어디서 써?  ");
		expect(parsed?.cmd.name).toBe("btw");
		expect(parsed?.arg).toBe("이 함수 어디서 써?");

		await parsed!.cmd.run(parsed!.arg);
		expect(commands.btw.calls).toEqual([{ id: "sess-42", q: "이 함수 어디서 써?" }]);
		expect(commands.app.toasts).toEqual([]);
	});

	test("a CLI question waits for explicit selection of the system model", async () => {
		const { app, btw } = commands;
		app.cli = true;
		app.activeId = "cli";
		btw.calls.length = 0;
		try {
			const parsed = commands.parseSlash("/btw why?")!;
			await parsed.cmd.run(parsed.arg);
			app.palette!.onpick({ id: "no" });
			expect(btw.calls).toEqual([]);
			await parsed.cmd.run(parsed.arg);
			app.palette!.onpick({ id: "yes" });
			expect(btw.calls).toEqual([{ id: "cli", q: "why?", system: { provider: "echo", model: "small" } }]);
		} finally { app.cli = false; }
	});

	test("shows guidance toast when /btw question is empty", async () => {
		commands.btw.calls.length = 0;
		commands.app.toasts.length = 0;
		commands.app.activeId = "sess-42";

		const parsed = commands.parseSlash("/btw   ");
		expect(parsed?.cmd.name).toBe("btw");
		await parsed!.cmd.run(parsed!.arg);
		expect(commands.btw.calls).toEqual([]);
		expect(commands.app.toasts.length).toBe(1);
		expect(commands.app.toasts[0]?.tone).toBe("error");
	});
});

describe("/btw Escape priority & overlay checks", () => {
	const base = {
		phase: "pane" as const,
		hasEntry: true,
		focused: true,
		defaultPrevented: false,
		isComposing: false,
		key: "Escape",
		ctrlKey: false,
		altKey: false,
		metaKey: false,
		shiftKey: false,
		targetInsidePane: true,
		hasBlockingOverlay: false,
		target: null as { tagName?: string; isContentEditable?: boolean } | null,
	};

	test("pane bubble phase yields to SlashMenu/FindBar (defaultPrevented) and closes /btw otherwise", () => {
		expect(shouldBtwHandleEscape({ ...base, defaultPrevented: true })).toBe(false);
		expect(shouldBtwHandleEscape({ ...base, defaultPrevented: false })).toBe(true);
		expect(shouldBtwHandleEscape({ ...base, isComposing: true })).toBe(false);
		expect(shouldBtwHandleEscape({ ...base, shiftKey: true })).toBe(false);
		expect(shouldBtwHandleEscape({ ...base, hasBlockingOverlay: true })).toBe(false);
	});

	test("window capture fallback skips events inside pane or text inputs, and handles body focus", () => {
		expect(shouldBtwHandleEscape({ ...base, phase: "window", targetInsidePane: true })).toBe(false);
		expect(shouldBtwHandleEscape({ ...base, phase: "window", targetInsidePane: false, target: { tagName: "INPUT" } })).toBe(false);
		expect(shouldBtwHandleEscape({ ...base, phase: "window", targetInsidePane: false, target: { isContentEditable: true } })).toBe(false);
		expect(shouldBtwHandleEscape({ ...base, phase: "window", targetInsidePane: false, target: { tagName: "BODY" } })).toBe(true);
	});

	test("hasBlockingOverlayFor allows ancestor peek dialog but blocks sibling menus or top modals", () => {
		const win = new Window();
		const doc = win.document;
		const peekDialog = doc.createElement("div");
		peekDialog.setAttribute("role", "dialog");
		const btwLayer = doc.createElement("div");
		peekDialog.appendChild(btwLayer);
		doc.body.appendChild(peekDialog);

		// Ancestor SessionQuickModal does NOT block its own child BtwPopover
		expect(hasBlockingOverlayFor(btwLayer as unknown as Node, doc as unknown as ParentNode)).toBe(false);

		// A RowMenu on top of peek DOES block BtwPopover
		const menu = doc.createElement("div");
		menu.setAttribute("role", "menu");
		doc.body.appendChild(menu);
		expect(hasBlockingOverlayFor(btwLayer as unknown as Node, doc as unknown as ParentNode)).toBe(true);
		menu.remove();

		// A BtwPopover outside the peek dialog (in the main pane behind it) IS blocked by peekDialog
		const mainBtw = doc.createElement("div");
		doc.body.appendChild(mainBtw);
		expect(hasBlockingOverlayFor(mainBtw as unknown as Node, doc as unknown as ParentNode)).toBe(true);
	});

	test("BtwStore never leaks runSeqs entries for sessions that never used /btw or after close/finish", async () => {
		let finishReq: (() => void) | null = null;
		const btwBuild = await Bun.build({
			entrypoints: [resolve("src/lib/btw.svelte.ts")],
			target: "bun",
			plugins: [
				{
					name: "btw-store-stubs",
					setup(builder) {
						builder.onLoad({ filter: /store\.svelte\.ts$/ }, () => ({
							contents: `export const app = { net: "online", api: { btw(_sid, _q, cb, signal) { return new Promise((resolve) => { globalThis.__btwResolve = () => { cb.onDone({ text: "ok" }); resolve(); }; signal?.addEventListener("abort", () => resolve()); }); } }, toast() {} };`,
							loader: "js",
						}));
						builder.onLoad({ filter: /btw\.svelte\.ts$/ }, async ({ path }) => ({
							contents: (await Bun.file(path).text()).replace(/\$state<Record<string, BtwState>>\(/g, "("),
							loader: "ts",
						}));
					},
				},
			],
		});
		if (!btwBuild.success) throw new Error(btwBuild.logs.join("\n"));
		const btwFile = join(dir, "btw-store.mjs");
		await writeFile(btwFile, await btwBuild.outputs[0]!.text());
		const mod = (await import(btwFile)) as { btw: { retain: (id: string) => void; release: (id: string) => void; close: (id: string) => void; ask: (id: string, q: string) => void; get: (id: string) => { answer: string; streaming: boolean } | null; trackedRunCount: number } };

		// Mounting and unmounting sessions that never ran /btw must leave trackedRunCount at 0
		mod.btw.retain("unused-1");
		mod.btw.release("unused-1");
		mod.btw.close("unused-2");
		expect(mod.btw.trackedRunCount).toBe(0);

		// Active ask tracks 1 run and deletes it upon completion
		mod.btw.ask("s1", "hello");
		expect(mod.btw.trackedRunCount).toBe(1);
		finishReq = (globalThis as { __btwResolve?: () => void }).__btwResolve ?? null;
		finishReq?.();
		await new Promise((r) => setTimeout(r, 0));
		expect(mod.btw.get("s1")?.answer).toBe("ok");
		expect(mod.btw.trackedRunCount).toBe(0);

		// Closing mid-stream immediately deletes the tracked run
		mod.btw.ask("s2", "cancel me");
		expect(mod.btw.trackedRunCount).toBe(1);
		mod.btw.close("s2");
		expect(mod.btw.trackedRunCount).toBe(0);
		expect(mod.btw.get("s2")).toBeNull();
		delete (globalThis as { __btwResolve?: () => void }).__btwResolve;
	});
});

describe("/btw command enterPlan", () => {
	test("enterPlan executes /btw as a local command even while session is running", () => {
		expect(
			enterPlan({
				running: true,
				combo: "Enter",
				queueCombo: "Alt+Enter",
				shift: false,
				isCommand: true,
				sendKey: "enter",
				runningEnter: "steer",
			}),
		).toBe("command");
		expect(
			enterPlan({
				running: true,
				combo: "Mod+Enter",
				queueCombo: "Alt+Enter",
				shift: false,
				isCommand: true,
				sendKey: "mod-enter",
				runningEnter: "queue",
			}),
		).toBe("command");
	});
});

describe("consumeBtwSse", () => {
	test("parses chunked SSE frames with start, delta, done, and error", async () => {
		const encoder = new TextEncoder();
		const chunks = [
			'event: start\r\ndata: {"provider":"echo","mod',
			'el":"m1"}\r\n\r\nevent: delta\ndata: {"text":"Hello "}\n\n',
			'event: delta\ndata: {"text":"world"}\n\n: keepalive\n\n',
			'event: done\ndata: {"text":"Hello world","stopReason":"stop","provider":"echo","model":"m1"}\n\n',
		];
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				for (const c of chunks) controller.enqueue(encoder.encode(c));
				controller.close();
			},
		});

		const starts: any[] = [];
		const deltas: string[] = [];
		const dones: any[] = [];
		const errors: string[] = [];

		await consumeBtwSse(stream, {
			onStart: (m) => starts.push(m),
			onDelta: (d) => deltas.push(d),
			onDone: (r) => dones.push(r),
			onError: (e) => errors.push(e),
		});

		expect(starts).toEqual([{ provider: "echo", model: "m1" }]);
		expect(deltas).toEqual(["Hello ", "world"]);
		expect(dones).toEqual([{ text: "Hello world", stopReason: "stop", provider: "echo", model: "m1" }]);
		expect(errors).toEqual([]);
	});

	test("handles error frames and ignores malformed JSON", async () => {
		const encoder = new TextEncoder();
		const payload = 'event: delta\ndata: {not-json}\n\nevent: error\ndata: {"message":"upstream failed"}\n\n';
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode(payload));
				controller.close();
			},
		});

		const errors: string[] = [];
		await consumeBtwSse(stream, { onError: (m) => errors.push(m) });
		expect(errors).toEqual(["upstream failed"]);
	});
});
