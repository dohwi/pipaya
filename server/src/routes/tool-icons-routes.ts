import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import Type from "typebox";
import type { Configuration } from "../configuration.ts";
import { badRequest, conflict, notFound } from "../errors.ts";
import type { EventBus } from "../events.ts";
import { isValidExtensionId } from "../extension-settings.ts";
import type { ExtensionHost } from "../extensions/host.ts";
import type { McpManager } from "../mcp.ts";
import { errors } from "../schemas.ts";
import { sniffImage } from "../shared/image-header.ts";
import type { SkillService } from "../skills.ts";
import { listSubagents, subagentIconPath } from "../subagents.ts";
import { DEFAULT_TOOLS, isInside } from "../tools.ts";
import type { TypeBoxProvider } from "../typebox-provider.ts";

// A small raster beside an installed definition. Never accept a filename or a URL from the request.
const MAX_ICON = 64 * 1024;
const MAX_TOTAL = 2 * 1024 * 1024;
const signature = Buffer.from("89504e470d0a1a0a", "hex");
const usable = (bytes: Buffer): boolean => {
	if (bytes.length < 45 || bytes.length > MAX_ICON || !bytes.subarray(0, 8).equals(signature)) return false;
	const image = sniffImage(bytes);
	return Boolean(image?.width && image.height && image.width <= 512 && image.height <= 512);
};
function png(path: string): Buffer | null {
	try {
		const st = lstatSync(path, { throwIfNoEntry: false });
		if (!st?.isFile() || st.size > MAX_ICON || st.size < 45) return null;
		const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
		try {
			const file = fstatSync(fd);
			if (!file.isFile() || file.size !== st.size || file.ino !== st.ino || file.dev !== st.dev) return null;
			const bytes = Buffer.alloc(file.size);
			return readSync(fd, bytes, 0, bytes.length, 0) === bytes.length && usable(bytes) ? bytes : null;
		} finally {
			closeSync(fd);
		}
	} catch { return null; }
}

interface Sources {
	dataDir: string;
	home?: string;
	confineTo?: string;
	config: Pick<Configuration, "defaultWorkdir" | "disabledSubagents">;
	skills: Pick<SkillService, "list">;
	mcp: Pick<McpManager, "info">;
	extensions: Pick<ExtensionHost, "iconSources">;
}

function toolIcons({ dataDir, home = homedir(), confineTo, config, skills, mcp, extensions }: Sources, cwd?: string, serverOnly = false) {
	const dir = resolve(config.defaultWorkdir(), cwd?.trim() || ".");
	const images: string[] = [];
	const keys: Record<string, number> = Object.create(null);
	const owners: Record<string, string> = Object.create(null);
	let remaining = MAX_TOTAL;
	const add = (file: string, names: string[]) => {
		if (remaining < 45) return;
		const bytes = png(file);
		if (!bytes || bytes.length > remaining) return;
		remaining -= bytes.length;
		const index = images.push(bytes.toString("base64")) - 1;
		for (const name of names) keys[name] = index;
	};
	const local = (group: string, name: string) => join(dataDir, "icons", group, `${name}.png`);
	for (const name of [...DEFAULT_TOOLS, "generate_image", "mcp_search"]) add(local("tools", name), [`tool:${name}`]);
	for (const server of mcp.info().servers) {
		if (!/^[\w-]+$/.test(server.name)) continue;
		for (const tool of server.tools) owners[tool.name] = server.name;
		add(local("mcp", server.name), [`mcp:${server.name}`]);
	}
	for (const ext of extensions.iconSources()) {
		const aliases = [`server:${ext.settingsId}`, ...ext.tools.map((name) => `tool:${name}`)];
		if (ext.companion) aliases.push(`client:${ext.companion}`);
		add(ext.file, aliases);
	}
	// Client-only extensions have no unpacked package on the server.
	const clients = join(dataDir, "icons", "client");
	try {
		if (lstatSync(clients, { throwIfNoEntry: false })?.isDirectory()) {
			for (const file of readdirSync(clients).slice(0, 200)) {
				if (!file.endsWith(".png")) continue;
				const id = basename(file, ".png");
				if (isValidExtensionId(id)) add(join(clients, file), [`client:${id}`]);
			}
		}
	} catch { /* unreadable icon folder */ }
	if (!serverOnly && (!confineTo || isInside(confineTo, dir))) {
		for (const r of listSubagents(dir, home, config.disabledSubagents())) {
			if (r.scope === "project" && confineTo && !isInside(confineTo, r.file)) continue;
			const aliases = [`role:${r.scope}/${r.name}`];
			if (r.enabled && !r.overridden) aliases.push(`role:${r.name}`);
			add(subagentIconPath(r, dir, home), aliases);
		}
		const entries = skills.list(dir).skills;
		const counts = new Map<string, number>();
		for (const s of entries) {
			const base = basename(dirname(s.path));
			counts.set(base, (counts.get(base) ?? 0) + 1);
		}
		for (const s of entries) {
			const folder = dirname(s.path);
			if (s.scope === "project" && confineTo && !isInside(confineTo, folder)) continue;
			const names = [`skill:${s.name}`, `path:${s.path.replaceAll("\\", "/")}`, `path:${relative(dir, s.path).replaceAll("\\", "/")}`];
			if (counts.get(basename(folder)) === 1) names.push(`skill-dir:${basename(folder)}`);
			add(join(folder, "icon.png"), names);
		}
	}
	return { images, keys, owners };
}

const IconTarget = Type.Object({
	kind: Type.Union([Type.Literal("mcp"), Type.Literal("skill"), Type.Literal("role")]),
	id: Type.String({ minLength: 1, maxLength: 128, description: "MCP server or skill name; a role as `global/<name>` or `project/<name>`" }),
	cwd: Type.Optional(Type.String({ maxLength: 4096, description: "Working folder that resolves skills and roles" })),
	data: Type.Union([Type.String({ minLength: 1, maxLength: Math.ceil(MAX_ICON / 3) * 4, description: "base64 of a PNG, at most 512px and 64 KiB" }), Type.Null()], { description: "null removes the icon file" }),
}, { additionalProperties: false });

/** The icon file of an installed item. The path comes from its definition, never from the request. */
function iconPath({ dataDir, home = homedir(), confineTo, config, skills, mcp }: Sources, kind: "mcp" | "skill" | "role", id: string, cwd?: string): string {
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

export function registerToolIconRoutes(server: FastifyInstance, sources: Sources, bus: EventBus) {
	const app = server.withTypeProvider<TypeBoxProvider>();
	app.put("/tool-icons", {
		schema: { description: "Save or remove the icon file of an MCP server, skill or subagent role", body: IconTarget, response: { 200: Type.Object({ ok: Type.Boolean() }), ...errors(400, 401, 403, 404, 409) } },
		handler: async (req) => {
			const { kind, id, cwd, data } = req.body;
			const file = iconPath(sources, kind, id, cwd);
			if (data === null) {
				rmSync(file, { force: true });
			} else {
				const bytes = Buffer.from(data, "base64");
				if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data) || !usable(bytes)) throw badRequest("the icon must be a PNG of at most 512px and 64 KiB");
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
			bus.publish(null, "tool_icons_updated", {}, { ephemeral: true });
			return { ok: true };
		},
	});
	app.get("/tool-icons", {
		schema: {
			querystring: Type.Object({ cwd: Type.Optional(Type.String({ maxLength: 4096 })), scope: Type.Optional(Type.Literal("server")) }, { additionalProperties: false }),
			response: { 200: Type.Object({ images: Type.Array(Type.String()), keys: Type.Record(Type.String(), Type.Integer()), owners: Type.Record(Type.String(), Type.String()) }), ...errors(400, 401, 403) },
		},
		handler: async (req, reply) => {
			reply.header("cache-control", "private, no-store");
			return toolIcons(sources, req.query.cwd, req.query.scope === "server");
		},
	});
}
