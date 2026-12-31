import { describe, expect, test } from "bun:test";
import { fileRows, folderRows, isCliCommandMessage, preserveCliIndentation, matchCliCommands, mentionRows, menuKey, menuKindOf, menuOpen, optionRows, orderSlashEntries, slashPinKey, slashRows, slashScopeOf, starredFirst } from "../src/lib/slash-menu";

describe("pinned slash entries", () => {
	const sk = (name: string) => ({ skill: { name, description: name } });
	const cmd = (name: string, aliases?: string[]) => ({ command: { name, ...(aliases ? { aliases } : {}), desc: name } });
	const tpl = (name: string) => ({ template: { name, description: name } });
	const fam = (prefix: string, name: string, label = prefix) => ({ family: { prefix, label, name, description: name } });
	const ids = (rows: { id: string }[]) => rows.map((r) => r.id);

	test("MCP favorites use a separate key from skills, templates and extension commands", () => {
		const mcp = { mcp: { name: "docs", description: "Docs" } };
		const rows = slashRows([sk("docs"), tpl("docs"), fam("other", "docs"), mcp], undefined, ["mcp:docs"]);
		expect(rows[0]).toMatchObject({ icon: "plug", text: "/mcp:docs", desc: "Docs", group: "즐겨찾기", pinKey: "mcp:docs" });
		expect(rows.filter(r => r.pinned)).toHaveLength(1);
		expect(slashRows([mcp])[0]?.group).toBe("MCP 서버");
	});

	test("icons follow entry kind even in favorites, not a shared name", () => {
		const rows = slashRows([cmd("model"), cmd("extra"), sk("model"), tpl("model"), fam("ext", "model")], undefined, ["model"]);
		expect(rows.map((row) => row.icon)).toEqual(["skill", "bot", "plug", "prompt", "plug"]);
	});

	test("slashPinKey uses collision-free keys and keeps bare skill names for backward compatibility", () => {
		expect(slashPinKey(sk("orchestrate"))).toBe("orchestrate");
		expect(slashPinKey(cmd("model"))).toBe("/model");
		expect(slashPinKey(tpl("standup"))).toBe("prompt:standup");
		expect(slashPinKey(fam("snip", "fix", "Snippets"))).toBe("ext:snip:fix");
		// same bare name across all 4 kinds — even a family with prefix "prompt" — never collides
		const keys = [
			slashPinKey(sk("review")),
			slashPinKey(cmd("review")),
			slashPinKey(tpl("review")),
			slashPinKey(fam("prompt", "review")),
		];
		expect(new Set(keys).size).toBe(4);
	});

	test("starred skills come before the commands, in the order given, under their own heading", () => {
		const rows = slashRows([cmd("model"), sk("a"), sk("b"), sk("c")], undefined, ["c", "a"]);
		expect(ids(rows)).toEqual(["skill:c", "skill:a", "model", "skill:b"]);
		expect(rows[0]).toMatchObject({ group: "즐겨찾기", pinned: true, pinKey: "c", accent: true, canMoveUp: false, canMoveDown: true });
		expect(rows[1]).toMatchObject({ group: "즐겨찾기", pinned: true, pinKey: "a", accent: true, canMoveUp: true, canMoveDown: false });
		expect(rows[2]).toMatchObject({ group: "명령", pinned: false, pinKey: "/model" });
		expect(rows[2]!.canMoveUp).toBeUndefined();
		expect(rows[3]).toMatchObject({ group: "스킬", pinned: false, pinKey: "b" });
		expect(rows[3]!.canMoveDown).toBeUndefined();
	});

	test("commands, skills, templates and extension families can all be starred and ordered freely together", () => {
		const entries = [cmd("new"), cmd("compact"), cmd("model"), sk("orchestrate"), sk("debug"), tpl("standup"), fam("snip", "fix", "Snippets")];
		const favs = ["/compact", "orchestrate", "prompt:standup", "ext:snip:fix", "/model"];
		const rows = slashRows(entries, undefined, favs);
		expect(ids(rows)).toEqual(["compact", "skill:orchestrate", "prompt:standup", "snip:fix", "model", "new", "skill:debug"]);
		expect(rows.slice(0, 5).map((r) => [r.group, r.pinned, r.canMoveUp, r.canMoveDown])).toEqual([
			["즐겨찾기", true, false, true],
			["즐겨찾기", true, true, true],
			["즐겨찾기", true, true, true],
			["즐겨찾기", true, true, true],
			["즐겨찾기", true, true, false],
		]);
		expect(rows[5]).toMatchObject({ id: "new", group: "명령", pinned: false, pinKey: "/new" });
		expect(rows[6]).toMatchObject({ id: "skill:debug", group: "스킬", pinned: false, pinKey: "debug" });
	});

	test("a single visible favorite omits reorder flags", () => {
		const rows = slashRows([cmd("compact"), sk("a")], undefined, ["/compact"]);
		expect(ids(rows)).toEqual(["compact", "skill:a"]);
		expect(rows[0]).toMatchObject({ group: "즐겨찾기", pinned: true, pinKey: "/compact" });
		expect(rows[0]!.canMoveUp).toBeUndefined();
		expect(rows[0]!.canMoveDown).toBeUndefined();
	});

	test("an already picked starred skill goes to the end of the skills, keeps its filled star and badge, and is not reorderable", () => {
		const rows = slashRows([cmd("model"), sk("a"), sk("b"), sk("c")], new Set(["a"]), ["a", "c"]);
		expect(ids(rows)).toEqual(["skill:c", "model", "skill:b", "skill:a"]);
		expect(rows[0]!.canMoveUp).toBeUndefined();
		expect(rows[0]!.canMoveDown).toBeUndefined();
		expect(rows[3]).toMatchObject({ group: "스킬", pinned: true, badge: "선택됨" });
		expect(rows[3]!.canMoveUp).toBeUndefined();
	});

	test("stale and duplicate starred keys are ignored without breaking order or reorder flags", () => {
		const rows = slashRows([sk("a"), cmd("model")], undefined, ["gone", "/model", "a", "/model"]);
		expect(ids(rows)).toEqual(["model", "skill:a"]);
		expect(rows[0]).toMatchObject({ canMoveUp: false, canMoveDown: true });
		expect(rows[1]).toMatchObject({ canMoveUp: true, canMoveDown: false });
		expect(starredFirst([{ name: "a" }, { name: "b" }], ["gone", "b"]).map((s) => s.name)).toEqual(["b", "a"]);
	});

	test("the entry order matches the row order one to one and is idempotent", () => {
		const entries = [cmd("model"), cmd("compact"), sk("a"), sk("b"), sk("c"), tpl("t"), fam("s", "x")];
		const picked = new Set(["b"]);
		const favs = ["ext:s:x", "/compact", "b", "c", "prompt:t"];
		const ordered = orderSlashEntries(entries, favs, picked);
		expect(ids(slashRows(ordered, picked, favs))).toEqual(ids(slashRows(entries, picked, favs)));
		expect(ids(slashRows(entries, picked, favs))).toEqual(["s:x", "compact", "skill:c", "prompt:t", "model", "skill:a", "skill:b"]);
		expect(ordered.length).toBe(entries.length);
	});

	test("a query naming an unpinned command exactly keeps commands first while keeping pinned order and reorder flags intact", () => {
		const entries = [cmd("new", ["clear"]), sk("new-feature"), sk("new-test"), sk("orchestrate")];
		const exactRows = slashRows(entries, undefined, ["new-test", "new-feature"], "new");
		expect(ids(exactRows)).toEqual(["new", "skill:new-test", "skill:new-feature", "skill:orchestrate"]);
		expect(exactRows[0]!.canMoveUp).toBeUndefined();
		expect(exactRows[1]).toMatchObject({ group: "즐겨찾기", canMoveUp: false, canMoveDown: true });
		expect(exactRows[2]).toMatchObject({ group: "즐겨찾기", canMoveUp: true, canMoveDown: false });
		expect(ids(slashRows(entries, undefined, ["new-feature"], "CLEAR"))[0]).toBe("new");
		expect(ids(slashRows(entries, undefined, ["new-feature"], "ne"))[0]).toBe("skill:new-feature");
		expect(ids(slashRows(entries, undefined, ["orchestrate"], "orch"))[0]).toBe("skill:orchestrate");
		expect(ids(slashRows(entries, undefined, ["orchestrate"], ""))[0]).toBe("skill:orchestrate");
	});

	test("an extension family labelled 즐겨찾기 does not interfere with favorite reorder flags", () => {
		const entries = [cmd("compact"), sk("orchestrate"), fam("custom", "run", "즐겨찾기")];
		const rows = slashRows(entries, undefined, ["/compact", "orchestrate"]);
		expect(ids(rows)).toEqual(["compact", "skill:orchestrate", "custom:run"]);
		expect(rows[0]).toMatchObject({ group: "즐겨찾기", canMoveUp: false, canMoveDown: true });
		expect(rows[1]).toMatchObject({ group: "즐겨찾기", canMoveUp: true, canMoveDown: false });
		expect(rows[2]!.canMoveUp).toBeUndefined();
		expect(rows[2]!.canMoveDown).toBeUndefined();
	});

	test("a query naming a pinned command exactly promotes it to index 0 within favorites and suppresses conflicting reorder flags", () => {
		const entries = [cmd("new", ["clear"]), cmd("new-ext"), sk("new-feature")];
		// /new is saved AFTER new-feature, so typing "new" promotes /new ahead of new-feature
		const promoted = slashRows(entries, undefined, ["new-feature", "/new"], "new");
		expect(ids(promoted)).toEqual(["new", "skill:new-feature", "new-ext"]);
		expect(promoted[0]!.group).toBe("즐겨찾기");
		expect(promoted[1]!.group).toBe("즐겨찾기");
		expect(promoted[0]!.canMoveUp).toBeUndefined();
		expect(promoted[1]!.canMoveDown).toBeUndefined();
		// When /new is ALREADY first in saved order, displayed order matches saved order so reorder stays enabled
		const alreadyFirst = slashRows(entries, undefined, ["/new", "new-feature"], "new");
		expect(ids(alreadyFirst)).toEqual(["new", "skill:new-feature", "new-ext"]);
		expect(alreadyFirst[0]).toMatchObject({ canMoveUp: false, canMoveDown: true });
		expect(alreadyFirst[1]).toMatchObject({ canMoveUp: true, canMoveDown: false });
	});

	test("without stars nothing changes for unpicked entries", () => {
		expect(ids(slashRows([cmd("model"), sk("a"), sk("b")]))).toEqual(["model", "skill:a", "skill:b"]);
	});
});

describe("recommendation menu rows", () => {
	test("commands, skills, prompt templates and extension commands each get their own heading and text", () => {
		const rows = slashRows([
			{ command: { name: "model", args: "[name]", desc: "pick a model" } },
			{ skill: { name: "review", description: "review code" } },
			{ template: { name: "standup", description: "daily note" } },
			{ family: { prefix: "snip", label: "Snippets", name: "fix", description: "fix it", args: "<what>" } },
		]);
		expect(rows).toEqual([
			{ icon: "bot", id: "model", text: "/model", args: "[name]", desc: "pick a model", group: "명령", pinned: false, pinKey: "/model" },
			{ icon: "skill", id: "skill:review", text: "/skill:review", desc: "review code", accent: true, group: "스킬", pinned: false, pinKey: "review" },
			{ icon: "prompt", id: "prompt:standup", text: "/prompt:standup", desc: "daily note", accent: true, group: "프롬프트 템플릿", pinned: false, pinKey: "prompt:standup" },
			{ icon: "plug", id: "snip:fix", text: "/snip:fix", args: "<what>", desc: "fix it",
				accent: true, group: "Snippets", pinned: false, pinKey: "ext:snip:fix" },
		]);
	});
	test("already selected skills get a selected badge in slashRows", () => {
		const rows = slashRows(
			[
				{ skill: { name: "alpha", description: "first" } },
				{ skill: { name: "beta", description: "second" } },
			],
			new Set(["beta"]),
		);
		expect(rows[0]!.badge).toBeUndefined();
		expect(rows[1]!.badge).toBe("선택됨");
	});
	test("nested files keep the full selection path while showing the basename first", () => {
		const rows = fileRows([], ["a", "b"].map(dir => ({ path: `${dir}/notes.md`, dir: false })));
		expect(rows.map(r => [r.id, r.text, r.desc])).toEqual([["a/notes.md", "#notes.md", "a/"], ["b/notes.md", "#notes.md", "b/"]]);
	});
	test("images come before files, and a folder is labelled", () => {
		const rows = fileRows([{ n: 2, name: "a.png" }], [{ path: "src", dir: true }, { path: "a.ts", dir: false }]);
		expect(rows.map((r) => r.icon)).toEqual(["image", "folder", "file"]);
		expect(rows.map((r) => [r.id, r.text, r.group, r.desc])).toEqual([
			["image2", "#image2", "이미지", "a.png"],
			["src", "#src", "파일", "폴더"],
			["a.ts", "#a.ts", "파일", ""],
		]);
	});
	test("attached files sit between images and paths", () => {
		const rows = fileRows([{ n: 1, name: "a.png" }], [{ path: "a.ts", dir: false }], [{ n: 1, name: "clip.mp4" }]);
		expect(rows.map((r) => r.icon)).toEqual(["image", "attach", "file"]);
		expect(rows.map((r) => [r.id, r.text, r.group, r.desc])).toEqual([
			["image1", "#image1", "이미지", "a.png"],
			["file1", "#file1", "첨부 파일", "clip.mp4"],
			["a.ts", "#a.ts", "파일", ""],
		]);
	});
	test("folders insert the typed prefix plus the name", () => {
		expect(folderRows([{ name: "docs", path: "/w/docs" }], (n) => `~/${n}/`)).toEqual([{ id: "/w/docs", icon: "folder", text: "~/docs/", desc: "", group: "폴더" }]);
	});
	test("argument options and mentions keep their own fields", () => {
		expect(optionRows([{ value: "high", desc: "d", current: true }])).toEqual([{ id: "high", icon: "chevron-right", text: "high", desc: "d", current: true }]);
		expect(mentionRows([{ insert: "@a", desc: "d", group: "g" }])).toEqual([{ id: "@a", icon: "chat", text: "@a", desc: "d", group: "g" }]);
	});
});

describe("which menu the typing asks for", () => {
	const base = { slashQuery: null, hasArgSuggestions: false, cdArg: null, fileMention: false, atMention: false };
	test("nothing special means no menu", () => {
		expect(menuKindOf(base)).toBe("none");
	});
	test("each kind is recognised", () => {
		expect(menuKindOf({ ...base, cdArg: "~/w" })).toBe("cd");
		expect(menuKindOf({ ...base, fileMention: true })).toBe("file");
		expect(menuKindOf({ ...base, atMention: true })).toBe("mention");
		expect(menuKindOf({ ...base, slashQuery: "mo" })).toBe("slash");
		expect(menuKindOf({ ...base, hasArgSuggestions: true })).toBe("slash");
	});
	test("an empty /cd argument still counts (it lists the folders)", () => {
		expect(menuKindOf({ ...base, cdArg: "" })).toBe("cd");
	});
	test("when several apply the order is cd, file, mention, slash", () => {
		const all = { slashQuery: "", hasArgSuggestions: true, cdArg: "x", fileMention: true, atMention: true };
		expect(menuKindOf(all)).toBe("cd");
		expect(menuKindOf({ ...all, cdArg: null })).toBe("file");
		expect(menuKindOf({ ...all, cdArg: null, fileMention: false })).toBe("mention");
		expect(menuKindOf({ ...all, cdArg: null, fileMention: false, atMention: false })).toBe("slash");
	});
});

describe("which slash entries apply for the cursor and attachments", () => {
	test("bare / at the start allows every category and shows even when nothing matches", () => {
		expect(slashScopeOf({ atStart: true, hasTrailing: false, attachments: 0, query: "" })).toEqual({
			commands: true,
			skills: true,
			templates: true,
			startMacros: true,
			onlyWhenMatched: false,
		});
	});
	test("non-empty slash query at the start opens only when something matches, so paths like /etc stay out of the way", () => {
		const scope = slashScopeOf({ atStart: true, hasTrailing: false, attachments: 0, query: "etc" });
		expect(scope).toEqual({
			commands: true,
			skills: true,
			templates: true,
			startMacros: true,
			onlyWhenMatched: true,
		});
		const base = { dismissed: false, cdRows: 0, fileLoaded: false, files: 0, images: 0, mentions: 0, attachments: 0 };
		expect(menuOpen("slash", { ...base, slashRows: 0, slashRequireMatch: scope.onlyWhenMatched })).toBe(false);
		expect(menuOpen("slash", { ...base, slashRows: 1, slashRequireMatch: scope.onlyWhenMatched })).toBe(true);
	});
	test("start of an existing draft omits commands so picking never turns the draft into an invalid command argument", () => {
		expect(slashScopeOf({ atStart: true, hasTrailing: true, attachments: 0, query: "" })).toEqual({
			commands: false,
			skills: true,
			templates: true,
			startMacros: true,
			onlyWhenMatched: true,
		});
		expect(slashScopeOf({ atStart: true, hasTrailing: true, attachments: 0, query: "etc" })).toEqual({
			commands: false,
			skills: true,
			templates: true,
			startMacros: true,
			onlyWhenMatched: true,
		});
	});
	test("mid-message offers only inline skills and templates and opens only on a match", () => {
		expect(slashScopeOf({ atStart: false, hasTrailing: false, attachments: 0, query: "" })).toEqual({
			commands: false,
			skills: true,
			templates: true,
			startMacros: false,
			onlyWhenMatched: true,
		});
		expect(slashScopeOf({ atStart: false, hasTrailing: true, attachments: 2, query: "etc" })).toEqual({
			commands: false,
			skills: true,
			templates: true,
			startMacros: false,
			onlyWhenMatched: true,
		});
	});
	test("with attached images at the start, only message-carrying skills and start macros apply", () => {
		expect(slashScopeOf({ atStart: true, hasTrailing: false, attachments: 1, query: "" })).toEqual({
			commands: false,
			skills: true,
			templates: true,
			startMacros: true,
			onlyWhenMatched: true,
		});
	});
});

describe("whether the menu shows", () => {
	const s = { dismissed: false, cdRows: 0, fileLoaded: false, files: 0, images: 0, mentions: 0, attachments: 0, slashRows: 0, slashRequireMatch: false };
	test("no kind, no menu", () => {
		expect(menuOpen("none", s)).toBe(false);
	});
	test("folders show once there are rows", () => {
		expect(menuOpen("cd", s)).toBe(false);
		expect(menuOpen("cd", { ...s, cdRows: 2 })).toBe(true);
	});
	test("files wait for the first answer unless there is already something to show", () => {
		expect(menuOpen("file", s)).toBe(false);
		expect(menuOpen("file", { ...s, fileLoaded: true })).toBe(true);
		expect(menuOpen("file", { ...s, files: 1 })).toBe(true);
		expect(menuOpen("file", { ...s, images: 1 })).toBe(true);
	});
	test("mentions show only when something matches", () => {
		expect(menuOpen("mention", s)).toBe(false);
		expect(menuOpen("mention", { ...s, mentions: 1 })).toBe(true);
	});
	test("a plain /command menu steps aside once images are attached, while matched inline/attachment-safe rows still open", () => {
		expect(menuOpen("slash", s)).toBe(true);
		expect(menuOpen("slash", { ...s, attachments: 1 })).toBe(false);
		expect(menuOpen("slash", { ...s, slashRequireMatch: true, slashRows: 0 })).toBe(false);
		expect(menuOpen("slash", { ...s, slashRequireMatch: true, slashRows: 1 })).toBe(true);
		expect(menuOpen("slash", { ...s, attachments: 1, slashRequireMatch: true, slashRows: 0 })).toBe(false);
		expect(menuOpen("slash", { ...s, attachments: 1, slashRequireMatch: true, slashRows: 2 })).toBe(true);
	});
	test("Esc closes any of them", () => {
		expect(menuOpen("slash", { ...s, dismissed: true })).toBe(false);
		expect(menuOpen("slash", { ...s, slashRequireMatch: true, slashRows: 2, dismissed: true })).toBe(false);
		expect(menuOpen("cd", { ...s, cdRows: 3, dismissed: true })).toBe(false);
		expect(menuOpen("file", { ...s, files: 3, dismissed: true })).toBe(false);
		expect(menuOpen("mention", { ...s, mentions: 3, dismissed: true })).toBe(false);
	});
});

describe("keys of an open menu", () => {
	const at = (key: string, over = {}) => menuKey(key, { index: 0, count: 3, kind: "slash", shift: false, touch: false, ...over });
	test("arrows move and wrap around", () => {
		expect(at("ArrowDown")).toEqual({ do: "move", to: 1 });
		expect(at("ArrowDown", { index: 2 })).toEqual({ do: "move", to: 0 });
		expect(at("ArrowUp")).toEqual({ do: "move", to: 2 });
	});
	test("with no rows the arrows are left to the input", () => {
		expect(at("ArrowDown", { count: 0 })).toBeNull();
	});
	test("Esc dismisses even with no rows", () => {
		expect(at("Escape", { count: 0 })).toEqual({ do: "dismiss" });
	});
	test("Tab completes only when there is a row", () => {
		expect(at("Tab")).toEqual({ do: "complete" });
		expect(at("Tab", { count: 0 })).toBeNull();
	});
	test("Enter picks on a desktop keyboard, and is a newline on a phone or with Shift", () => {
		expect(at("Enter")).toEqual({ do: "pick" });
		expect(at("Enter", { touch: true })).toBeNull();
		expect(at("Enter", { shift: true })).toBeNull();
		expect(at("Enter", { count: 0 })).toBeNull();
	});
	test("in the folder menu Enter first tries to enter the chosen folder, even with no rows", () => {
		expect(at("Enter", { kind: "cd" })).toEqual({ do: "enter-folder" });
		expect(at("Enter", { kind: "cd", count: 0 })).toEqual({ do: "enter-folder" });
		expect(at("Enter", { kind: "cd", touch: true })).toBeNull();
	});
	test("other keys are not the menu's", () => {
		expect(at("a")).toBeNull();
	});
});


test("CLI commands have their own unpinned group and defer to built-ins and aliases", () => {
	const commands = [
		{ name: "Model", description: "CLI model" }, { name: "reopen", description: "CLI reopen" },
		{ name: "review_changes", description: "Review changes", hint: "[branch]" },
		{ name: "Review_Changes", description: "Duplicate" }, { name: "help", description: "Help" },
	];
	const builtin = { command: { name: "model", desc: "App model" } };
	const cli = matchCliCommands(commands, "", ["model", "reopen"]);
	const rows = slashRows([builtin, ...cli], undefined, ["cli:review_changes"]);
	expect(rows.slice(1)).toEqual([
		{ icon: "terminal", id: "cli:review_changes", text: "/review_changes", args: "[branch]", desc: "Review changes", group: "CLI 명령" },
		{ icon: "terminal", id: "cli:help", text: "/help", args: undefined, desc: "Help", group: "CLI 명령" },
	]);
	expect(rows[0]?.id).toBe("model");
	expect(matchCliCommands(commands, "review_", [])).toEqual([{ cli: commands[2]! }]);
	expect(isCliCommandMessage(commands, "/review_changes main\nwith notes")).toBe(true);
	expect(isCliCommandMessage(commands, " /review_changes main\nwith notes")).toBe(false);
	expect(isCliCommandMessage(commands, "/review_changes_extra")).toBe(false);
	expect(isCliCommandMessage(commands, "run /review_changes")).toBe(false);
	expect(preserveCliIndentation(commands, " \n/review_changes main")).toBe(true);
	expect(preserveCliIndentation(commands, "/review_changes main")).toBe(false);
	expect(preserveCliIndentation(commands, " /unadvertised")).toBe(false);
});
