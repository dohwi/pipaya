import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import Type, { type TSchema } from "typebox";
import {
	cleanManualProjects,
	dissolveProject,
	joinProject,
	leaveProject,
	manualRoot,
	newProjectId,
	rejoinGit,
	setProjectWorkdir,
	type ManualProject,
} from "./shared/sidebar-projects.ts";
import type { ToolDef } from "./tools.ts";

/**
 * `sidebar`: the agent arranges the sidebar the user sees, with the same edits the user makes by hand: group folders
 * into a project, take them out again, rename, pin, set the order. It edits the server-scoped `sidebar` client setting,
 * so every connected client shows the change at once (they follow `client_settings_updated`).
 */

export const SIDEBAR_TOOL = "sidebar";
const ACTIONS = ["show", "group", "ungroup", "rejoin", "dissolve", "rename", "set_workdir", "pin", "unpin", "order"] as const;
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
	/** Store the whole value and tell every client. Synchronous with `read`, so one edit cannot interleave with another. */
	write(value: SidebarValue): void;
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

export function describeSidebar(v: SidebarValue): string {
	const lines: string[] = [];
	const projects = cleanManualProjects(v.projects ?? []);
	lines.push(projects.length ? `Hand-made projects (${projects.length}):` : "Hand-made projects: none");
	for (const p of projects) lines.push(`- ${p.name} [id ${p.id}]${p.workdir ? ` · workdir ${p.workdir}` : ""}\n  ${p.dirs.join("\n  ")}`);
	const names = Object.entries(v.projectNames ?? {});
	if (names.length) lines.push(`Git project names:\n${names.map(([root, n]) => `- ${root} → ${n}`).join("\n")}`);
	if (v.ungrouped?.length) lines.push(`Taken out of their git project:\n- ${v.ungrouped.join("\n- ")}`);
	if (v.pinnedDirs?.length) lines.push(`Pinned folders:\n- ${v.pinnedDirs.join("\n- ")}`);
	const dirNames = Object.entries(v.dirNames ?? {});
	if (dirNames.length) lines.push(`Folder names:\n${dirNames.map(([d, n]) => `- ${d} → ${n}`).join("\n")}`);
	if (v.dirOrder?.length) lines.push(`Folder order (first ${Math.min(20, v.dirOrder.length)} of ${v.dirOrder.length}):\n- ${v.dirOrder.slice(0, 20).join("\n- ")}`);
	lines.push("Folders in one git repository (its checkout and worktrees) are grouped automatically; hand-made projects win over that.");
	return lines.join("\n");
}

const DESCRIPTION = [
	"Arrange the sidebar the user sees (the same edits the user makes by hand; every open client shows them at once). Folders are absolute paths (~ and paths relative to the working folder are accepted). Pick `action`; each uses only the parameters named here.",
	"show: hand-made projects (name, id, folders, workdir), git project names, pinned and named folders, folder order.",
	"group (dirs, name?, project?): put folders into a hand-made project shown under one header. With `project` (its id or name) they join that project; otherwise a new project holding `dirs` (at least two) is made, named `name` (default: the first folder's name). A folder leaves any project it was in.",
	"ungroup (dirs): take folders out of their project (a hand-made project left with fewer than two folders goes away; a folder of a git repository stands on its own). rejoin (dirs): return folders to their git repository's automatic project. dissolve (project): undo a hand-made project.",
	"rename (project | dir, name): name a hand-made project (id or name), a git project (`project` = its repository root path) or a folder (`dir`); a blank name for a git project or folder goes back to the default label.",
	"set_workdir (project, path?): the folder a hand-made project's new chat / terminal starts in; omit `path` to clear. pin / unpin (dirs): keep a folder listed even with nothing open in it. order (dirs): list these folders first, in this order.",
	"Use it when the user asks to organize the sidebar; do not rearrange it on your own.",
].join("\n");

export const sidebarTool: ToolDef = {
	name: SIDEBAR_TOOL,
	description: "Arrange the sidebar: group folders into projects, ungroup, rename, pin, reorder.",
	create(cwd, _roots, ctx) {
		return defineTool({
			name: SIDEBAR_TOOL,
			label: "Sidebar",
			description: DESCRIPTION,
			parameters: Type.Object({
				action: Type.Unsafe<Action>({ type: "string", enum: [...ACTIONS] }),
				dirs: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 4096 }), { maxItems: 100, description: "group, ungroup, rejoin, pin, unpin, order: folders" })),
				dir: Type.Optional(Type.String({ minLength: 1, maxLength: 4096, description: "rename: the folder to name" })),
				project: Type.Optional(Type.String({ minLength: 1, maxLength: 4096, description: "group, dissolve, rename, set_workdir: a hand-made project's id or name (rename also takes a git repository root path)" })),
				name: Type.Optional(Type.String({ maxLength: MAX_NAME, description: "group: the new project's name; rename: the new name" })),
				path: Type.Optional(Type.String({ maxLength: 4096, description: "set_workdir: the folder; omit to clear" })),
			}),
			executionMode: "sequential",
			async execute(_id, p) {
				const ops = ctx?.sidebar;
				if (!ops) throw new Error("the sidebar cannot be changed from this session");
				const a: Action = p.action;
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
					return text(`${msg}\n\n${describeSidebar(next)}`, { action: a });
				};
				switch (a) {
					case "show":
						return text(describeSidebar(v), { action: a });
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
						let next = over as { projects: readonly ManualProject[]; ungrouped: readonly string[] };
						for (const d of dirsOf(false)) next = leaveProject(next, d, ops.repoRoot(d) !== null);
						return save({ ...v, ...next }, "Taken out of their projects.");
					}
					case "rejoin":
						return save({ ...v, ...rejoinGit(over, dirsOf(false)) }, "Returned to their git projects.");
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
