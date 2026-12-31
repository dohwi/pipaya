import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import Type, { type TSchema } from "typebox";
import {
	cleanManualProjects,
	dissolveProject,
	isManualRoot,
	joinProject,
	manualRoot,
	newProjectId,
	rejoinGit,
	setProjectWorkdir,
	type ManualProject,
} from "./shared/sidebar-projects.ts";
import { SIDEBAR_POLICY, TAB_PIN_HINT } from "./peer-sidebar.ts";
import { shapeTile } from "./icon-tile.ts";
import { shapeOf } from "./shared/icon-shapes.ts";
import { colorOf, ICON_COLOR_NAMES, type SidebarIcon, type SidebarIconMap } from "./shared/sidebar-icons.ts";
import type { ToolDef } from "./tools.ts";

/**
 * `sidebar`: the agent arranges the sidebar the user sees, with the same edits the user makes by hand: group folders
 * into a project, take them out again, rename, pin, set the order. It edits the server-scoped `sidebar` client setting,
 * so every connected client shows the change at once (they follow `client_settings_updated`).
 */

export const SIDEBAR_TOOL = "sidebar";
const ACTIONS = ["show", "show_tab", "pin_tab", "unpin_tab", "group", "ungroup", "rejoin", "dissolve", "rename", "set_workdir", "set_icon", "reset_icon", "pin", "unpin", "order"] as const;
type Action = (typeof ACTIONS)[number];

/** The stored `sidebar` setting, as far as this tool reads and writes it (other fields are carried through untouched). */
export interface SidebarValue {
	pinnedDirs?: readonly string[];
	pinnedTabs?: string[];
	dirOrder?: readonly string[];
	tabOrder?: string[];
	dirNames?: Record<string, string>;
	groupDir?: Record<string, string>;
	projects?: readonly ManualProject[];
	ungrouped?: readonly string[];
	projectNames?: Record<string, string>;
}

/** What the tool may ask of the server; the session manager wires it to the client settings store. */
export interface SidebarOps {
	read(): SidebarValue;
	tab?(session: string, pinned: boolean | undefined, signal?: AbortSignal): Promise<string>;
	/** Store the whole value and tell every client. Synchronous with `read`, so one edit cannot interleave with another. */
	write(value: SidebarValue): void;
	/** Chosen icons, stored apart from the arrangement. */
	icons: {
		list(): SidebarIconMap;
		set(key: string, icon: SidebarIcon | null): SidebarIconMap;
		addFile(file: string, inside: (real: string) => boolean): Promise<string>;
		addPng(png: Buffer): string;
	};
	/** Whether a picture (its real path) lies in the working folder `here` or its repository, and may be read. */
	pictureAllowed(here: string, real: string): boolean;
	/** What the icon of folder `dir` is stored under. */
	folderIconKey(dir: string): string;
	/** The repository root holding `dir` (its main working tree), or null outside one. */
	repoRoot(dir: string): string | null;
	/** Whether the server lets sessions work in `dir` (workspace confinement); missing = everywhere. */
	allowedDir?(dir: string): boolean;
}

const defineTool = <T extends TSchema>(tool: AgentTool<T>): AgentTool<any> => tool;
const text = (t: string, details: Record<string, unknown> = {}): AgentToolResult<any> => ({ content: [{ type: "text", text: t }], details });

const MAX_NAME = 100;

/** `~`, relative to cwd, no trailing slash: the form the sidebar keys folders by. */
export function normDir(cwd: string, p: string): string {
	let s = p.trim();
	if (s === "~" || s.startsWith("~/")) s = join(homedir(), s.slice(1));
	const abs = isAbsolute(s) ? resolve(s) : resolve(cwd, s);
	return abs.length > 1 ? abs.replace(/\/+$/, "") : abs;
}

function findProject(list: readonly ManualProject[], ref: string): ManualProject {
	const r = ref.trim().replace(/^manual:/, "");
	const hit = list.find((p) => p.id === r) ?? list.filter((p) => p.name.toLowerCase() === r.toLowerCase())[0];
	if (!hit) throw new Error(`no hand-made project "${ref}" (projects: ${list.map((p) => `${p.name} [${p.id}]`).join(", ") || "none"})`);
	return hit;
}

export function describeSidebar(v: SidebarValue, icons: SidebarIconMap = {}): string {
	const lines: string[] = [];
	const projects = cleanManualProjects(v.projects ?? []);
	lines.push(projects.length ? `Hand-made projects (${projects.length}):` : "Hand-made projects: none");
	for (const p of projects) lines.push(`- ${p.name} [id ${p.id}]${p.workdir ? ` · workdir ${p.workdir}` : ""}\n  ${p.dirs.join("\n  ")}`);
	const names = Object.entries(v.projectNames ?? {});
	if (names.length) lines.push(`Git project names:\n${names.map(([root, n]) => `- ${root} → ${n}`).join("\n")}`);
	if (v.ungrouped?.length) lines.push(`Excluded from automatic grouping:\n- ${v.ungrouped.join("\n- ")}`);
	if (v.pinnedDirs?.length) lines.push(`Pinned folders:\n- ${v.pinnedDirs.join("\n- ")}`);
	const dirNames = Object.entries(v.dirNames ?? {});
	if (dirNames.length) lines.push(`Folder names:\n${dirNames.map(([d, n]) => `- ${d} → ${n}`).join("\n")}`);
	// the order also holds hand-made projects' own places (`manual:<id>`), which are not folders
	const order = (v.dirOrder ?? []).filter((d) => !isManualRoot(d));
	if (order.length) lines.push(`Folder order (first ${Math.min(20, order.length)} of ${order.length}):\n- ${order.slice(0, 20).join("\n- ")}`);
	const chosen = Object.entries(icons);
	if (chosen.length) lines.push(`Chosen icons (others are automatic):\n${chosen.map(([k, i]) => `- ${k} → ${i.image ? "image" : [i.text, i.color].filter(Boolean).join(" ")}`).join("\n")}`);
	lines.push("Hand-made projects and explicit opt-outs take precedence, then Git repositories. Other folders appear as relative subheadings under their outermost listed folder. Missing parents are not added. A section does not combine tabs.");
	return lines.join("\n");
}

const DESCRIPTION = [
	"Sidebar changes appear immediately on all clients. Paths: absolute, ~ or relative to cwd.",
	"show: hand-made projects (name, id, folders, workdir), git project names, pins, folder labels, order and chosen icons.",
	"group: move dirs from any previous projects into project (id/name) or create one (2+ dirs; name defaults to first folder).",
	"ungroup: separate dirs, including from automatic grouping. rejoin: restore automatic grouping. dissolve: undo a hand-made project (it stays listed when idle until then, and dissolves by itself below two folders).",
	"rename: target project (id/name or git root) or dir. Blank name resets git/folder labels.",
	"set_workdir: starting path for a hand-made project's new chats/terminals; omit path to clear. pin/unpin: keep dirs visible when idle or undo. order: put dirs first in given order.",
	"set_icon (project or dir): image; shape (color optional); or text and/or color. A text or color left out keeps its value. reset_icon: back to the automatic icon: the folder's .agents/icon.png (main checkout of a repository; saving that file is enough, no call needed), else its logo or initial. Folders listed inside a git project keep their branch icon.",
	TAB_PIN_HINT, SIDEBAR_POLICY,
].join("\n");

export const sidebarTool: ToolDef = {
	name: SIDEBAR_TOOL,
	description: "Arrange the sidebar: group folders into projects, ungroup, rename, set icons, pin, reorder.",
	create(cwd, _roots, ctx) {
		return defineTool({
			name: SIDEBAR_TOOL,
			label: "Sidebar",
			description: DESCRIPTION,
			parameters: Type.Object({
				action: Type.Unsafe<Action>({ type: "string", enum: [...ACTIONS] }),
				session: Type.Optional(Type.String({ minLength: 1, maxLength: 61, description: "show_tab, pin_tab, unpin_tab: local session handle" })),
				dirs: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 4096 }), { maxItems: 100, description: "group, ungroup, rejoin, pin, unpin, order: folders" })),
				dir: Type.Optional(Type.String({ minLength: 1, maxLength: 4096, description: "rename, set_icon, reset_icon: the folder" })),
				project: Type.Optional(Type.String({ minLength: 1, maxLength: 4096, description: "group, dissolve, rename, set_workdir, set_icon, reset_icon: a hand-made project's id or name (rename and icons also take a git repository root path)" })),
				name: Type.Optional(Type.String({ maxLength: MAX_NAME, description: "group: the new project's name; rename: the new name" })),
				path: Type.Optional(Type.String({ maxLength: 4096, description: "set_workdir: the folder; omit to clear" })),
				image: Type.Optional(Type.String({ minLength: 1, maxLength: 4096, description: "set_icon: PNG/JPEG/WebP file in this session's folder or repository" })),
				shape: Type.Optional(Type.String({ minLength: 1, maxLength: 40, description: "set_icon: built-in icon, e.g. rocket, globe, database (a wrong name lists all)" })),
				text: Type.Optional(Type.String({ minLength: 1, maxLength: 40, description: "set_icon: one letter or emoji" })),
				color: Type.Optional(Type.Unsafe<string>({ type: "string", enum: [...ICON_COLOR_NAMES], description: "set_icon: tile color" })),
			}),
			executionMode: "sequential",
			async execute(_id, p, signal) {
				const ops = ctx?.sidebar;
				if (!ops) throw new Error("the sidebar cannot be changed from this session");
				const a: Action = p.action;
				if (a === "show_tab" || a === "pin_tab" || a === "unpin_tab") {
					if (!ops.tab || !p.session || Object.keys(p).some(k => k !== "action" && k !== "session")) throw new Error(`sidebar ${a} needs only a local session handle`);
					return text(await ops.tab(p.session, a === "show_tab" ? undefined : a === "pin_tab", signal), { action: a });
				}
				if (p.session !== undefined) throw new Error("use show_tab, pin_tab or unpin_tab for a session");
				const here = ctx?.getCwd?.() ?? cwd;
				const dir = (raw: string, mustExist: boolean) => {
					const d = normDir(here, raw);
					if (ops.allowedDir && !ops.allowedDir(d)) throw new Error(`${d} is outside the workspace this server allows`);
					if (mustExist) {
						let ok = false;
						try {
							ok = statSync(d).isDirectory();
						} catch {
							/* missing */
						}
						if (!ok) throw new Error(`${d} is not a folder`);
					}
					return d;
				};
				const dirsOf = (mustExist: boolean, min = 1) => {
					const list = (p.dirs ?? []).map((x: string) => dir(x, mustExist)).filter((d: string, i: number, all: string[]) => all.indexOf(d) === i);
					if (list.length < min) throw new Error(`sidebar ${a} needs \`dirs\` with at least ${min} folder${min > 1 ? "s" : ""}`);
					return list;
				};
				const needProject = () => {
					if (!p.project?.trim()) throw new Error(`sidebar ${a} needs \`project\``);
					return p.project;
				};
				const v = ops.read();
				const over = { projects: cleanManualProjects(v.projects ?? []), ungrouped: [...(v.ungrouped ?? [])] };
				const save = (next: SidebarValue, msg: string) => {
					ops.write(next);
					return text(`${msg}\n\n${describeSidebar(next, ops.icons.list())}`, { action: a });
				};
				switch (a) {
					case "show":
						return text(describeSidebar(v, ops.icons.list()), { action: a });
					case "group": {
						if (p.project) {
							const target = findProject(over.projects, p.project);
							let next = over as { projects: readonly ManualProject[]; ungrouped: readonly string[] };
							for (const d of dirsOf(true)) next = joinProject(next, d, { root: manualRoot(target.id) });
							return save({ ...v, ...next }, `Added to project "${target.name}".`);
						}
						const dirs = dirsOf(true, 2);
						const set = new Set(dirs);
						const name = p.name?.trim() || dirs[0]!.slice(dirs[0]!.lastIndexOf("/") + 1) || dirs[0]!;
						const id = newProjectId();
						const rest = over.projects.map((x) => {
							const kept = x.dirs.filter((d) => !set.has(d));
							return x.workdir && set.has(x.workdir) ? { id: x.id, name: x.name, dirs: kept } : { ...x, dirs: kept };
						});
						const projects = cleanManualProjects([...rest, { id, name, dirs }]);
						return save({ ...v, projects, ungrouped: over.ungrouped.filter((d) => !set.has(d)) }, `Made project "${name}" [id ${id}].`);
					}
					case "ungroup": {
						const dirs = dirsOf(false);
						const { projects } = rejoinGit(over, dirs);
						const ungrouped = [...new Set([...over.ungrouped, ...dirs])];
						return save({ ...v, projects, ungrouped }, "Taken out of their projects.");
					}
					case "rejoin":
						return save({ ...v, ...rejoinGit(over, dirsOf(false)) }, "Restored automatic grouping.");
					case "dissolve": {
						const target = findProject(over.projects, needProject());
						return save({ ...v, ...dissolveProject(over, target.id) }, `Dissolved project "${target.name}".`);
					}
					case "rename": {
						const name = (p.name ?? "").trim();
						if (p.dir) {
							const d = dir(p.dir, false);
							const { [d]: _, ...rest } = v.dirNames ?? {};
							return save({ ...v, dirNames: name ? { ...rest, [d]: name } : rest }, name ? `Named folder ${d} "${name}".` : `Folder ${d} shows its default name again.`);
						}
						const ref = needProject();
						const manual = over.projects.find((x) => x.id === ref.replace(/^manual:/, "") || x.name.toLowerCase() === ref.trim().toLowerCase());
						if (manual) {
							if (!name) throw new Error("a hand-made project needs a name (use dissolve to remove it)");
							return save({ ...v, projects: over.projects.map((x) => (x.id === manual.id ? { ...x, name } : x)) }, `Renamed project to "${name}".`);
						}
						if (!isAbsolute(ref.trim()) && !ref.trim().startsWith("~")) findProject(over.projects, ref); // throws with the list
						const root = ops.repoRoot(dir(ref, false)) ?? dir(ref, false);
						const { [root]: _, ...rest } = v.projectNames ?? {};
						return save({ ...v, projectNames: name ? { ...rest, [root]: name } : rest }, name ? `Named git project ${root} "${name}".` : `Git project ${root} shows its default name again.`);
					}
					case "set_workdir": {
						const target = findProject(over.projects, needProject());
						const wd = p.path?.trim() ? dir(p.path, true) : null;
						return save({ ...v, ...setProjectWorkdir(over, target.id, wd) }, wd ? `Project "${target.name}" starts new chats in ${wd}.` : `Project "${target.name}" starts new chats in its first folder.`);
					}
					case "set_icon":
					case "reset_icon": {
						const ref = p.project?.trim() ?? "";
						if (!p.dir === !ref) throw new Error(`sidebar ${a} needs either \`dir\` or \`project\``);
						let key: string;
						if (p.dir) key = ops.folderIconKey(dir(p.dir, a === "set_icon"));
						else if (isAbsolute(ref) || ref.startsWith("~")) {
							const at = dir(ref, false);
							const root = ops.repoRoot(at);
							if (!root && a === "set_icon") throw new Error(`${at} is not in a git repository (use \`dir\` for a folder)`);
							key = root ?? at;
						} else key = manualRoot(findProject(over.projects, ref).id);
						let icon: SidebarIcon | null = null;
						if (a === "set_icon") {
							if (p.image) {
								if (p.text || p.color || p.shape) throw new Error("give only one of `image`, `shape` or `text`/`color`");
								icon = { image: await ops.icons.addFile(normDir(here, p.image), (real) => ops.pictureAllowed(here, real)) };
								signal?.throwIfAborted();
							} else if (p.shape) {
								if (p.text) throw new Error("give either `shape` or `text`");
								const shape = shapeOf(p.shape);
								const color = colorOf(p.color);
								const label = key.startsWith("manual:") ? findProject(over.projects, key).name : key.slice(key.lastIndexOf("/") + 1);
								icon = { image: ops.icons.addPng(shapeTile(shape, label, color)), shape, ...(color ? { color } : {}) };
							} else {
								if (!p.text && !p.color) throw new Error("sidebar set_icon needs `image`, `shape`, `text` or `color`");
								const held = ops.icons.list()[key];
								icon = { ...(held?.image ? {} : held), ...(p.text ? { text: p.text } : {}), ...(p.color ? { color: colorOf(p.color) } : {}) };
							}
						}
						const icons = ops.icons.set(key, icon);
						return text(`${icon ? "Icon set" : "Automatic icon restored"} for ${key}.\n\n${describeSidebar(ops.read(), icons)}`, { action: a });
					}
					case "pin":
					case "unpin": {
						const dirs = dirsOf(a === "pin");
						const cur = (v.pinnedDirs ?? []).filter((d) => !dirs.includes(d));
						return save({ ...v, pinnedDirs: a === "pin" ? [...cur, ...dirs] : cur }, a === "pin" ? "Pinned." : "Unpinned.");
					}
					case "order": {
						const dirs = dirsOf(false);
						return save({ ...v, dirOrder: [...dirs, ...(v.dirOrder ?? []).filter((d) => !dirs.includes(d))] }, "Reordered.");
					}
				}
				throw new Error(`unknown sidebar action "${String(a)}"`);
			},
		});
	},
};
