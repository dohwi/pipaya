import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { argumentSuggestions, matchArguments, COMMANDS, commandQuery, commandText, isSkillCall, matchCommands, matchSkills, parseSlash } from "../src/lib/commands";

let dir: string;
let commands: {
	argumentSuggestions: typeof argumentSuggestions;
	matchArguments: typeof matchArguments;
	parseSlash: typeof parseSlash;
	matchSkills: typeof matchSkills;
	isSkillCall: typeof isSkillCall;
	matchCommands: typeof matchCommands;
	commandQuery: typeof commandQuery;
	commandText: typeof commandText;
	COMMANDS: typeof COMMANDS;
	app: { activeId: string | null; calls: string[] };
};

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "pipaya-compact-command-"));
	// Bundle the real command registry with a local store double; no global module mocks.
	const build = await Bun.build({
		entrypoints: [resolve("src/lib/commands.ts")], target: "bun",
		plugins: [{ name: "command-store", setup(builder) {
			builder.onLoad({ filter: /extensions\/host\.svelte\.ts$/ }, () => ({
				contents: `export const extensions = { commands: [] };`, loader: "js",
			}));
			builder.onLoad({ filter: /store\.svelte\.ts$/ }, () => ({
				contents: `export const app = { activeId: "session", calls: [], async compact(arg) { this.calls.push(arg); },
					toast() {}, api: {
						async patchSession(id, patch) { app.calls.push(JSON.stringify(patch)); },
						async getSession() { return { usage: { input: 2, output: 1 } }; }
					} };`,
				loader: "js",
			}));
			builder.onLoad({ filter: /btw\.svelte\.ts$/ }, () => ({
				contents: `export const btw = { ask() {} };`,
				loader: "js",
			}));
			builder.onLoad({ filter: /\/commands\.ts$/ }, async ({ path }) => ({
				contents: `${await Bun.file(path).text()}\nexport { app };`, loader: "ts",
			}));
		} }],
	});
	if (!build.success) throw new Error(build.logs.join("\n"));
	const file = join(dir, "commands.mjs");
	await writeFile(file, await build.outputs[0]!.text());
	commands = await import(file);
});
afterAll(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

describe("default commands", () => {
	test("supports /compact with optional summary instructions", async () => {
		for (const [input, arg] of [
			["/compact", ""],
			["/compact API 계약과 수정 파일 보존", "API 계약과 수정 파일 보존"],
			["  /COMPACT 결정 사항 보존  ", "결정 사항 보존"],
		]) {
			const parsed = commands.parseSlash(input)!;
			expect(parsed.cmd.name).toBe("compact");
			expect(parsed.arg).toBe(arg);
			await parsed.cmd.run(parsed.arg);
			expect(commands.app.calls.at(-1)).toBe(arg);
		}
	});

	test("/budget reads without mutating, sets a positive safe integer, and clears with off", async () => {
		const start = commands.app.calls.length;
		for (const arg of ["", "-1", "1e6", "1.5", "0", "9007199254740992", "1000", "off"]) {
			const parsed = commands.parseSlash(`/budget ${arg}`)!;
			await parsed.cmd.run(parsed.arg);
		}
		expect(commands.app.calls.slice(start)).toEqual(['{"tokenBudget":1000}', '{"tokenBudget":null}']);
	});

	test("appears in slash autocomplete only with an open conversation", () => {
		for (const query of ["", "comp", "compact"]) {
			expect(commands.matchCommands(query).some((c) => c.name === "compact")).toBe(true);
		}
		commands.app.activeId = null;
		try {
			expect(commands.matchCommands("comp").some((c) => c.name === "compact")).toBe(false);
		} finally { commands.app.activeId = "session"; }
	});

	test("removed UI commands are absent from the registry, autocomplete, and argument suggestions", () => {
		for (const name of ["sidebar", "thinking", "help"]) {
			expect(commands.COMMANDS.some((cmd) => cmd.name === name)).toBe(false);
			expect(commands.matchCommands("").some((cmd) => cmd.name === name)).toBe(false);
			expect(commands.matchCommands(name)).toEqual([]);
			expect(commands.parseSlash(`/${name}`)).toBeNull();
			expect(commands.parseSlash(`/${name} high`)).toBeNull();
			expect(commands.argumentSuggestions(`/${name} `)).toBeNull();
		}
	});

	test("suggestion lookup does not hijack command names, free text, or multiline input", () => {
		for (const input of ["/compact", "/compact instructions", "/rename title", "/unknown ", "ordinary message", "/thinking high\nlow"]) {
			expect(commands.argumentSuggestions(input)).toBeNull();
		}
	});

	test("uses one English name per command with a stable default order", () => {
		const names = commands.COMMANDS.map((c) => c.name);
		expect(names).toEqual(["new", "clear", "model", "resume", "fork", "tree", "rename", "close", "cd", "compact", "goal", "budget", "retry", "stop", "cancel", "copy", "btw", "delete"]);
		expect(new Set(names).size).toBe(names.length);
		for (const cmd of commands.COMMANDS) {
			expect(cmd.name).toMatch(/^[a-z]+$/);
			for (const alias of cmd.aliases ?? []) expect(alias).toMatch(/^[a-z]+$/);
			expect(commands.commandText(cmd)).toBe(`/${cmd.name}`);
			expect(commands.parseSlash(commands.commandText(cmd))?.cmd.name).toBe(cmd.name);
		}
	});

	test("/new and /clear are two commands: new opens a chat, clear starts over in the open pane", () => {
		expect(commands.parseSlash("/new")?.cmd.name).toBe("new");
		expect(commands.parseSlash("/clear")?.cmd.name).toBe("clear");
		expect(commands.parseSlash("./clear")?.cmd.name).toBe("clear");
		expect(commands.parseSlash("./clear --help")).toBeNull();
		expect(commands.parseSlash("./clear/path")).toBeNull();
		expect(commands.matchCommands("clear")[0]?.name).toBe("clear");
		expect(commands.matchCommands("new")[0]?.name).toBe("new");
		// "cl" reaches clear, and "ne" new: neither is an alias of the other
		expect(commands.matchCommands("cle")[0]?.name).toBe("clear");
		expect(commands.COMMANDS.find((c) => c.name === "new")?.aliases).toBeUndefined();
	});

	test("aliases: each reaches its command, suggests it first, and no name is used twice", () => {
		const table: Record<string, string[]> = { resume: ["reopen"], fork: ["branch"], retry: ["regenerate"], stop: ["abort"], cd: ["cwd"], compact: ["compress"], delete: ["remove", "rm"] };
		const seen = new Set(commands.COMMANDS.map((c) => c.name));
		for (const [name, aliases] of Object.entries(table)) {
			expect(commands.COMMANDS.find((c) => c.name === name)?.aliases).toEqual(aliases);
			for (const alias of aliases) {
				expect(seen.has(alias)).toBe(false);
				seen.add(alias);
				expect(commands.parseSlash(`/${alias}`)?.cmd.name).toBe(name);
				expect(commands.matchCommands(alias)[0]?.name).toBe(name);
			}
		}
		expect(commands.COMMANDS.flatMap((c) => c.aliases ?? [])).toHaveLength(seen.size - commands.COMMANDS.length);
		// "stop" and "cancel" stay apart: abort means stop, not cancel the queue.
		expect(commands.parseSlash("/abort")?.cmd.name).not.toBe("cancel");
	});

	test("there is no /skills command: skills are managed from the footer badge", () => {
		expect(commands.COMMANDS.some((c) => c.name === "skills")).toBe(false);
		expect(commands.parseSlash("/skills")).toBeNull();
	});

	test("does not parse translated, duplicate, or legacy command names", () => {
		for (const name of ["압축", "새대화", "재개", "모델", "추론", "도움말", "open", "think", "?"]) {
			expect(commands.parseSlash(`/${name}`)).toBeNull();
		}
		expect(commands.parseSlash("./compact")).toBeNull();
		expect(commands.matchCommands("압축")).toEqual([]);
		expect(commands.matchCommands("요약")).toEqual([]);
	});

	test("autocomplete uses / without matching paths or command arguments", () => {
		for (const [input, query] of [["/", ""], ["/comp", "comp"], ["/compact", "compact"]]) {
			expect(commands.commandQuery(input!)).toBe(query);
		}
		for (const input of ["./", "/compact instructions", "/src/file.ts", "/README.md", "message"]) {
			expect(commands.commandQuery(input)).toBeNull();
		}
	});

	test("unrecognized slash inputs, root paths, and Korean path mentions are left as ordinary text", () => {
		for (const input of [
			"/etc",
			"/etc 확인해줘",
			"/tmp에서 파일 지워줘",
			"/api 엔드포인트",
			"/어쩌구",
			"/Makefile",
			"/new/foo",
			"/new에서 확인",
			"  /home 폴더",
			"/etc\n확인해줘",
			"/compcat",
			"/압축",
			"/unknown instructions",
			"./compact",
			"./src/file.ts",
			"./README.md",
			"/tmp/file",
			"/README.md",
			"/prompt:review",
			"/ext:run",
			"normal message",
			"",
			"   ",
		]) {
			expect(commands.parseSlash(input)).toBeNull();
		}
		expect(commands.parseSlash("/cd /etc")).toMatchObject({ cmd: { name: "cd" }, arg: "/etc" });
	});
});

describe("/skill:name calls", () => {
	const skills = [{ name: "pipaya-usage" }, { name: "release-notes" }];

	test("are not client commands and pass through as message text", () => {
		expect(commands.parseSlash("/skill:pipaya-usage check")).toBeNull();
		expect(commands.isSkillCall("  /skill:pipaya-usage check")).toBe(true);
	});

	test("the menu query accepts the skill: prefix", () => {
		expect(commands.commandQuery("/skill:rel")).toBe("skill:rel");
		expect(commands.matchCommands("skill:rel")).toEqual([]);
	});

	test("matches by full name, prefix and part of the name", () => {
		expect(commands.matchSkills(skills, "").map((k) => k.name)).toEqual(["pipaya-usage", "release-notes"]);
		expect(commands.matchSkills(skills, "skill:rel").map((k) => k.name)).toEqual(["release-notes"]);
		expect(commands.matchSkills(skills, "usage").map((k) => k.name)).toEqual(["pipaya-usage"]);
		expect(commands.matchSkills(skills, "zzz")).toEqual([]);
	});

	test("text from the middle of a name finds it, word starts first", () => {
		expect(commands.matchSkills(skills, "notes").map((k) => k.name)).toEqual(["release-notes"]);
		expect(commands.matchSkills(skills, "skill:notes").map((k) => k.name)).toEqual(["release-notes"]);
		expect(commands.matchSkills(skills, "skill:").map((k) => k.name)).toEqual(["pipaya-usage", "release-notes"]);
		expect(commands.matchSkills(skills, "e").map((k) => k.name)).toEqual(["pipaya-usage", "release-notes"]);
	});

	test("commands match text from the middle of their name or alias", () => {
		expect(commands.matchCommands("pact").map((c) => c.name)).toContain("compact");
		expect(commands.matchCommands("name")[0]?.name).toBe("rename");
		expect(commands.matchCommands("open")[0]?.name).toBe("resume");
		expect(commands.matchCommands("cmpt")).toEqual([]);
	});
});

describe("matchArguments", () => {
	const models = [
		{ value: "claude-haiku-5.5", desc: "Claude Haiku 5.5" },
		{ value: "claude-opus-5.5", desc: "Claude Opus 5.5" },
		{ value: "claude-sonnet-5.5", desc: "Claude Sonnet 5.5" },
		{ value: "gpt-6.2-sol", desc: "GPT 6.2 Sol" },
		{ value: "openai/gpt-6.2-astra", desc: "GPT 6.2 Astra" },
	];
	const values = (q: string) => commands.matchArguments(models, q).map((o) => o.value);

	test("empty query keeps every option in order", () => {
		expect(values("")).toEqual(models.map((m) => m.value));
		expect(values("   ")).toEqual(models.map((m) => m.value));
	});
	test("prefix, then substring, then label", () => {
		expect(values("claude-o")).toEqual(["claude-opus-5.5"]);
		expect(values("opus")).toEqual(["claude-opus-5.5"]);
		expect(values("astra")).toEqual(["openai/gpt-6.2-astra"]);
		expect(values("gpt")).toEqual(["gpt-6.2-sol", "openai/gpt-6.2-astra"]);
		expect(values("Claude Sonnet")).toEqual(["claude-sonnet-5.5"]);
		expect(values("sonnet 5.5")).toEqual(["claude-sonnet-5.5"]);
	});
	test("exact value wins, case-insensitive", () => {
		expect(values("CLAUDE-OPUS-5.5")[0]).toBe("claude-opus-5.5");
	});
	test("no match is empty", () => {
		expect(values("zzz")).toEqual([]);
	});
});
