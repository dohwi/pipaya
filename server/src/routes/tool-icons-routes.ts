import type { FastifyInstance } from "fastify";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import Type from "typebox";
import { badRequest } from "../errors.ts";
import { isValidExtensionId } from "../extension-settings.ts";
import type { ExtensionHost } from "../extensions/host.ts";
import { MAX_ICON, usableIcon, type ItemIcons, type ItemIconSources } from "../item-icons.ts";
import { errors } from "../schemas.ts";
import { listSubagents, subagentIconPath } from "../subagents.ts";
import { DEFAULT_TOOLS, isInside } from "../tools.ts";
import type { TypeBoxProvider } from "../typebox-provider.ts";

// A small raster beside an installed definition. Never accept a filename or a URL from the request.
const MAX_TOTAL = 2 * 1024 * 1024;
function png(path: string): Buffer | null {
	try {
		const st = lstatSync(path, { throwIfNoEntry: false });
		if (!st?.isFile() || st.size > MAX_ICON || st.size < 45) return null;
		const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
		try {
			const file = fstatSync(fd);
			if (!file.isFile() || file.size !== st.size || file.ino !== st.ino || file.dev !== st.dev) return null;
			const bytes = Buffer.alloc(file.size);
			return readSync(fd, bytes, 0, bytes.length, 0) === bytes.length && usableIcon(bytes) ? bytes : null;
		} finally {
			closeSync(fd);
		}
	} catch { return null; }
}

interface Sources extends ItemIconSources {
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

export function registerToolIconRoutes(server: FastifyInstance, sources: Sources, items: ItemIcons) {
	const app = server.withTypeProvider<TypeBoxProvider>();
	app.put("/tool-icons", {
		schema: { description: "Save or remove the icon file of an MCP server, skill or subagent role", body: IconTarget, response: { 200: Type.Object({ ok: Type.Boolean() }), ...errors(400, 401, 403, 404, 409) } },
		handler: async (req) => {
			const { kind, id, cwd, data } = req.body;
			const bytes = data === null ? null : Buffer.from(data, "base64");
			if (data !== null && !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw badRequest("the icon must be a PNG of at most 512px and 64 KiB");
			items.write(kind, id, cwd, bytes);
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
