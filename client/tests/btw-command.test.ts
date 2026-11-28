import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { consumeBtwSse } from "../src/lib/api";
import type { COMMANDS, matchCommands, parseSlash } from "../src/lib/commands";
import { enterPlan } from "../src/lib/composer/input-keys";

let dir: string;
let commands: {
	parseSlash: typeof parseSlash;
	matchCommands: typeof matchCommands;
	COMMANDS: typeof COMMANDS;
	app: { activeId: string | null; toasts: { text: string; tone?: string; id?: string | null }[] };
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
						contents: `export const app = { activeId: "sess-1", toasts: [], toast(text, tone, id) { this.toasts.push({ text, tone, id }); } };`,
						loader: "js",
					}));
					builder.onLoad({ filter: /btw\.svelte\.ts$/ }, () => ({
						contents: `export const btw = { calls: [], ask(id, q) { this.calls.push({ id, q }); } };`,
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
