import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Configuration } from "./configuration.ts";
import { badRequest, conflict, notFound } from "./errors.ts";
import type { EventBus } from "./events.ts";
import type { McpManager } from "./mcp.ts";
import { sniffImage } from "./shared/image-header.ts";
import type { SkillService } from "./skills.ts";
import { listSubagents, subagentIconPath } from "./subagents.ts";
import { DEFAULT_TOOLS, isInside } from "./tools.ts";

export const MAX_ICON = 64 * 1024;
export const BUILTIN_ICON_TOOLS = [...DEFAULT_TOOLS, "generate_image", "mcp_search"];
export const ITEM_KINDS = ["mcp", "skill", "role"] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];
const signature = Buffer.from("89504e470d0a1a0a", "hex");

export function usableIcon(bytes: Buffer): boolean {
	if (bytes.length < 45 || bytes.length > MAX_ICON || !bytes.subarray(0, 8).equals(signature)) return false;
	const image = sniffImage(bytes);
	return Boolean(image?.width && image.height && image.width <= 512 && image.height <= 512);
}

/** Read a bounded regular file without following a leaf link. Backups preserve even broken artwork. */
export function readIconFile(path: string, backup = false): Buffer | null {
	try {
		const st = lstatSync(path, { throwIfNoEntry: false });
		if (!st?.isFile() || st.size > MAX_ICON || (!backup && st.size < 45)) return null;
		const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
		try {
			const file = fstatSync(fd);
			if (!file.isFile() || file.size !== st.size || file.ino !== st.ino || file.dev !== st.dev) return null;
			const bytes = Buffer.alloc(file.size);
			return readSync(fd, bytes, 0, bytes.length, 0) === bytes.length && (backup || usableIcon(bytes)) ? bytes : null;
		} finally {
			closeSync(fd);
		}
	} catch { return null; }
}

export interface ItemIconSources {
	dataDir: string;
	home?: string;
	confineTo?: string;
	config: Pick<Configuration, "defaultWorkdir" | "disabledSubagents">;
	skills: Pick<SkillService, "list">;
	mcp: Pick<McpManager, "info">;
}

/** The PNG files that MCP servers, skills and subagent roles show as their icon, changed by the app and by agents. */
export class ItemIcons {
	constructor(private readonly sources: ItemIconSources, private readonly bus: EventBus) {}

	/** Items whose icon can be changed, as seen from `cwd`, and whether each has a file of its own. A role's id is `<scope>/<name>`. */
	list(cwd?: string): { kind: ItemKind; id: string; custom: boolean }[] {
		const { config, home = homedir(), skills, mcp } = this.sources;
		const dir = resolve(config.defaultWorkdir(), cwd?.trim() || ".");
		const all: [ItemKind, string][] = [
			...mcp.info().servers.map((s): [ItemKind, string] => ["mcp", s.name]),
			...skills.list(dir).skills.filter((s) => s.scope !== "builtin").map((s): [ItemKind, string] => ["skill", s.name]),
			...listSubagents(dir, home, config.disabledSubagents()).map((r): [ItemKind, string] => ["role", `${r.scope}/${r.name}`]),
		];
		return all.flatMap(([kind, id]) => {
			try {
				return [{ kind, id, custom: lstatSync(this.path(kind, id, cwd), { throwIfNoEntry: false })?.isFile() ?? false }];
			} catch {
				return []; // outside the allowed workspace
			}
		});
	}

	/** Save an icon file; null removes it, which brings the automatic icon back. */
	write(kind: ItemKind, id: string, cwd: string | undefined, bytes: Buffer | null): void {
		const file = this.path(kind, id, cwd);
		if (!bytes) rmSync(file, { force: true });
		else {
			if (!usableIcon(bytes)) throw badRequest("the icon must be a PNG of at most 512px and 64 KiB");
			mkdirSync(dirname(file), { recursive: true });
			// Renamed into place: readers never see half a file, and a symlink is replaced instead of written through.
			const temp = `${file}.${randomUUID()}.tmp`;
			try {
				writeFileSync(temp, bytes, { flag: "wx" });
				renameSync(temp, file);
			} finally {
				rmSync(temp, { force: true });
			}
		}
		this.bus.publish(null, "tool_icons_updated", {}, { ephemeral: true });
	}

	/** Comes from the installed definition, never from the request. */
	path(kind: ItemKind, id: string, cwd?: string): string {
		const { dataDir, home = homedir(), confineTo, config, skills, mcp } = this.sources;
		if (kind === "mcp") {
			if (!/^[\w-]+$/.test(id) || !mcp.info().servers.some((s) => s.name === id)) throw notFound("MCP server");
			return join(dataDir, "icons", "mcp", `${id}.png`);
		}
		const dir = resolve(config.defaultWorkdir(), cwd?.trim() || ".");
		if (confineTo && !isInside(confineTo, dir)) throw badRequest("the folder is outside the workspace this server allows");
		const item = kind === "skill"
			? skills.list(dir).skills.find((s) => s.name === id)
			: listSubagents(dir, home, config.disabledSubagents()).find((r) => `${r.scope}/${r.name}` === id);
		if (!item) throw notFound(kind);
		if (item.scope === "builtin") throw conflict("built-in skills ship with the server and cannot be changed");
		const file = "path" in item ? join(dirname(item.path), "icon.png") : subagentIconPath(item, dir, home);
		if (item.scope === "project" && confineTo && !isInside(confineTo, file)) throw badRequest("the item is outside the workspace this server allows");
		return file;
	}
}
