import { skillOf } from "./tools";

export type ItemKind = "skill" | "role" | "mcp" | "client" | "server";
export interface IconCatalog { images: string[]; keys: Record<string, number>; owners?: Record<string, string> }

const builtinSkills = new Set(["pipaya-usage", "pipaya-peer", "pipaya-client-extensions", "pipaya-server-extensions"]);

export function builtinSkillIcon(id: string): string | undefined {
	return builtinSkills.has(id) ? `/skills/${id}.png` : undefined;
}

/** Only embedded PNGs. A server-provided string never becomes a network request. */
export function decodeIcons(catalog: IconCatalog): Map<string, string> {
	const urls = catalog.images.map((s) => typeof s === "string" && s.length <= 87384 && /^iVBORw0KGgo[A-Za-z0-9+/]+=*$/.test(s) ? `data:image/png;base64,${s}` : null);
	const result = new Map<string, string>();
	for (const [key, i] of Object.entries(catalog.keys)) {
		const url = Number.isInteger(i) && urls[i];
		if (url) result.set(key, url);
	}
	for (const [name, server] of Object.entries(catalog.owners ?? {})) {
		// A known tool without an image must not borrow one from a similarly named server.
		result.set(`tool:${name}`, result.get(`mcp:${server}`) ?? "");
	}
	return result;
}

/** MCP names can contain underscores. Prefer the server's exact tool mapping; for old transcripts use the longest matching server name. */
export function callImage(icons: Map<string, string>, name: string, args: Record<string, unknown>, acp?: unknown): string | undefined {
	const server = (acp as { mcpServer?: unknown } | undefined)?.mcpServer;
	if (name === "acp_tool" && typeof server === "string") return icons.get(`mcp:${server}`);
	if (name === "delegate" || name === "subagent") {
		const role = typeof args.role === "string" ? args.role.trim() : "";
		if (role && !role.includes("/")) return icons.get(`role:${role}`) ?? icons.get(`tool:${name}`);
	}
	const skill = skillOf(name, args);
	if (skill && typeof args.path === "string") {
		const path = args.path.replaceAll("\\", "/").replace(/^\.\//, "");
		return icons.get(`path:${path}`) ?? icons.get(`skill-dir:${skill}`)
			?? (/(?:^|\/)builtin-skills\/[^/]+\/skill\.md$/i.test(path) ? builtinSkillIcon(skill) : undefined);
	}
	const exact = icons.get(`tool:${name}`);
	if (exact !== undefined || !name.startsWith("mcp_") || name.length > 256) return exact || undefined;
	const qualified = name.startsWith("mcp__");
	const rest = name.slice(qualified ? 5 : 4);
	const sep = qualified ? "__" : "_";
	for (let i = rest.lastIndexOf(sep); i > 0; i = rest.lastIndexOf(sep, i - 1)) {
		const url = icons.get(`mcp:${rest.slice(0, i)}`);
		if (url) return url;
	}
	return undefined;
}
