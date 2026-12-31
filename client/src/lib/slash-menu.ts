import type { IconName } from "./icons";
import { msg } from "./i18n";
import type { AcpState } from "./types";

const commandIcons = new Map<string, IconName>([
	["new", "plus"], ["clear", "sparkles"], ["model", "bot"], ["resume", "undo"],
	["tree", "fork"], ["cd", "folder"], ["fork", "arrow-up-right"], ["close", "x"],
	["rename", "pencil"], ["compact", "shrink"], ["retry", "retry"], ["goal", "target"],
	["stop", "stop"], ["cancel", "list"], ["copy", "copy"], ["btw", "chat"], ["delete", "trash"],
]);

/** One row of the recommendation menu above the composer. `group` draws a heading wherever it changes. */
export interface MenuRow {
	icon?: IconName;
	sessionId?: string;
	model?: { provider: string; id: string; icon?: string };
	/** Concrete CLI account choices under one model mention. */
	accounts?: MenuRow[];
	accountOf?: string;
	id: string;
	text: string;
	args?: string;
	desc: string;
	current?: boolean;
	disabledReason?: string;
	/** Optional short status label on the right (e.g. "선택됨" for an already-picked skill). */
	badge?: string;
	/** Name drawn in the accent colour (skills and extension commands). */
	accent?: boolean;
	group?: string;
	/** A starred `/` entry (filled star; drawn in the top "즐겨찾기" group unless it is an already-picked skill). */
	pinned?: boolean;
	/** When set, the row shows a star toggle for this key (see `slashPinKey`). */
	pinKey?: string;
	/** When set, the row sits in a multi-item "즐겨찾기" group and shows up/down reorder controls. */
	canMoveUp?: boolean;
	canMoveDown?: boolean;
}

/** A built-in command, a skill (`/skill:name`), an MCP server (`/mcp:name`), a prompt template (`/prompt:name`) or a command found by a server extension (`/prefix:name`). */
export type SlashEntry =
	| { command: { name: string; aliases?: readonly string[]; args?: string; desc: string; disabledReason?: string } }
	| { skill: { name: string; description: string } }
	| { mcp: { name: string; description: string } }
	| { cli: AcpState["commands"][number] }
	| { template: { name: string; description: string } }
	| { family: { prefix: string; label: string; name: string; description: string; args?: string } };

/** Server-advertised commands are inserted as text, never executed by the menu. */
export function matchCliCommands(commands: AcpState["commands"], query: string, reserved: readonly string[]): { cli: AcpState["commands"][number] }[] {
	const taken = new Set(reserved.map((name) => name.toLowerCase()));
	const q = query.toLowerCase();
	return commands.flatMap((cli) => {
		const name = cli.name.toLowerCase();
		if (!name || !name.includes(q) || taken.has(name)) return [];
		taken.add(name);
		return [{ cli }];
	});
}

/** Only whole-message, advertised CLI commands bypass pipaya's normal prompt rewriting. */
export function isCliCommandMessage(commands: AcpState["commands"], text: string): boolean {
	const command = /^\/([^\s]+)/.exec(text)?.[1];
	return command !== undefined && commands.some((entry) => entry.name === command);
}

/** Do not let normal send trimming promote indented plain text to a CLI command. */
export const preserveCliIndentation = (commands: AcpState["commands"], text: string): boolean =>
	/^\s/.test(text) && isCliCommandMessage(commands, text.trimStart());

export const SKILL_PREFIX = "skill:";
export const PROMPT_PREFIX = "prompt:";

/**
 * Stable favorite key for any slash-menu entry.
 * Skills keep bare names (`orchestrate`) for backward compatibility with stored/synced `favSkills`;
 * commands use `/<name>` (`/model`), prompt templates `prompt:<name>`, and extension families `ext:<prefix>:<name>`.
 * None of these namespaces can collide: skill names are `[a-z0-9-]+`, commands start with `/`,
 * templates and MCP servers carry a single `:` (`prompt:`, `mcp:`), and extension families carry two (`ext:<prefix>:`).
 */
export function slashPinKey(entry: SlashEntry): string {
	if ("skill" in entry) return entry.skill.name;
	if ("command" in entry) return `/${entry.command.name}`;
	if ("cli" in entry) return `cli:${entry.cli.name}`;
	if ("mcp" in entry) return `mcp:${entry.mcp.name}`;
	if ("template" in entry) return `${PROMPT_PREFIX}${entry.template.name}`;
	return `ext:${entry.family.prefix}:${entry.family.name}`;
}

const slash = (name: string) => `/${name}`;

/** `value` turns a folder name into the text it inserts (the typed prefix plus `name/`). */
export function folderRows(dirs: readonly { name: string; path: string }[], value: (name: string) => string): MenuRow[] {
	return dirs.map((d) => ({ id: d.path, icon: "folder", text: value(d.name), desc: "", group: msg("폴더") }));
}

/** Rows of the `#` menu: attached images, attached files (`#fileN`), then workspace paths. */
export function fileRows(images: readonly { n: number; name: string }[], files: readonly { path: string; dir: boolean }[], attachments: readonly { n: number; name: string }[] = []): MenuRow[] {
	return [
		...images.map<MenuRow>((a) => ({ icon: "image", id: `image${a.n}`, text: `#image${a.n}`, desc: a.name, group: msg("이미지") })),
		...attachments.map<MenuRow>((a) => ({ icon: "attach", id: `file${a.n}`, text: `#file${a.n}`, desc: a.name, group: msg("첨부 파일") })),
		...files.map<MenuRow>((f) => {
			const split = f.path.lastIndexOf("/") + 1;
			const nested = split > 0 && split < f.path.length;
			return {
				icon: f.dir ? "folder" : "file", id: f.path, text: `#${nested ? f.path.slice(split) : f.path}`,
				desc: nested ? f.path.slice(0, split) : f.dir ? msg("폴더") : "", group: msg("파일"),
			};
		}),
	];
}

export function mentionRows(items: readonly { sessionId?: string; insert: string; desc: string; group: string }[]): MenuRow[] {
	return items.map((m) => ({ ...(m.sessionId ? { sessionId: m.sessionId } : { icon: "chat" as const }), id: m.insert, text: m.insert, desc: m.desc, group: m.group }));
}

export function optionRows(options: readonly { value: string; desc: string; current?: boolean }[]): MenuRow[] {
	return options.map((o) => ({ id: o.value, icon: "chevron-right", text: o.value, desc: o.desc, current: o.current }));
}

/** `skills` with the starred ones first, in the order they were starred (feed this to `matchSkills` so stars break relevance ties). */
export function starredFirst<T extends { name: string }>(skills: readonly T[], favs: readonly string[]): T[] {
	const byName = new Map(skills.map((s) => [s.name, s]));
	const starred = [...new Set(favs)].map((n) => byName.get(n)).filter((s): s is T => !!s);
	const set = new Set(starred.map((s) => s.name));
	return [...starred, ...skills.filter((s) => !set.has(s.name))];
}

const isExactCommand = (e: SlashEntry, q: string) =>
	!!q && "command" in e && (e.command.name.toLowerCase() === q || !!e.command.aliases?.some((a) => a.toLowerCase() === q));

const buildFavOrder = (favs: readonly string[]): Map<string, number> => {
	const m = new Map<string, number>();
	for (const k of favs) if (!m.has(k)) m.set(k, m.size);
	return m;
};

/**
 * Menu order: starred entries (commands, unpicked skills, templates, extension commands) in user-chosen favorite order,
 * then remaining commands, then remaining skills (unpicked first, picked last, so a picked skill never sits at index 0
 * and blocks Enter), then remaining templates and extension commands.
 * A query that names a command (or its alias) exactly keeps that command at index 0 so Enter still runs it.
 * Idempotent; the composer's list and the rows must share this order so row `i` is always entry `i`.
 */
export function orderSlashEntries<E extends SlashEntry>(entries: readonly E[], favs: readonly string[] = [], picked?: ReadonlySet<string>, query = ""): E[] {
	const favOrder = buildFavOrder(favs);
	const isPickedSkill = (e: E) => "skill" in e && !!picked?.has(e.skill.name);
	const isPinnedTop = (e: E) => !("cli" in e) && favOrder.has(slashPinKey(e)) && !isPickedSkill(e);
	const q = query.trim().toLowerCase();

	const pinned = entries
		.map((e, i) => ({ e, i, rank: favOrder.get(slashPinKey(e))! }))
		.filter((x) => isPinnedTop(x.e))
		.sort((a, b) => a.rank - b.rank || a.i - b.i)
		.map((x) => x.e);

	const unpinned = entries.filter((e) => !isPinnedTop(e));
	const commands = unpinned.filter((e) => "command" in e);
	const skills = unpinned.filter((e) => "skill" in e);
	const macros = unpinned.filter((e) => !("skill" in e) && !("command" in e));

	const exactInPinned = pinned.some((e) => isExactCommand(e, q));
	const exactInCommands = !exactInPinned && commands.some((e) => isExactCommand(e, q));
	const orderedPinned = exactInPinned
		? [...pinned.filter((e) => isExactCommand(e, q)), ...pinned.filter((e) => !isExactCommand(e, q))]
		: pinned;

	return [
		...(exactInCommands ? commands : orderedPinned),
		...(exactInCommands ? orderedPinned : commands),
		...skills.filter((e) => !isPickedSkill(e)),
		...skills.filter(isPickedSkill),
		...macros,
	];
}

export function slashRows(entries: readonly SlashEntry[], selectedSkills?: ReadonlySet<string>, favSkills: readonly string[] = [], query = ""): MenuRow[] {
	const favOrder = buildFavOrder(favSkills);
	const ordered = orderSlashEntries(entries, favSkills, selectedSkills, query);
	const favGroup = msg("즐겨찾기");

	const rows = ordered.map((it): MenuRow => {
		const pinKey = slashPinKey(it);
		const starred = favOrder.has(pinKey);
		if ("skill" in it) {
			const name = it.skill.name;
			const picked = selectedSkills?.has(name);
			return {
				id: `skill:${name}`,
				icon: "skill",
				text: slash(`${SKILL_PREFIX}${name}`),
				desc: it.skill.description,
				accent: true,
				...(picked ? { badge: msg("선택됨") } : {}),
				group: starred && !picked ? favGroup : msg("스킬"),
				pinned: starred,
				pinKey,
			};
		}
		if ("mcp" in it) {
			return {
				id: pinKey, icon: "plug", text: slash(pinKey), desc: it.mcp.description, accent: true,
				group: starred ? favGroup : msg("MCP 서버"), pinned: starred, pinKey,
			};
		}
		if ("template" in it) {
			return {
				id: `prompt:${it.template.name}`,
				icon: "prompt",
				text: slash(`${PROMPT_PREFIX}${it.template.name}`),
				desc: it.template.description,
				accent: true,
				group: starred ? favGroup : msg("프롬프트 템플릿"),
				pinned: starred,
				pinKey,
			};
		}
		if ("cli" in it) return { id: pinKey, icon: "terminal", text: slash(it.cli.name), args: it.cli.hint, desc: it.cli.description, group: msg("CLI 명령") };
		if ("family" in it) {
			const f = it.family;
			return {
				id: `${f.prefix}:${f.name}`,
				icon: "plug",
				text: slash(`${f.prefix}:${f.name}`),
				args: f.args,
				desc: f.description,
				accent: true,
				group: starred ? favGroup : f.label,
				pinned: starred,
				pinKey,
			};
		}
		return {
			id: it.command.name,
			icon: commandIcons.get(it.command.name) ?? "plug",
			text: slash(it.command.name),
			args: it.command.args,
			desc: it.command.disabledReason ?? it.command.desc,
			disabledReason: it.command.disabledReason,
			group: starred ? favGroup : msg("명령"),
			pinned: starred,
			pinKey,
		};
	});

	// Expose up/down reorder flags only when at least 2 favorites sit in the top "즐겨찾기" group and their displayed
	// order matches saved order (an exact command query can temporarily promote a pinned command ahead of an earlier favorite).
	const favIndices: number[] = [];
	for (let i = 0; i < ordered.length; i++) {
		const it = ordered[i]!;
		if (!("cli" in it) && favOrder.has(slashPinKey(it)) && !("skill" in it && selectedSkills?.has(it.skill.name))) favIndices.push(i);
	}
	const inSavedOrder = favIndices.every((rowIdx, pos) => pos === 0 || favOrder.get(rows[favIndices[pos - 1]!]!.pinKey!)! < favOrder.get(rows[rowIdx]!.pinKey!)!);
	if (favIndices.length >= 2 && inSavedOrder) {
		for (let pos = 0; pos < favIndices.length; pos++) {
			const row = rows[favIndices[pos]!]!;
			row.canMoveUp = pos > 0;
			row.canMoveDown = pos < favIndices.length - 1;
		}
	}
	return rows;
}

/** Which slash categories fit the cursor position and attachment state. */
export interface SlashScope {
	/** Built-in/client/server commands: only on a fresh draft with no attachments (otherwise `/model <draft>` etc. fail). */
	commands: boolean;
	/** `/skill:name` entries (the server detects them anywhere in a message, and with attachments). */
	skills: boolean;
	/** `/prompt:name` entries (like skills, the server detects them anywhere in a message). */
	templates: boolean;
	/** `/prefix:name` entries (the server runs them at the start of a message, with trailing text or attachments). */
	startMacros: boolean;
	/** Open the menu only when at least one row matches, so inline `/`, attached-image drafts, or typed paths like `/etc` do not show an empty menu. */
	onlyWhenMatched: boolean;
}

export function slashScopeOf(s: { atStart: boolean; hasTrailing: boolean; attachments: number; query: string }): SlashScope {
	if (!s.atStart) return { commands: false, skills: true, templates: true, startMacros: false, onlyWhenMatched: true };
	if (s.attachments > 0 || s.hasTrailing) return { commands: false, skills: true, templates: true, startMacros: true, onlyWhenMatched: true };
	return { commands: true, skills: true, templates: true, startMacros: true, onlyWhenMatched: s.query.length > 0 };
}

/** What the input is asking the menu for: nothing, a /command (or its argument), a folder for /cd, a #file or an @mention. */
export type MenuKind = "none" | "slash" | "cd" | "file" | "mention";

/**
 * The menu above the input is one slot that four kinds of typing share. They are tried in this order, and the first one
 * that applies wins: `/cd path` (folders), a `#token` (files), an `@token` (mentions), then a `/command` or its argument.
 */
export function menuKindOf(s: { slashQuery: string | null; hasArgSuggestions: boolean; cdArg: string | null; fileMention: boolean; atMention: boolean }): MenuKind {
	if (s.cdArg !== null) return "cd";
	if (s.fileMention) return "file";
	if (s.atMention) return "mention";
	if (s.slashQuery !== null || s.hasArgSuggestions) return "slash";
	return "none";
}

/**
 * Whether the menu is showing. Esc dismisses it for the text it was pressed on. A plain `/command` menu stays out of the
 * way once images are attached (because Enter then sends), whereas inline/attachment-safe suggestions (`slashRequireMatch`)
 * open only when at least one row matches. A `#` menu waits for its first answer so it does not flash empty.
 */
export function menuOpen(
	kind: MenuKind,
	s: { dismissed: boolean; cdRows: number; fileLoaded: boolean; files: number; images: number; mentions: number; attachments: number; slashRows: number; slashRequireMatch: boolean },
): boolean {
	switch (kind) {
		case "cd": return s.cdRows > 0 && !s.dismissed;
		case "file": return !s.dismissed && (s.fileLoaded || s.files > 0 || s.images > 0);
		case "mention": return !s.dismissed && s.mentions > 0;
		case "slash":
			if (s.dismissed) return false;
			if (s.slashRequireMatch) return s.slashRows > 0;
			return s.attachments === 0;
		case "none": return false;
	}
}

/** What a key does while the menu is open. `null` = the menu does not use it and the input handles it as usual. */
export type MenuKey =
	| { do: "move"; to: number }
	| { do: "dismiss" }
	| { do: "complete" }
	| { do: "enter-folder" }
	| { do: "pick" };

/**
 * The keys of an open menu. Arrows wrap around the rows; Esc hides it; Tab completes the row (or for `/cd` the folder,
 * shell-style); Enter picks the row on a desktop keyboard (a phone's Enter is a newline). For `/cd` Enter goes to the
 * folder only if the arrows chose one, else the typed path is used as written (`enter-folder` first, then falls through).
 * Shift+Enter is never taken, and composing (IME) text is never touched.
 */
export function menuKey(key: string, s: { index: number; count: number; kind: MenuKind; shift: boolean; touch: boolean }): MenuKey | null {
	if (key === "ArrowDown" || key === "ArrowUp") return s.count ? { do: "move", to: (s.index + (key === "ArrowDown" ? 1 : -1) + s.count) % s.count } : null;
	if (key === "Escape") return { do: "dismiss" };
	if (key === "Tab" && s.count) return { do: "complete" };
	if (key === "Enter" && !s.shift && !s.touch) {
		if (s.kind === "cd") return { do: "enter-folder" };
		if (s.count) return { do: "pick" };
	}
	return null;
}
