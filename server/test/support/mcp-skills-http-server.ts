// An in-process Streamable HTTP MCP server (stateless) that serves skills per the MCP Skills extension (SEP-2640).
import { createHash } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { ReadResourceRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

export interface ServedSkill {
	/** Folder name (also the frontmatter name unless `frontmatterName` overrides it). */
	name: string;
	description: string;
	/** Relative path -> content; must include SKILL.md. */
	files: Record<string, string>;
	frontmatterName?: string;
}

export interface SkillsMcpHttp {
	url: string;
	stop(): void;
	skills: ServedSkill[];
	/** Raw entries appended to the first page as-is (invalid-entry tests). */
	extraEntries: unknown[];
	/** "advertise": capability present; "probe": only `resources`; "none": neither (and no skills/list handler). */
	mode: "advertise" | "probe" | "none";
	/** skills/list behavior. */
	listMode: "ok" | "error" | "missing" | "hang";
	/** Entries per page (pagination). */
	pageSize: number;
	failLaterPage?: boolean;
	readGate?: Promise<void>;
	wrongUri?: boolean;
	readError?: boolean;
	expireRead?: boolean;
	toolCount: number;
	/** `InitializeResult.instructions` (none when unset). */
	instructions?: string;
	/** Tool calls that ran, as `<tool>:<input>`. */
	calls: string[];
	/** Served content overrides (uri -> text) that do not change the listing (digest mismatch tests). */
	tamper: Map<string, string>;
	readonly listCalls: number;
	readonly readCalls: number;
	readonly initializeCount: number;
	releaseHang(): void;
}

const digest = (s: string) => `sha256:${createHash("sha256").update(Buffer.from(s, "utf8")).digest("hex")}`;

export function skillEntry(server: string, s: ServedSkill) {
	const base = `skill://${server}/${s.name}/`;
	return {
		uri: `${base}SKILL.md`,
		frontmatter: { name: s.frontmatterName ?? s.name, description: s.description },
		resources: Object.keys(s.files).sort().map((p) => ({ uri: `${base}${p}`, digest: digest(s.files[p]!), size: Buffer.byteLength(s.files[p]!, "utf8") })),
	};
}

export function startSkillsMcpHttp(label = "docs", initial: ServedSkill[] = []): SkillsMcpHttp {
	let listCalls = 0;
	let readCalls = 0;
	let initializeCount = 0;
	let hang: { wait: Promise<void>; release: () => void } | null = null;
	const state: SkillsMcpHttp = {
		url: "",
		stop: () => {},
		skills: initial,
		extraEntries: [],
		mode: "advertise",
		listMode: "ok",
		pageSize: 2,
		toolCount: 1,
		calls: [],
		tamper: new Map(),
		get listCalls() { return listCalls; },
		get readCalls() { return readCalls; },
		get initializeCount() { return initializeCount; },
		releaseHang() {
			hang?.release();
			hang = null;
		},
	};
	const ListSkills = z.object({ method: z.literal("skills/list"), params: z.object({ cursor: z.string().optional() }).passthrough().optional() });

	const srv = Bun.serve({
		port: 0,
		async fetch(req) {
			const raw = await req.text();
			try {
				const method = (JSON.parse(raw) as { method?: string }).method;
				if (method === "initialize") initializeCount++;
				if (method === "resources/read" && state.expireRead) {
					state.expireRead = false;
					return new Response(null, { status: 404 });
				}
			} catch { /* not JSON: the transport answers */ }
			const capabilities: Record<string, unknown> = {};
			if (state.mode !== "none") capabilities.resources = { listChanged: true };
			if (state.mode === "advertise") capabilities.extensions = { "io.modelcontextprotocol/skills": {} };
			const server = new McpServer({ name: label, version: "1.0.0" }, { capabilities, ...(state.instructions ? { instructions: state.instructions } : {}) });
			for (let i = 1; i <= state.toolCount; i++) {
				server.registerTool(`op_${String(i).padStart(2, "0")}`, { description: `${label} op ${i}`, inputSchema: { input: z.string() } }, async ({ input }) => {
					state.calls.push(`op_${String(i).padStart(2, "0")}:${input}`);
					return { content: [{ type: "text", text: `${label}:${input}` }] };
				});
			}
			if (state.mode !== "none" && state.listMode !== "missing") {
				server.server.setRequestHandler(ListSkills, async (request) => {
					listCalls++;
					if (request.params?.cursor && state.failLaterPage) throw new Error("later page failed");
					if (state.listMode === "error") throw new Error("skills listing broke");
					if (state.listMode === "hang") {
						if (!hang) {
							let release!: () => void;
							const wait = new Promise<void>((r) => { release = r; });
							hang = { wait, release };
						}
						await hang.wait;
					}
					const all = [...state.skills.map((s) => skillEntry(label, s)), ...state.extraEntries];
					const start = Number(request.params?.cursor ?? "0") || 0;
					const page = all.slice(start, start + state.pageSize);
					const next = start + state.pageSize < all.length ? String(start + state.pageSize) : undefined;
					return { skills: page, ttlMs: 0, cacheScope: "private", ...(next ? { nextCursor: next } : {}) } as Record<string, unknown>;
				});
			}
			if (state.mode !== "none") {
				server.server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
					readCalls++;
					await state.readGate;
					if (state.readError) throw new Error("private server diagnostic");
					const uri = request.params.uri;
					const prefix = `skill://${label}/`;
					if (!uri.startsWith(prefix)) throw new Error(`No resource at ${uri}`);
					const [folder, ...rest] = uri.slice(prefix.length).split("/");
					const skill = state.skills.find((s) => s.name === folder);
					const text = state.tamper.get(uri) ?? skill?.files[rest.join("/")];
					if (text === undefined) throw new Error(`No resource at ${uri}`);
					return { contents: [{ uri: state.wrongUri ? `${uri}-wrong` : uri, mimeType: "text/markdown", text }] };
				});
			}
			const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
			await server.connect(transport);
			return transport.handleRequest(new Request(req.url, { method: req.method, headers: req.headers, body: raw || undefined }));
		},
	});
	state.url = `http://127.0.0.1:${srv.port}/mcp`;
	state.stop = () => {
		state.releaseHang();
		srv.stop(true);
	};
	return state;
}
