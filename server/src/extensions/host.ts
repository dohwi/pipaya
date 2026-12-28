import type { Database } from "bun:sqlite";
import type { AgentTool, ToolExecutionMode } from "@earendil-works/pi-agent-core";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join, resolve, sep } from "node:path";
import Type from "typebox";
import type { EventBus } from "../events.ts";
import { CATALOG_ID_PATTERN, isValidExtensionId, MAX_EXTENSION_ID_LENGTH, validateServerSettingsFields } from "../extension-settings.ts";
import type { ModelRegistry } from "../models.ts";
import { DEFAULT_TOOLS, TOOL_DEFS, type ToolContext, type ToolDef } from "../tools.ts";
import { badRequest, notFound } from "../errors.ts";
import { emptyPolicy, InvalidExecutionPolicy, type ExtensionPolicies, type ExtensionSelection, type ExtensionChange } from "./policy.ts";
import { RETIRED_EXTENSIONS } from "./retired.ts";
import { markExtensionImports } from "./loader.ts";
import { ExtensionStore } from "./store.ts";
import type {
	LocalPeer, PeerNetwork, PeerNetworkRequest, ApiMethod, AskRequest, EventHandler, EventName, CommandResult, ExtensionAPI, ExtensionCaller, ExtensionCommand, ExtensionCommandFamily, ExtensionContext, MessageNote, ExtensionFactory, ExtensionFlag, ExtensionPanelEvent, ExtensionPanelNode, ExtensionGroups, ExtensionServerInfo, ExtensionModels, ExtensionTerminals, ExtensionSessions, ExtensionSessionData, ExtensionTool, PromptMode, RouteContext, RouteMethod, ServerEvent, ToolResult,
} from "./types.ts";

/** What the host needs from the session layer (set after both exist, to avoid a construction cycle). */
export interface SessionBridge {
	toolsChanged?(): void;
	localPeer?: LocalPeer;
	cwd(sessionId: string): string | undefined;
	send(sessionId: string, text: string, mode: PromptMode): Promise<unknown>;
	abort(sessionId: string): boolean;
	isRunning(sessionId: string): boolean;
	ask?(sessionId: string, toolCallId: string, req: AskRequest, signal?: AbortSignal): Promise<string>;
	sessions: ExtensionSessions;
	groups: ExtensionGroups;
	terminals: ExtensionTerminals;
	models: ExtensionModels;
	/** An OS / push notification from extension `source`; throws past the rate limit. */
	notify(source: string, n: { title: string; body?: string; sessionId?: string; key?: string; kind?: string }): void;
	defaultCwd(): string;
}

/** A request an extension makes to the server's own REST API (`pi.api.request`), already checked by the host. */
export interface InternalRequest {
	/** The extension that made it, for the log. */
	extension: string;
	method: ApiMethod;
	/** A server path starting with `/`, the query already in it. */
	url: string;
	body?: unknown;
	signal: AbortSignal;
	/** Optional paired-device identity when the extension delegates a client caller via `{ as: caller }`. */
	asDevice?: string;
	/** Optional client extension id when `{ as: caller }` delegates a `sdk.server.call` caller. */
	asExtension?: string;
}

/** What the host needs from the HTTP server (set once the server exists). */
export interface ServerBridge {
	/** Runs the request through the server's routes with the admin's rights; status and raw body. */
	request(req: InternalRequest): Promise<{ status: number; contentType: string | undefined; body: string }>;
	info(): ExtensionServerInfo;
}

export interface ExtensionHostOptions {
	policies?: ExtensionPolicies;
	db: Database;
	bus: EventBus;
	registry: ModelRegistry;
	dataDir: string;
	/** Directories scanned for extensions (each entry: `x.ts`/`x.js` or a folder). Missing directories are skipped. */
	dirs: string[];
	/** Extra explicit paths (files or folders). */
	paths?: string[];
	/** The user's home directory (tests); defaults to the OS user home. */
	home?: string;
	env?: Record<string, string | undefined>;
	log?: (msg: string) => void;
	/** How long a client's method call may take (default 20 s; the client gives up after 15). */
	methodTimeoutMs?: number;
	/** Deadline for one asynchronous tool_call decision (default 60 s). */
	toolCallTimeoutMs?: number;
	/** The per-extension settings store (`/extensions/:id/settings`). */
	settings?: {
		get(id: string): Record<string, unknown> | undefined;
		save(id: string, value: unknown, at?: number, now?: number, opts?: { by?: "extension" }): { value: Record<string, unknown>; updatedAt: number; applied: boolean };
		writeServerMeta?(id: string, fields?: readonly { key: string; secret?: boolean; readonly?: boolean }[] | "corrupt"): void;
		readServerMeta?(id: string): { serverOwned: true; corrupt?: boolean } | undefined;
	};
}

export interface ExtensionInfo {
	enabled?: boolean;
	conflicts?: ExtensionSelection[];
	name: string;
	path: string;
	tools: string[];
	commands: { name: string; description?: string; args?: string }[];
	/** Command families (`/prefix:name`), by prefix. */
	commandFamilies: { prefix: string; label?: string }[];
	methods: string[];
	/** HTTP endpoints under `/x/<name>` (`pi.registerRoute`). */
	routes: { methods: string[]; path: string; public: boolean }[];
	providers: string[];
	flags: { name: string; description?: string; type: "boolean" | "string"; value: boolean | string | undefined }[];
	events: string[];
	/** Id of the client extension this one needs on the device (`pipaya.companion` in its package.json). */
	companion?: string;
	/** From the package.json of a folder extension: shown on the settings page. */
	title?: string;
	version?: string;
	description?: string;
	/** `pipaya.descriptions` (language tag -> text). */
	descriptions?: Record<string, string>;
	/** `pipaya.translations`: language tag -> { source text -> translation } for the title and the settings form. */
	translations?: Record<string, Record<string, string>>;
	/** `pipaya.settings`: the fields of the form the settings page shows (same shape as a client manifest's `settings`; the client validates them). */
	settings?: unknown[];
	/** Id of the shared settings object (`GET/PUT /extensions/:id/settings`) behind `settings`. */
	settingsId: string;
	/** The page this extension shows above its settings form (`pi.ui.setPanel`); absent when it has none. */
	panel?: ExtensionPanelNode;
	/**
	 * Svelte components the extension carries for its own page (`pipaya.components`): names only here, the sources are
	 * `GET /server-extensions/:name/ui`. The client runs them only after the user agreed on that device.
	 */
	ui?: { components: string[]; mounts: { slot: string; component: string; order?: number }[]; replaces: Record<string, string> };
	/** True when the folder carries the client half itself (`pipaya.client`): `GET /server-extensions/:name/client` serves it. */
	clientPackage?: boolean;
	error?: string;
}

/** A client package a server extension carries is at most this big (the client's MAX_PACKAGE_BYTES plus slack for formatting). */
export const MAX_CLIENT_PACKAGE_BYTES = 2 * 1024 * 1024;

type PackageMeta = Pick<ExtensionInfo, "companion" | "title" | "version" | "description" | "descriptions" | "translations" | "settings" | "ui"> & { rootDir?: string; clientFile?: string; uiFiles?: Record<string, string> };

/** Resolves `rel` inside `dir` while rejecting symlinks on any path component and verifying `realpathSync` confinement. */
function safeContainedFile(dir: string, rel: string, maxBytes?: number): string | undefined {
	if (!rel || rel.includes("\0") || rel.includes("\\")) return undefined;
	const resolvedDir = resolve(dir);
	const candidate = resolve(resolvedDir, rel);
	if (!candidate.startsWith(resolvedDir + sep)) return undefined;
	try {
		if (lstatSync(resolvedDir).isSymbolicLink()) return undefined;
		const realDir = realpathSync(resolvedDir);
		let cur = resolvedDir;
		for (const seg of rel.split("/").filter(Boolean)) {
			if (seg === ".") continue;
			if (seg === "..") return undefined;
			cur = join(cur, seg);
			if (lstatSync(cur).isSymbolicLink()) return undefined;
		}
		const st = lstatSync(candidate);
		if (st.isSymbolicLink() || !st.isFile()) return undefined;
		if (maxBytes !== undefined && st.size > maxBytes) return undefined;
		const realFile = realpathSync(candidate);
		if (!realFile.startsWith(realDir + sep)) return undefined;
		return candidate;
	} catch {
		return undefined;
	}
}

/** Removal targets the whole installed package, never a same-name settings folder for an external or stale entry. */
function extensionRemoval({ name, path }: Pick<ExtensionInfo, "name" | "path">, installDir: string) {
	const id = name.split("/")[0]!;
	if (!existsSync(path)) return "missing";
	if (!/^[\w.-]+$/.test(id) || id.startsWith(".")) return "external";
	const entry = resolve(path);
	const root = resolve(installDir, id);
	if (!entry.startsWith(root + sep) && ![...SCRIPT_EXT].some(ext => entry === root + ext)) return "external";
	// Also refuse a package or entry replaced with a symlink since discovery.
	const rel = entry.slice(resolve(installDir).length + 1).split(sep).join("/");
	return safeContainedFile(installDir, rel) ? "managed" : "external";
}

/** A multi-entry folder is a single removal target: a missing or external sibling blocks every entry. */
export function withRemovalStatus(entries: ExtensionInfo[], installDir: string) {
	const packages = new Map<string, ReturnType<typeof extensionRemoval>>();
	for (const entry of entries) {
		const id = entry.name.split("/")[0]!;
		const status = extensionRemoval(entry, installDir);
		if (!packages.has(id) || status !== "managed") packages.set(id, status);
	}
	return entries.map(entry => ({ ...entry, removal: packages.get(entry.name.split("/")[0]!)! }));
}

function assertContainedRegularFile(rootDir: string | undefined, file: string, maxBytes: number, label: string): string {
	let st;
	try { st = lstatSync(file); } catch { throw new Error(`${label}: the file is missing`); }
	if (st.isSymbolicLink() || !st.isFile() || st.size > maxBytes) {
		throw new Error(`${label}: the file is missing, a symlink, or over ${maxBytes} bytes`);
	}
	if (rootDir) {
		let realDir: string;
		let realFile: string;
		try {
			if (lstatSync(rootDir).isSymbolicLink()) throw new Error(`${label}: extension folder is a symlink`);
			realDir = realpathSync(rootDir);
			realFile = realpathSync(file);
		} catch (e) {
			throw e instanceof Error ? e : new Error(`${label}: the file is missing`);
		}
		if (!realFile.startsWith(realDir + sep)) throw new Error(`${label}: file escapes the extension directory`);
	}
	return readFileSync(file, "utf8");
}

/** What a server extension may ask of its own page (`pipaya.components`, `pipaya.mounts`, `pipaya.replaces`). */
export const OWN_PAGE_SLOT = "extension.page.top";
export const OWN_PAGE_PART = "extension.settings";
export const MAX_UI_COMPONENTS = 20;
/** One component's source is at most this big: the client's limit for a `ui-components` component. */
export const MAX_UI_SOURCE_BYTES = 64 * 1024;
const COMPONENT_NAME = /^[A-Z][A-Za-z0-9]{0,39}$/;
const SVELTE_PATH = /^(?!.*(^|\/)\.\.?(\/|$))[\w.-]+(\/[\w.-]+)*\.svelte$/;

/**
 * `pipaya.components` (name -> a `.svelte` file inside the folder), `pipaya.mounts` and `pipaya.replaces`, bounded and
 * limited to the extension's own page: the one slot and the one part that draw it. Anything else is dropped.
 */
function ownUi(meta: any, dir?: string): { ui?: NonNullable<ExtensionInfo["ui"]>; files?: Record<string, string> } {
	const raw = meta?.components;
	if (!dir || !raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const files: Record<string, string> = {};
	for (const [name, rel] of Object.entries(raw).slice(0, MAX_UI_COMPONENTS)) {
		if (!COMPONENT_NAME.test(name) || typeof rel !== "string" || !SVELTE_PATH.test(rel)) continue;
		// A file that is missing, a symlink, outside the folder, or too big is left out here, so one bad component never breaks the others.
		const file = safeContainedFile(dir, rel, MAX_UI_SOURCE_BYTES);
		if (!file) continue;
		files[name] = file;
	}
	const components = Object.keys(files);
	if (!components.length) return {};
	const mounts: { slot: string; component: string; order?: number }[] = [];
	if (Array.isArray(meta.mounts)) {
		for (const m of meta.mounts.slice(0, MAX_UI_COMPONENTS)) {
			if (m?.slot !== OWN_PAGE_SLOT || !components.includes(m.component)) continue;
			mounts.push({ slot: OWN_PAGE_SLOT, component: m.component, ...(Number.isInteger(m.order) && Math.abs(m.order) <= 1000 ? { order: m.order } : {}) });
		}
	}
	const replaces: Record<string, string> = {};
	const wanted = meta.replaces?.[OWN_PAGE_PART];
	if (typeof wanted === "string" && components.includes(wanted)) replaces[OWN_PAGE_PART] = wanted;
	return { ui: { components, mounts, replaces }, files };
}

interface Loaded extends ExtensionInfo {
	rootDir?: string;
	clientFile?: string;
	uiFiles?: Record<string, string>;
	handlers: Map<EventName, EventHandler<any>[]>;
	toolDefs: Map<string, ExtensionTool>;
	commandDefs: Map<string, ExtensionCommand>;
	familyDefs: Map<string, ExtensionCommandFamily>;
	peerNetwork?: PeerNetwork;
	localPeer?: LocalPeer;
	methodDefs: Map<string, (params: unknown, ctx: ExtensionContext | null, caller: ExtensionCaller) => unknown>;
	routeDefs: CompiledRoute[];
	providerIds: Set<string>;
	flagDefs: Map<string, ExtensionFlag>;
	busOff: (() => void)[];
	/** Aborted when the extension unloads: its `pi.api` requests still running are given up. */
	life: AbortController;
	panelHandler?: (event: ExtensionPanelEvent, caller: ExtensionCaller) => void | Promise<void>;
}

/** The limits of a page tree: the same numbers as the client's `UI_LIMITS` (nodes, depth, bytes, id pattern). */
export const PANEL_LIMITS = Object.freeze({ nodes: 200, depth: 8, bytes: 60 * 1024, children: 50 });
const PANEL_ID = /^[a-z][a-z0-9-]{0,39}$/;
const PANEL_FIELDS = new Set(["input", "textarea", "select", "checkbox"]);

/**
 * Structural check of a page tree before it is kept and pushed: plain JSON, every node an object with a `type` and a
 * unique id, within the node, depth, children and byte limits. What each node type may carry is the client's job (it
 * validates again before drawing); this keeps a runaway tree from being stored and broadcast.
 */
/** What `pi.ui.features` reports (see `ExtensionUi.features`); the client parser in `client/src/lib/extensions/ui.ts` must accept each. */
export const PANEL_FEATURES: readonly string[] = Object.freeze(["list.tone", "alert.inlineIcon"]);

export function checkPanel(input: unknown): ExtensionPanelNode {
	let json: string | undefined;
	try { json = JSON.stringify(input); } catch { /* cyclic or BigInt */ }
	if (json === undefined) throw new Error("the panel must be plain JSON");
	if (Buffer.byteLength(json) > PANEL_LIMITS.bytes) throw new Error(`the panel must be at most ${PANEL_LIMITS.bytes} bytes of JSON`);
	const root: unknown = JSON.parse(json);
	const ids = new Set<string>();
	let count = 0;
	const claim = (id: unknown, path: string): void => {
		if (typeof id !== "string" || !PANEL_ID.test(id)) throw new Error(`${path}: expected an id matching ${PANEL_ID}`);
		if (ids.has(id)) throw new Error(`${path}: duplicate id ${id}`);
		ids.add(id);
	};
	const visit = (node: unknown, depth: number, path: string): void => {
		if (!node || typeof node !== "object" || Array.isArray(node)) throw new Error(`${path}: expected a node object`);
		const n = node as Record<string, unknown>;
		if (typeof n.type !== "string") throw new Error(`${path}.type: expected a string`);
		claim(n.id, `${path}.id`);
		if (++count > PANEL_LIMITS.nodes) throw new Error(`the panel must contain at most ${PANEL_LIMITS.nodes} nodes`);
		if (depth > PANEL_LIMITS.depth) throw new Error(`${path}: nesting must be at most ${PANEL_LIMITS.depth} levels deep`);
		const lists: [unknown, string][] = [];
		if (n.type === "tabs") {
			if (!Array.isArray(n.items)) throw new Error(`${path}.items: expected a list of tabs`);
			n.items.forEach((item, i) => {
				const tab = item as Record<string, unknown> | null;
				if (!tab || typeof tab !== "object") throw new Error(`${path}.items[${i}]: expected an object`);
				claim(tab.id, `${path}.items[${i}].id`);
				lists.push([tab.children, `${path}.items[${i}].children`]);
			});
		} else if (n.children !== undefined) lists.push([n.children, `${path}.children`]);
		for (const [kids, where] of lists) {
			if (!Array.isArray(kids) || kids.length > PANEL_LIMITS.children) throw new Error(`${where}: expected a list of at most ${PANEL_LIMITS.children} nodes`);
			kids.forEach((child, i) => visit(child, depth + 1, `${where}[${i}]`));
		}
	};
	visit(root, 1, "panel");
	return root as ExtensionPanelNode;
}

/** Finds the node with `id` and whether any ancestor container (`form`, `tabs`, etc.) is disabled. */
function findPanelTarget(root: ExtensionPanelNode, id: string): { node: Record<string, unknown>; ancestorDisabled: boolean } | undefined {
	const stack: { node: Record<string, unknown>; disabled: boolean }[] = [{ node: root, disabled: false }];
	while (stack.length) {
		const { node: n, disabled } = stack.pop()!;
		if (n.id === id) return { node: n, ancestorDisabled: disabled };
		const nextDisabled = disabled || n.disabled === true;
		if (Array.isArray(n.children)) {
			for (const child of n.children as Record<string, unknown>[]) stack.push({ node: child, disabled: nextDisabled });
		}
		if (Array.isArray(n.fields)) {
			for (const child of n.fields as Record<string, unknown>[]) stack.push({ node: child, disabled: nextDisabled });
		}
		if (n.type === "tabs" && Array.isArray(n.items)) {
			for (const item of n.items as Record<string, unknown>[]) {
				const itemDisabled = nextDisabled || item.disabled === true;
				if (Array.isArray(item.children)) {
					for (const child of item.children as Record<string, unknown>[]) stack.push({ node: child, disabled: itemDisabled });
				}
			}
		}
	}
	return undefined;
}

/** Collects every declared field node (`input`, `textarea`, `select`, `checkbox`) inside a `form` subtree. */
function collectFormFields(form: ExtensionPanelNode): Map<string, { node: Record<string, unknown>; disabled: boolean }> {
	const out = new Map<string, { node: Record<string, unknown>; disabled: boolean }>();
	const stack: { node: Record<string, unknown>; disabled: boolean }[] = [{ node: form, disabled: form.disabled === true }];
	while (stack.length) {
		const { node: n, disabled } = stack.pop()!;
		const nextDisabled = disabled || n.disabled === true;
		if (n !== form && typeof n.id === "string" && PANEL_FIELDS.has(String(n.type))) {
			out.set(n.id, { node: n, disabled: nextDisabled });
		}
		if (Array.isArray(n.children)) {
			for (const child of n.children as Record<string, unknown>[]) stack.push({ node: child, disabled: nextDisabled });
		}
		if (Array.isArray(n.fields)) {
			for (const child of n.fields as Record<string, unknown>[]) stack.push({ node: child, disabled: nextDisabled });
		}
		if (n.type === "tabs" && Array.isArray(n.items)) {
			for (const item of n.items as Record<string, unknown>[]) {
				const itemDisabled = nextDisabled || item.disabled === true;
				if (Array.isArray(item.children)) {
					for (const child of item.children as Record<string, unknown>[]) stack.push({ node: child, disabled: itemDisabled });
				}
			}
		}
	}
	return out;
}

const ENTRY_FILES = ["index.ts", "index.js", "index.mjs"];
const SCRIPT_EXT = new Set([".ts", ".js", ".mjs"]);
const MAX_ERRORS = 100;
const FAMILY_NAME = /^[A-Za-z0-9_.-]{1,80}$/;
const MAX_FAMILY_ENTRIES = 500;
const METHOD_NAME = /^[A-Za-z0-9_-]{1,80}$/;
/** Extension HTTP endpoints live under this prefix: `/x/<extension>/<path>`. */
export const ROUTE_PREFIX = "/x/";
const ROUTE_METHODS: readonly RouteMethod[] = ["GET", "POST", "PUT", "PATCH", "DELETE"];
const MAX_ROUTES = 50;
const ROUTE_SEGMENT = /^(?:[A-Za-z0-9._~-]+|:[A-Za-z_][A-Za-z0-9_]{0,39})$/;

interface CompiledRoute {
	methods: RouteMethod[];
	path: string;
	public: boolean;
	maxBodyBytes?: number;
	timeoutMs?: number;
	segments: string[];
	handler: (req: Request, ctx: RouteContext) => unknown;
}

/** `/a/:id/*` -> segments, or an error for anything else. */
function compileRoutePath(path: unknown): string[] {
	if (typeof path !== "string" || !path.startsWith("/") || path.length > 200) throw new Error(`invalid route path "${String(path)}": it must start with "/" (at most 200 characters)`);
	const segments = path === "/" ? [] : path.slice(1).replace(/\/$/, "").split("/");
	segments.forEach((seg, i) => {
		if (seg === "*" && i === segments.length - 1) return;
		if (!ROUTE_SEGMENT.test(seg)) throw new Error(`invalid route path "${path}": segment "${seg}" must be letters, digits, "._~-", a ":name" parameter or a final "*"`);
	});
	return segments;
}

/** The parameters of `parts` if they match `segments`, else null. */
function matchSegments(segments: string[], parts: string[]): Record<string, string> | null {
	const params: Record<string, string> = {};
	for (let i = 0; i < segments.length; i++) {
		const seg = segments[i]!;
		if (seg === "*") { params["*"] = parts.slice(i).join("/"); return params; }
		const part = parts[i];
		if (part === undefined || part === "") return null;
		if (seg.startsWith(":")) {
			try { params[seg.slice(1)] = decodeURIComponent(part); } catch { return null; }
		} else if (seg !== part) return null;
	}
	return parts.length === segments.length ? params : null;
}
/**
 * The app's own slash commands (client `COMMANDS` in client/src/lib/commands.ts). An extension cannot take these names:
 * built-in commands are never overridden. client/tests/commands-reserved.test.ts keeps the two lists equal.
 */
export const RESERVED_COMMANDS = Object.freeze(["new", "clear", "model", "resume", "rename", "close", "cd", "compact", "goal", "budget", "retry", "stop", "cancel", "fork", "tree", "copy", "delete", "btw", "reopen", "branch", "regenerate", "abort", "cwd", "compress", "remove", "rm"]);
/** A method a client waits on must answer: the client gives up after 15 s, so the server stops waiting a little later. */
const METHOD_TIMEOUT_MS = 20_000;
const API_METHODS: readonly ApiMethod[] = ["GET", "POST", "PUT", "PATCH", "DELETE"];

const str = (v: unknown, max: number): string | undefined => (typeof v === "string" && v.trim() && v.length <= max ? v : undefined);

const LANG_TAG = /^[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,3}$/;
/** `pipaya.translations`, bounded: at most 10 languages of 300 entries, each text at most 2000 characters. Bad entries are dropped. */
function translationTable(raw: unknown): Record<string, Record<string, string>> | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const out: Record<string, Record<string, string>> = {};
	for (const [tag, table] of Object.entries(raw).slice(0, 10)) {
		if (!LANG_TAG.test(tag) || !table || typeof table !== "object" || Array.isArray(table)) continue;
		const d: Record<string, string> = {};
		for (const [k, v] of Object.entries(table).slice(0, 300)) { const t = str(v, 2000); if (t && k.trim() && k.length <= 2000) Object.defineProperty(d, k, { value: t, enumerable: true, writable: true, configurable: true }); }
		if (Object.keys(d).length) out[tag] = d;
	}
	return Object.keys(out).length ? out : undefined;
}

/** What a folder extension's package.json tells the settings page (all optional, none of it trusted). */
function packageMeta(json: any, dir?: string): PackageMeta {
	const meta = json?.pipaya;
	const out: PackageMeta = { ...(dir ? { rootDir: resolve(dir) } : {}) };
	const c = meta?.companion;
	if (typeof c === "string" && CATALOG_ID_PATTERN.test(c) && c.length <= MAX_EXTENSION_ID_LENGTH) out.companion = c;
	const title = str(meta?.title, 80); if (title) out.title = title;
	const version = str(json?.version, 40); if (version) out.version = version;
	const description = str(json?.description, 500); if (description) out.description = description;
	if (meta?.descriptions && typeof meta.descriptions === "object" && !Array.isArray(meta.descriptions)) {
		const d: Record<string, string> = {};
		for (const [k, v] of Object.entries(meta.descriptions).slice(0, 10)) { const t = str(v, 500); if (t && k.length <= 35) d[k] = t; }
		if (Object.keys(d).length) out.descriptions = d;
	}
	const translations = translationTable(meta?.translations); if (translations) out.translations = translations;
	if (Array.isArray(meta?.settings) && meta.settings.length <= 20) out.settings = meta.settings;
	const own = ownUi(meta, dir);
	if (own.ui) { out.ui = own.ui; out.uiFiles = own.files; }
	// `pipaya.client`: a built client package inside the folder (relative, no symlinks, never outside it).
	const client = meta?.client;
	if (dir && typeof client === "string" && /^(?!.*(^|\/)\.\.?(\/|$))[\w.-]+(\/[\w.-]+)*\.json$/.test(client)) {
		const file = safeContainedFile(dir, client, MAX_CLIENT_PACKAGE_BYTES);
		if (file) out.clientFile = file;
	}
	return out;
}

const ROUTE_TIMEOUT_MS = 30_000;
const DEFAULT_CALLER: ExtensionCaller = Object.freeze({ role: "admin", device: null });

export class ExtensionHost {
	private loaded: Loaded[] = [];
	/** The extensions that loaded without an error; asked on every tool call and model call, so kept rather than filtered each time. */
	private running: Loaded[] = [];
	private loadChain: Promise<ExtensionInfo[]> | null = null;
	private bridge?: SessionBridge;
	private serverBridge?: ServerBridge;
	private channels = new Map<string, Set<(data: unknown) => void>>();
	private version = 0;
	private policy = emptyPolicy();
	private policyProblem?: InvalidExecutionPolicy;
	private reloading = false;
	private closed = false;
	get generation(): number { return this.version; }
	get changing(): boolean { return this.reloading || this.closed; }
	readonly errors: { at: number; extension: string; where: string; message: string }[] = [];
	private log: (msg: string) => void;
	private store: ExtensionStore;

	constructor(private opts: ExtensionHostOptions) {
		this.log = opts.log ?? (() => {});
		this.store = new ExtensionStore(opts.db);
	}

	attach(bridge: SessionBridge): void {
		this.bridge = bridge;
	}

	attachServer(bridge: ServerBridge): void {
		this.serverBridge = bridge;
	}

	/** `pi.api.request`: checks the call, then runs it through the server within the method time limit. */
	private async apiRequest(ext: Loaded, method: unknown, path: unknown, body: unknown, o: { query?: Record<string, unknown>; signal?: AbortSignal; as?: ExtensionCaller } = {}): Promise<{ status: number; body: any }> {
		const server = this.serverBridge;
		if (!server) throw new Error("the server API is not ready");
		if (typeof method !== "string" || !API_METHODS.includes(method.toUpperCase() as ApiMethod)) throw new Error(`invalid method; use ${API_METHODS.join(", ")}`);
		// A server route only: "/sessions", never "http://…", "//host/…" or a path with a backslash some parsers read as a host.
		if (typeof path !== "string" || !/^\/(?![/\\])/.test(path) || /[\\\s#]/.test(path) || path.length > 2000) throw new Error(`invalid path "${String(path)}": it must be a server route starting with "/" (an absolute URL is refused)`);
		let url = path;
		if (o.query !== undefined) {
			if (!o.query || typeof o.query !== "object" || Array.isArray(o.query)) throw new Error("query must be an object");
			const q = new URLSearchParams();
			for (const [k, v] of Object.entries(o.query)) if (v !== undefined && v !== null) q.append(k, String(v));
			const text = q.toString();
			if (text) url += (url.includes("?") ? "&" : "?") + text;
		}
		ext.life.signal.throwIfAborted();
		o.signal?.throwIfAborted();
		const ms = this.opts.methodTimeoutMs ?? METHOD_TIMEOUT_MS;
		const signal = AbortSignal.any([ext.life.signal, AbortSignal.timeout(ms), ...(o.signal ? [o.signal] : [])]);
		if (o.as && o.as.role !== "admin" && o.as.role !== "device") throw new Error("invalid caller for pi.api.request");
		const asDevice = o.as?.role === "device" ? (o.as.device ?? "paired") : undefined;
		const asExtension = o.as?.extension;
		let res;
		try {
			res = await server.request({
				extension: ext.name,
				method: method.toUpperCase() as ApiMethod,
				url,
				...(body !== undefined ? { body } : {}),
				...(asDevice !== undefined ? { asDevice } : {}),
				...(asExtension !== undefined ? { asExtension } : {}),
				signal,
			});
		} catch (e) {
			if (signal.aborted) throw signal.reason instanceof Error && signal.reason.name !== "TimeoutError" ? signal.reason : new Error(`${method} ${path} did not answer within ${ms} ms`);
			throw e;
		}
		if (!res.body) return { status: res.status, body: null };
		if (/[/+]json\b/i.test(res.contentType ?? "")) {
			try { return { status: res.status, body: JSON.parse(res.body) }; } catch { /* sent as JSON but is not: the text */ }
		}
		return { status: res.status, body: res.body };
	}

	/** Default places: `<dataDir>/extensions` and `~/.agents/extensions`. */
	static defaultDirs(dataDir: string, home = homedir()): string[] {
		return [join(dataDir, "extensions"), join(home, ".agents", "extensions")];
	}

	// ── loading ─────────────────────────────────────────────────────────────

	private discover(): { name: string; entry: string; meta: PackageMeta }[] {
		const out: { name: string; entry: string; meta: PackageMeta }[] = [];
		const seen = new Set<string>();
		const add = (name: string, entry: string, meta: PackageMeta = {}) => { if (!seen.has(entry)) { seen.add(entry); out.push({ name, entry, meta }); } };
		const fromDir = (dir: string, name: string) => {
			const pkg = join(dir, "package.json");
			let companion: PackageMeta = { rootDir: resolve(dir) };
			if (existsSync(pkg)) {
				try {
					const pkgFile = safeContainedFile(dir, "package.json");
					if (pkgFile) {
						const json = JSON.parse(readFileSync(pkgFile, "utf8"));
						const meta = json?.pipaya;
						companion = packageMeta(json, dir);
						const listed = meta?.extensions;
						if (Array.isArray(listed)) {
							for (const rel of listed) {
								if (typeof rel !== "string" || !SCRIPT_EXT.has(extname(rel))) continue;
								const entryFile = safeContainedFile(dir, rel);
								if (entryFile) add(`${name}/${basename(rel, extname(rel))}`, entryFile, companion);
							}
							return;
						}
					}
				} catch { /* fall through to index */ }
			}
			const index = ENTRY_FILES.map((f) => safeContainedFile(dir, f)).find((f): f is string => Boolean(f));
			if (index) add(name, index, companion);
		};
		const fromPath = (p: string, explicit = false) => {
			let st;
			try { st = lstatSync(p); } catch { return; }
			if (st.isSymbolicLink()) {
				if (!explicit) {
					this.log(`skipping symlink extension path: ${p}`);
					return;
				}
				try { st = statSync(p); } catch { return; }
			}
			if (st.isDirectory()) fromDir(p, basename(p));
			else if (st.isFile() && SCRIPT_EXT.has(extname(p))) add(basename(p, extname(p)), p);
		};
		for (const dir of this.opts.dirs) {
			let names: string[];
			try { names = readdirSync(dir).sort(); } catch { continue; }
			for (const n of names) if (!n.startsWith(".") && n !== "node_modules") fromPath(join(dir, n), false);
		}
		for (const p of this.opts.paths ?? []) fromPath(resolve(p), true);
		// One extension per name: the same folder name in two places (installed into the data folder and also kept in
		// ~/.agents/extensions) would load twice, run its hooks twice and list one name twice. The first place wins.
		const names = new Set<string>();
		return out.filter((e) => {
			if (!names.has(e.name)) return names.add(e.name), true;
			this.log(`extension ${e.name} is also at ${e.entry}; loading only the first one`);
			return false;
		});
	}

	load(): Promise<ExtensionInfo[]> {
		return this.enqueue(() => this.loadOnce());
	}

	/** A mutation reads, validates and writes in the same queue as discovery, including concurrent reloads. */
	configure(extension: string, change: ExtensionChange): Promise<ExtensionInfo[]> {
		return this.enqueue(async () => {
			const ext = this.loaded.find(e => e.name === extension);
			if (!ext) throw notFound("extension");
			if (!this.opts.policies) throw badRequest("execution settings are not available");
			let policy;
			try { policy = this.opts.policies.read(); }
			catch (cause) {
				if (!(cause instanceof InvalidExecutionPolicy) || !this.policyProblem || !("enabled" in change) || !change.enabled) throw cause;
				policy = emptyPolicy();
				for (const item of this.discover()) policy.disabled.add(item.name.split("/")[0]!);
				policy.disabled.delete(ext.name.split("/")[0]!);
				this.opts.policies.recover(policy);
				return this.loadOnce();
			}
			if ("enabled" in change) {
				if (change.enabled) policy.disabled.delete(ext.name.split("/")[0]!);
				else policy.disabled.add(ext.name.split("/")[0]!);
			} else {
				const { kind, name, provider } = change;
				const choice = this.selections().get(`${kind}:${name}`);
				if (!choice?.candidates.includes(extension) || (provider !== null && !choice.candidates.includes(provider))) throw badRequest("unknown extension provider");
				if (provider === null) policy.providers.delete(`${kind}:${name}`);
				else policy.providers.set(`${kind}:${name}`, provider);
			}
			this.opts.policies.write(policy);
			return this.loadOnce();
		});
	}

	private enqueue(work: () => Promise<ExtensionInfo[]>): Promise<ExtensionInfo[]> {
		const next = (this.loadChain ?? Promise.resolve([] as ExtensionInfo[])).catch(() => []).then(() => {
			if (this.closed) throw new Error("extension host is closed");
			return work();
		});
		this.loadChain = next;
		void next.then(() => {}, () => {}).then(() => {
			if (this.loadChain === next) this.loadChain = null;
		});
		return next;
	}

	private async loadOnce(): Promise<ExtensionInfo[]> {
		this.reloading = true;
		try {
			await this.unloadAll();
			this.policyProblem = undefined;
			try { this.policy = this.opts.policies?.read() ?? emptyPolicy(); }
			catch (cause) {
				if (!(cause instanceof InvalidExecutionPolicy)) throw cause;
				this.policy = emptyPolicy();
				this.policyProblem = cause;
				this.log(cause.message);
			}
			await this.loadEntries();
		} finally {
			this.reloading = false;
			this.bridge?.toolsChanged?.();
			this.opts.bus.publish(null, "extensions_updated", { names: this.loaded.map(l => l.name) });
		}
		await this.emit("extensions_loaded", { names: this.running.map(l => l.name) }, null);
		return this.list();
	}

	private async loadEntries(): Promise<void> {
		const v = ++this.version;
		const entries = this.discover();
		// A reload must pick up the whole folder, not just the entry file (see loader.ts).
		markExtensionImports(entries.map((e) => e.entry), v);
		for (const { name, entry, meta } of entries) {
			if (RETIRED_EXTENSIONS.has(name.split("/")[0]!)) { this.log(`extension ${name} is built into the server now; not loading it (you can delete it)`); continue; }
			const ext = this.blank(name, entry);
			Object.assign(ext, meta);
			ext.enabled = !this.policyProblem && !this.policy.disabled.has(name.split("/")[0]!);
			if (this.policyProblem) ext.error = this.policyProblem.message;
			this.loaded.push(ext);
			try {
				if (isValidExtensionId(ext.settingsId) && this.opts.settings?.writeServerMeta && !this.opts.settings.readServerMeta?.(ext.settingsId)?.corrupt) {
					const schema = this.serverSettingsSchema(ext.settingsId);
					if (schema !== undefined) {
						this.opts.settings.writeServerMeta(ext.settingsId, schema);
					} else if (this.opts.settings.get(ext.settingsId) !== undefined) {
						this.opts.settings.writeServerMeta(ext.settingsId);
					}
				}
				// Retain the settings owner and masking schema even when no code may run.
				if (!ext.enabled) continue;
				const mod = await import(`${entry}?v=${v}`);
				const factory: ExtensionFactory | undefined = typeof mod.default === "function" ? mod.default : undefined;
				if (!factory) throw new Error("the file must `export default` a function (pi) => { ... }");
				await factory(this.apiFor(ext));
			} catch (e) {
				ext.error = e instanceof Error ? e.message : String(e);
				this.recordError(name, "load", e);
				this.cleanup(ext); // a half-registered extension must not stay active
			}
		}
		this.running = this.loaded.filter((l) => l.enabled && !l.error);
	}

	async reload(): Promise<ExtensionInfo[]> {
		return this.load();
	}

	private blank(name: string, path: string): Loaded {
		return {
			name, path, settingsId: name.split("/")[0]!, tools: [], commands: [], commandFamilies: [], methods: [], routes: [], providers: [], flags: [], events: [],
			handlers: new Map(), toolDefs: new Map(), commandDefs: new Map(), familyDefs: new Map(), methodDefs: new Map(), routeDefs: [],
			providerIds: new Set(), flagDefs: new Map(), busOff: [], life: new AbortController(),
		};
	}

	private cleanup(ext: Loaded): void {
		for (const id of ext.providerIds) this.opts.registry.models.deleteProvider(id);
		for (const off of ext.busOff) off();
		ext.life.abort(new Error(`extension ${ext.name} was unloaded`));
		ext.handlers.clear(); ext.toolDefs.clear(); ext.commandDefs.clear(); ext.familyDefs.clear(); ext.methodDefs.clear();
		ext.providerIds.clear(); ext.flagDefs.clear(); ext.busOff = []; ext.routeDefs = [];
		ext.panel = undefined; ext.panelHandler = undefined;
		ext.tools = []; ext.commands = []; ext.commandFamilies = []; ext.methods = []; ext.routes = []; ext.providers = []; ext.flags = []; ext.events = [];
	}

	private async unloadAll(): Promise<void> {
		// Revoke the entire generation before awaiting even the first shutdown hook.
		this.running = [];
		for (const ext of this.loaded) ext.life.abort(new Error(`extension ${ext.name} was unloaded`));
		for (const ext of this.loaded) {
			// Let the extension release what it opened before its handlers are dropped.
			for (const h of ext.error ? [] : ext.handlers.get("extension_unload") ?? []) {
				try { await Promise.race([Promise.resolve(h({ name: ext.name }, null as unknown as ExtensionContext)), new Promise((r) => setTimeout(r, 2000))]); }
				catch (e) { this.recordError(ext.name, "on:extension_unload", e); }
			}
			delete ext.peerNetwork;
			delete ext.localPeer;
			this.cleanup(ext);
		}
		this.loaded = [];
		this.channels.clear();
	}

	async shutdown(): Promise<void> {
		this.closed = true;
		await this.loadChain?.catch(() => {});
		await this.unloadAll();
	}

	/** Fixed image beside a single script, or at the root of a folder package. */
	iconSources() {
		const selected = this.selections();
		return this.loaded.map(({ rootDir, path, settingsId, companion, tools, name }) => ({
			file: rootDir ? join(rootDir, "icon.png") : `${path.slice(0, -extname(path).length)}.png`,
			settingsId, companion, tools: tools.filter(t => selected.get(`tool:${t}`)?.selected === name),
		}));
	}

	list(): ExtensionInfo[] {
		const choices = [...this.selections().values()].filter(c => c.builtin || c.candidates.length > 1 || !c.selected || this.policy.providers.has(`${c.kind}:${c.name}`));
		return this.loaded.map(({ enabled, name, path, tools, commands, commandFamilies, methods, routes, providers, flags, events, companion, title, version, description, descriptions, translations, settings, settingsId, clientFile, panel, ui, error }) => ({
			enabled, conflicts: choices.filter(c => c.candidates.includes(name)),
			name, path, tools, commands, commandFamilies, methods, routes, providers, settingsId, ...(companion ? { companion } : {}), ...(enabled && clientFile && existsSync(clientFile) ? { clientPackage: true } : {}),
			...(title ? { title } : {}), ...(version ? { version } : {}), ...(description ? { description } : {}), ...(descriptions ? { descriptions } : {}), ...(translations ? { translations } : {}), ...(settings ? { settings } : {}),
			flags: flags.map((f) => ({ ...f, value: this.flagValue(f.name) })), events, ...(panel ? { panel } : {}), ...(enabled && ui ? { ui } : {}), ...(error ? { error } : {}),
		}));
	}

	/** Bind a peer tool to one registration. An old request must never reach a replacement network. */
	peerBridge(): ((request: PeerNetworkRequest) => Promise<string>) | undefined {
		const ext = this.active().find(e => e.peerNetwork);
		const handler = ext?.peerNetwork;
		if (!ext || !handler) return;
		return async request => {
			if (!this.active().includes(ext) || handler !== ext.peerNetwork || !ext.localPeer) throw new Error("Peer network is unavailable");
			return handler(request, ext.localPeer);
		};
	}

	private active(): Loaded[] {
		return this.running;
	}

	private recordError(extension: string, where: string, e: unknown): void {
		const message = e instanceof Error ? e.message : String(e);
		this.errors.push({ at: Date.now(), extension, where, message });
		if (this.errors.length > MAX_ERRORS) this.errors.shift();
		this.log(`extension ${extension} (${where}): ${message}`);
		try { this.opts.bus.publish(null, "extension_error", { extension, where, message }, { ephemeral: true }); } catch { /* never fail the caller */ }
	}

	// ── API handed to an extension ──────────────────────────────────────────

	private flagValue(name: string): boolean | string | undefined {
		const def = this.loaded.flatMap((l) => (l.flagDefs.has(name) ? [l.flagDefs.get(name)!] : []))[0];
		const raw = (this.opts.env ?? process.env)[`PIPAYA_FLAG_${name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`];
		if (raw === undefined) return def?.default;
		return def?.type === "string" ? raw : !["0", "false", ""].includes(raw.toLowerCase());
	}

	private apiFor(ext: Loaded): ExtensionAPI {
		const inactivePeer = async (): Promise<never> => { throw new Error("Peer network is inactive"); };
		const bridgeSessions = (): ExtensionSessions => {
			if (!this.bridge) throw new Error("sessions are not ready");
			return this.bridge.sessions;
		};
		const bridged = (what: string): SessionBridge => {
			if (!this.bridge) throw new Error(`${what} are not ready`);
			return this.bridge;
		};
		const sessionData = this.store.sessionData(ext.name);
		const own = (what: string, name: string, has: boolean) => { if (has) throw new Error(`${what} "${name}" is already registered by this extension`); };
		return {
			Type: Type as ExtensionAPI["Type"],
			name: ext.name,
			dataDir: this.ensureDataDir(ext.name),
			settings: ((): ExtensionAPI["settings"] => {
				const id = ext.name.split("/")[0]!;
				const store = () => {
					if (!this.opts.settings) throw new Error("settings are not available");
					return this.opts.settings;
				};
				return {
					id,
					get: () => store().get(id) ?? {},
					set: (value) => {
						const s = store();
						if (!s.readServerMeta?.(id)?.corrupt) {
							s.writeServerMeta?.(id, this.serverSettingsSchema(id));
						}
						const saved = s.save(id, value, undefined, undefined, { by: "extension" });
						if (saved.applied) this.opts.bus.publish(null, "extension_settings_updated", { id, action: "saved", updatedAt: saved.updatedAt });
						return saved.value;
					},
					onChange: (handler) => {
						const off = this.opts.bus.subscribe((e) => {
							if (e.type !== "extension_settings_updated" || (e.data as { id?: string })?.id !== id) return;
							try { void Promise.resolve(handler(store().get(id) ?? {})).catch((err) => this.recordError(ext.name, "settings:onChange", err)); }
							catch (err) { this.recordError(ext.name, "settings:onChange", err); }
						});
						ext.busOff.push(off);
						return off;
					},
				};
			})(),
			ui: {
				features: PANEL_FEATURES,
				invalidateIcons: () => {
					if (!ext.life.signal.aborted) this.opts.bus.publish(null, "tool_icons_updated", {}, { ephemeral: true });
				},
				setPanel: (node) => {
					if (ext.life.signal.aborted) return;
					const next = node === null ? undefined : checkPanel(node);
					if (JSON.stringify(next ?? null) === JSON.stringify(ext.panel ?? null)) return;
					ext.panel = next;
					this.opts.bus.publish(null, "extension_panel_updated", { extension: ext.name, panel: next ?? null }, { ephemeral: true });
				},
				onEvent: (handler) => { ext.panelHandler = handler; },
			},
			home: this.opts.home ?? homedir(),
			defaultCwd: () => this.bridge?.defaultCwd() ?? process.cwd(),
			sessions: new Proxy({} as ExtensionSessions & { data: ExtensionSessionData }, {
				get: (_t, prop) => (prop === "data" ? sessionData : (bridgeSessions() as unknown as Record<string | symbol, unknown>)[prop]),
			}),
			get groups(): ExtensionGroups {
				return bridged("groups").groups;
			},
			get models(): ExtensionModels {
				return bridged("models").models;
			},
			get terminals(): ExtensionTerminals {
				return bridged("terminals").terminals;
			},
			subscribe: (handler, o) => {
				ext.life.signal.throwIfAborted();
				const types = o?.types?.length ? new Set(o.types) : null;
				const off = this.opts.bus.subscribe((e) => {
					if (ext.life.signal.aborted || (types && !types.has(e.type))) return;
					try { void Promise.resolve(handler(e as ServerEvent)).catch((err) => this.recordError(ext.name, "subscribe", err)); } catch (err) { this.recordError(ext.name, "subscribe", err); }
				}, o?.sessionId);
				ext.busOff.push(off);
				return off;
			},
			notify: (n) => {
				if (!this.bridge) throw new Error("notifications are not ready");
				this.bridge.notify(ext.name, n);
			},
			on: (event, handler) => {
				const list = ext.handlers.get(event) ?? [];
				list.push(handler as EventHandler<any>);
				ext.handlers.set(event, list);
				if (!ext.events.includes(event)) ext.events.push(event);
			},
			registerTool: (tool) => {
				ext.life.signal.throwIfAborted();
				if (typeof tool.name !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(tool.name) || Object.hasOwn(Object.prototype, tool.name) || tool.name.startsWith("mcp_") || tool.name === "generate_image") throw new Error(`invalid tool name "${tool.name}"`);
				own("tool", tool.name, ext.toolDefs.has(tool.name));
				ext.toolDefs.set(tool.name, { ...tool, name: tool.name, parameters: tool.parameters, description: tool.description, execute: tool.execute.bind(tool) });
				ext.tools.push(tool.name);
				if (this.running.includes(ext)) this.bridge?.toolsChanged?.();
			},
			registerCommand: (name, command) => {
				if (!/^[A-Za-z0-9_-]{1,40}$/.test(name)) throw new Error(`invalid command name "${name}"`);
				if (RESERVED_COMMANDS.includes(name.toLowerCase())) throw new Error(`command "/${name}" is built into the app and cannot be overridden`);
				own("command", name, ext.commandDefs.has(name));
				ext.commandDefs.set(name, command);
				ext.commands.push({ name, description: command.description, ...(command.args ? { args: command.args } : {}) });
			},
			registerCommands: (prefix, family) => {
				if (!/^[a-z][a-z0-9-]{0,19}$/.test(prefix)) throw new Error(`invalid command prefix "${prefix}"`);
				if (prefix === "skill") throw new Error(`command prefix "${prefix}" is reserved`);
				own("command family", prefix, ext.familyDefs.has(prefix));
				for (const other of this.loaded) if (other !== ext && other.familyDefs.has(prefix)) throw new Error(`command prefix "${prefix}" is already used by ${other.name}`);
				ext.familyDefs.set(prefix, family);
				ext.commandFamilies.push({ prefix, ...(family.label ? { label: family.label } : {}) });
			},
			peerManage: true,
			get localPeer() { return ext.localPeer ?? inactivePeer; },
			registerPeerNetwork: (handler: PeerNetwork) => {
				if (ext.life.signal.aborted || typeof handler !== "function" || !this.loaded.includes(ext) || ext.error || this.loaded.some((other) => !other.error && other.peerNetwork)) throw new Error("invalid or duplicate peer network");
				// A stale release must not revoke a later registration of the same handler.
				const registration: PeerNetwork = (request, local) => handler(request, local);
				ext.peerNetwork = registration;
				ext.localPeer = async (request, source) => {
					if (ext.peerNetwork !== registration || !this.active().includes(ext) || !this.bridge?.localPeer) return inactivePeer();
					return this.bridge.localPeer(request, source);
				};
				if (this.running.includes(ext)) this.bridge?.toolsChanged?.();
				return () => {
					if (ext.peerNetwork !== registration) return;
					delete ext.peerNetwork;
					delete ext.localPeer;
					if (this.running.includes(ext)) this.bridge?.toolsChanged?.();
				};
			},
			registerMethod: (name, handler) => {
				if (typeof name !== "string" || !METHOD_NAME.test(name)) throw new Error(`invalid method name "${name}"`);
				own("method", name, ext.methodDefs.has(name));
				ext.methodDefs.set(name, handler);
				ext.methods.push(name);
			},
			registerRoute: (route) => {
				if (!route || typeof route !== "object" || typeof route.handler !== "function") throw new Error("a route needs a path and a handler");
				const segments = compileRoutePath(route.path);
				const raw = route.method ?? "GET";
				const methods = raw === "*" ? [...ROUTE_METHODS] : [...new Set(Array.isArray(raw) ? raw : [raw])];
				if (!methods.length || methods.some((m) => !ROUTE_METHODS.includes(m))) throw new Error(`invalid route method; use ${ROUTE_METHODS.join(", ")} or "*"`);
				if (ext.routeDefs.length >= MAX_ROUTES) throw new Error(`at most ${MAX_ROUTES} routes per extension`);
				const key = segments.map((s) => (s.startsWith(":") ? ":" : s)).join("/");
				for (const r of ext.routeDefs) {
					if (r.segments.map((s) => (s.startsWith(":") ? ":" : s)).join("/") === key && r.methods.some((m) => methods.includes(m))) throw new Error(`route ${route.path} is already registered by this extension`);
				}
				const path = "/" + segments.join("/");
				const maxBodyBytes = route.maxBodyBytes !== undefined && Number.isInteger(route.maxBodyBytes) && route.maxBodyBytes > 0 ? Math.min(route.maxBodyBytes, 16 * 1024 * 1024) : undefined;
				const timeoutMs = route.timeoutMs !== undefined && Number.isInteger(route.timeoutMs) && route.timeoutMs > 0 ? Math.min(route.timeoutMs, 300_000) : undefined;
				ext.routeDefs.push({ methods, path, public: route.public === true, ...(maxBodyBytes !== undefined ? { maxBodyBytes } : {}), ...(timeoutMs !== undefined ? { timeoutMs } : {}), segments, handler: route.handler });
				ext.routes.push({ methods, path, public: route.public === true });
			},
			registerProvider: (provider) => {
				ext.life.signal.throwIfAborted();
				this.opts.registry.models.setProvider(provider);
				ext.providerIds.add(provider.id);
				if (!ext.providers.includes(provider.id)) ext.providers.push(provider.id);
				this.opts.bus.publish(null, "provider_updated", { id: provider.id, configured: true });
			},
			unregisterProvider: (id) => {
				if (!ext.providerIds.delete(id)) return;
				ext.providers = ext.providers.filter((p) => p !== id);
				this.opts.registry.models.deleteProvider(id);
			},
			builtinTool: (name, cwd) => TOOL_DEFS[name]?.create(cwd),
			registerFlag: (name, flag = {}) => {
				ext.flagDefs.set(name, flag);
				ext.flags.push({ name, description: flag.description, type: flag.type ?? (typeof flag.default === "string" ? "string" : "boolean"), value: undefined });
			},
			getFlag: (name) => this.flagValue(name),
			emit: (sessionId, type, data, o) => {
				if (ext.life.signal.aborted) return;
				this.opts.bus.publish(sessionId, "extension_event", { extension: ext.name, type, data: data ?? null }, { ephemeral: o?.ephemeral });
			},
			events: {
				on: (channel, handler) => {
					ext.life.signal.throwIfAborted();
					const set = this.channels.get(channel) ?? new Set();
					set.add(handler);
					this.channels.set(channel, set);
					const off = () => set.delete(handler);
					ext.busOff.push(off);
					return off;
				},
				emit: (channel, data) => {
					for (const h of [...(this.channels.get(channel) ?? [])]) {
						try { void Promise.resolve(h(data)).catch((e) => this.recordError(ext.name, `events:${channel}`, e)); } catch (e) { this.recordError(ext.name, `events:${channel}`, e); }
					}
				},
			},
			api: {
				request: (method, path, body, o) => this.apiRequest(ext, method, path, body, o),
			},
			server: {
				info: () => {
					if (!this.serverBridge) throw new Error("the server is not ready");
					return this.serverBridge.info();
				},
			},
			log: (...args) => this.log(`[${ext.name}] ${args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ")}`),
		};
	}

	// ── context ─────────────────────────────────────────────────────────────

	context(sessionId: string, extension: string, cwdOverride?: string): ExtensionContext {
		const bridge = this.bridge;
		return {
			sessionId,
			cwd: cwdOverride ?? bridge?.cwd(sessionId) ?? "",
			appendEntry: (type, data) => {
				const entry = this.store.appendEntry(sessionId, extension, type, data);
				this.opts.bus.publish(sessionId, "extension_entry", entry);
			},
			entries: (type) => this.store.entries(sessionId, extension, type),
			sendUserMessage: async (text, mode) => {
				if (!bridge) throw new Error("sessions are not ready");
				await bridge.send(sessionId, text, mode ?? (bridge.isRunning(sessionId) ? "follow_up" : "prompt"));
			},
			abort: () => bridge?.abort(sessionId) ?? false,
			isRunning: () => bridge?.isRunning(sessionId) ?? false,
			ask: (toolCallId, req, signal) => bridge?.ask ? bridge.ask(sessionId, toolCallId, req, signal) : Promise.reject(new Error("asking the user is not available")),
		};
	}

	// ── events ──────────────────────────────────────────────────────────────

	/**
	 * Runs every handler of `event` in load order. `step` folds each non-empty result into the caller's state
	 * (and may return true to stop). A throwing handler is logged and skipped; it never breaks the agent.
	 */
	async emit(event: EventName, payload: any, sessionId: string | null, step?: (result: any) => boolean | void, signal?: AbortSignal): Promise<void> {
		for (const ext of this.active()) {
			for (const handler of ext.handlers.get(event) ?? []) {
				if (ext.life.signal.aborted) break;
				try {
					const ctx = sessionId ? this.context(sessionId, ext.name) : (null as unknown as ExtensionContext);
					const result = event === "tool_call" ? await this.timedToolCall(handler, payload, ctx, ext.name, signal) : await handler(payload, ctx);
					if (result !== undefined && result !== null && step && step(result) === true) return;
				} catch (e) {
					this.recordError(ext.name, `on:${event}`, e);
				}
			}
		}
	}

	/** A missing decision must not silently authorize a tool or leave a question card open. A throw retains its existing skip semantics. */
	private async timedToolCall(handler: (payload: any, ctx: ExtensionContext) => unknown, payload: unknown, ctx: ExtensionContext, extension: string, stop?: AbortSignal): Promise<unknown> {
		if (stop?.aborted) return { block: true, reason: "Operation aborted" };
		const ms = this.opts.toolCallTimeoutMs ?? 60_000;
		const lifetime = new AbortController();
		const bounded = ctx && { ...ctx, ask: async (id: string, req: AskRequest, signal?: AbortSignal) => {
			const active = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
			active.throwIfAborted();
			return ctx.ask(id, req, active);
		} };
		let timer: ReturnType<typeof setTimeout> | undefined;
		let onStop: (() => void) | undefined;
		try {
			const timeout = new Promise<{ block: true; reason: string }>((resolve) => {
				// A stopped run does not wait for the decision: the tool will not run.
				onStop = () => resolve({ block: true, reason: "Operation aborted" });
				stop?.addEventListener("abort", onStop, { once: true });
				timer = setTimeout(() => {
					const reason = `Extension ${extension}: tool_call did not answer within ${ms} ms`;
					this.recordError(extension, "on:tool_call", new Error(reason));
					resolve({ block: true, reason });
				}, ms);
			});
			return await Promise.race([handler(payload, bounded), timeout]);
		} finally {
			clearTimeout(timer);
			if (onStop) stop?.removeEventListener("abort", onStop);
			lifetime.abort();
		}
	}

	/** Fire and forget, for observation-only events. */
	notify(event: EventName, payload: any, sessionId: string | null): void {
		if (!this.has(event)) return;
		void this.emit(event, payload, sessionId);
	}

	has(event: EventName): boolean {
		return this.active().some((e) => e.handlers.has(event));
	}

	// ── tools ───────────────────────────────────────────────────────────────

	/** No implicit takeover: keep built-ins, and withhold ambiguous extension names until the owner chooses. */
	private selections(): Map<string, ExtensionSelection> {
		const out = new Map<string, ExtensionSelection>();
		const add = (owner: string, kind: ExtensionSelection["kind"], name: string) => {
			const key = `${kind}:${name}`;
			const builtin = kind === "tool" && Object.hasOwn(TOOL_DEFS, name);
			const entry = out.get(key) ?? { kind, name, candidates: [], builtin, selected: null };
			entry.candidates.push(owner);
			out.set(key, entry);
		};
		for (const e of this.active()) {
			for (const name of e.toolDefs.keys()) add(e.name, "tool", name);
			for (const name of e.commandDefs.keys()) add(e.name, "command", name);
		}
		for (const [key, entry] of out) {
			const choice = this.policy.providers.get(key);
			entry.selected = choice !== undefined ? (entry.candidates.includes(choice) ? choice : null)
				: entry.builtin || entry.candidates.length > 1 ? null : entry.candidates[0]!;
		}
		return out;
	}

	private *selectedTools() {
		const selected = this.selections();
		for (const ext of this.active()) for (const tool of ext.toolDefs.values()) {
			if (selected.get(`tool:${tool.name}`)?.selected === ext.name) yield { ext, tool };
		}
	}

	toolDefs(): Record<string, ToolDef> {
		const defs: Record<string, ToolDef> = { ...TOOL_DEFS };
		for (const { ext, tool } of this.selectedTools()) defs[tool.name] = this.wrapTool(ext, tool);
		return defs;
	}

	alwaysTools(): string[] {
		return [...this.selectedTools()].filter(({ tool }) => tool.alwaysActive).map(({ tool }) => tool.name);
	}

	/** All added tools are optional. Replacements retain the original tool's switch/lock. */
	switchableTools(): string[] {
		return [...this.selectedTools()].map(({ tool }) => tool.name).filter(name => !Object.hasOwn(TOOL_DEFS, name));
	}

	defaultTools(): string[] {
		const names = new Set(DEFAULT_TOOLS);
		for (const { tool } of this.selectedTools()) if (tool.defaultActive !== false) names.add(tool.name);
		return [...names];
	}

	private wrapTool(ext: Loaded, t: ExtensionTool): ToolDef {
		const executionMode: ToolExecutionMode | undefined =
			t.executionMode === "parallel" || t.executionMode === "sequential" ? t.executionMode : undefined;
		return {
			name: t.name,
			description: t.description,
			create: (cwd, _roots, ctx?: ToolContext): AgentTool<any> => ({
				name: t.name,
				label: t.label ?? t.name,
				description: t.description,
				parameters: t.parameters,
				...(executionMode ? { executionMode } : {}),
				execute: async (toolCallId, params, signal, onUpdate) => {
					if (ext.life.signal.aborted || !this.running.includes(ext)) throw new Error(`extension ${ext.name} was unloaded`);
					const active = signal ? AbortSignal.any([signal, ext.life.signal]) : ext.life.signal;
					active.throwIfAborted();
					if (this.changing || this.selections().get(`tool:${t.name}`)?.selected !== ext.name) throw new Error(`tool ${t.name} is no longer available`);
					const ectx = this.context(ctx?.sessionId ?? "", ext.name, cwd);
					const out: ToolResult = await t.execute(toolCallId, params, ectx, active, onUpdate ? (p) => {
						if (!active.aborted) onUpdate({ content: p.content as any, details: p.details ?? {} });
					} : undefined);
					active.throwIfAborted();
					return { content: out.content as any, details: out.details ?? {} };
				},
			}),
		};
	}

	// ── commands & methods ──────────────────────────────────────────────────

	commands(): { name: string; description?: string; args?: string; extension: string }[] {
		const selected = this.selections();
		return this.active().flatMap((e) => e.commands.filter(c => selected.get(`command:${c.name}`)?.selected === e.name).map((c) => ({ ...c, extension: e.name })));
	}

	/** Every command family's entries for `cwd`, e.g. `{ prefix: "prompt", entries: [{ name: "review" }] }`. A failing family lists nothing. */
	async commandEntries(cwd: string): Promise<{ prefix: string; label?: string; extension: string; entries: { name: string; description?: string; args?: string }[] }[]> {
		const out: { prefix: string; label?: string; extension: string; entries: { name: string; description?: string; args?: string }[] }[] = [];
		for (const ext of this.active()) {
			for (const [prefix, family] of ext.familyDefs) {
				let entries: { name: string; description?: string; args?: string }[] = [];
				try {
					const raw = await Promise.race([Promise.resolve(family.list(cwd)), new Promise<never>((_, reject) => setTimeout(() => reject(new Error("list timed out")), 5000))]);
					entries = (Array.isArray(raw) ? raw : [])
						.filter((c) => c && typeof c.name === "string" && FAMILY_NAME.test(c.name))
						.slice(0, MAX_FAMILY_ENTRIES)
						.map((c) => ({ name: c.name, ...(typeof c.description === "string" ? { description: c.description.slice(0, 300) } : {}), ...(typeof c.args === "string" ? { args: c.args.slice(0, 60) } : {}) }));
				} catch (e) {
					this.recordError(ext.name, `commands:${prefix}`, e);
				}
				out.push({ prefix, ...(family.label ? { label: family.label } : {}), extension: ext.name, entries });
			}
		}
		return out;
	}

	ownsCommand(name: string): boolean {
		const family = /^([a-z][a-z0-9-]{0,19}):[A-Za-z0-9_.-]{1,80}$/.exec(name)?.[1];
		return this.active().some(ext => ext.commandDefs.has(name) || (family !== undefined && ext.familyDefs.has(family)));
	}

	/** `/name args` or `/prefix:name args` → the handler's outcome, or undefined when no extension owns that command. */
	async runCommand(sessionId: string, text: string): Promise<{ handled: true; prompt?: string; note?: MessageNote; title?: string } | undefined> {
		const fam = /^\/([a-z][a-z0-9-]{0,19}):([A-Za-z0-9_.-]{1,80})(?:\s+([\s\S]*))?$/.exec(text.trim());
		if (fam) {
			for (const ext of this.active()) {
				const family = ext.familyDefs.get(fam[1]!);
				if (!family) continue;
				try {
					return this.commandOutcome(await family.run(fam[2]!, (fam[3] ?? "").trim(), this.context(sessionId, ext.name)));
				} catch (e) {
					this.recordError(ext.name, `commands:${fam[1]}`, e);
					throw e;
				}
			}
			return undefined;
		}
		const m = /^\/([A-Za-z0-9_-]{1,40})(?:\s+([\s\S]*))?$/.exec(text.trim());
		if (!m) return undefined;
		for (const ext of this.active()) {
			const cmd = ext.commandDefs.get(m[1]!);
			if (cmd && this.selections().get(`command:${m[1]}`)?.selected !== ext.name) continue;
			if (!cmd) continue;
			try {
				return this.commandOutcome(await cmd.handler((m[2] ?? "").trim(), this.context(sessionId, ext.name)));
			} catch (e) {
				this.recordError(ext.name, `command:${m[1]}`, e);
				throw e;
			}
		}
		if (this.ownsCommand(m[1]!)) throw new Error(`Choose a provider for /${m[1]} in extension settings`);
		return undefined;
	}

	private commandOutcome(res: CommandResult): { handled: true; prompt?: string; note?: MessageNote; title?: string } {
		if (typeof res === "string") return { handled: true, prompt: res };
		if (!res || typeof res !== "object" || typeof res.prompt !== "string") return { handled: true };
		return { handled: true, prompt: res.prompt, ...(res.note ? { note: res.note } : {}), ...(typeof res.title === "string" ? { title: res.title } : {}) };
	}

	async callMethod(extension: string, name: string, params: unknown, sessionId: string | null, caller: ExtensionCaller = DEFAULT_CALLER): Promise<{ found: boolean; result?: unknown }> {
		const ext = this.active().find((e) => e.name === extension);
		const fn = ext?.methodDefs.get(name);
		if (!ext || !fn) return { found: false };
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const call = Promise.resolve(fn(params, sessionId ? this.context(sessionId, ext.name) : null, caller));
			const ms = this.opts.methodTimeoutMs ?? METHOD_TIMEOUT_MS;
			const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`method ${name} did not answer within ${ms} ms`)), ms); });
			return { found: true, result: (await Promise.race([call, late])) ?? null };
		} catch (e) {
			this.recordError(ext.name, `method:${name}`, e);
			throw e;
		} finally {
			clearTimeout(timer);
		}
	}

	// ── HTTP routes ─────────────────────────────────────────────────────────

	/** The route that answers `method path` (a full path starting with ROUTE_PREFIX), with its extension and parameters. */
	findRoute(method: string, path: string): { extension: string; route: CompiledRoute; params: Record<string, string> } | undefined {
		if (!path.startsWith(ROUTE_PREFIX)) return undefined;
		const rest = path.slice(ROUTE_PREFIX.length);
		// The longest name wins: `pack/sub` before `pack` (a folder may hold several extensions).
		const owners = this.active().filter((e) => e.routeDefs.length && (rest === e.name || rest.startsWith(`${e.name}/`)))
			.sort((a, b) => b.name.length - a.name.length);
		const ext = owners[0];
		if (!ext) return undefined;
		const tail = rest.slice(ext.name.length).replace(/^\//, "");
		const parts = tail === "" ? [] : tail.split("/");
		if (parts.length > 1 && parts.at(-1) === "") parts.pop(); // `/x/a/b/` is `/x/a/b`
		for (const route of ext.routeDefs) {
			if (!route.methods.includes(method as RouteMethod)) continue;
			const params = matchSegments(route.segments, parts);
			if (params) return { extension: ext.name, route, params };
		}
		return undefined;
	}

	/** Whether `method path` is an extension route that needs no token (asked before authentication). */
	isPublicRoute(method: string, path: string): boolean {
		return this.findRoute(method === "HEAD" ? "GET" : method, path)?.route.public === true;
	}

	/** Runs a route handler with a bounded timeout; its errors are recorded and become a 500. */
	async runRoute(extension: string, route: CompiledRoute, req: Request, ctx: RouteContext): Promise<unknown> {
		const ms = route.timeoutMs ?? ROUTE_TIMEOUT_MS;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const late = new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error(`route ${route.path} did not answer within ${ms} ms`)), ms);
			});
			return await Promise.race([Promise.resolve(route.handler(req, ctx)), late]);
		} catch (e) {
			this.recordError(extension, `route:${route.path}`, e);
			throw e;
		} finally {
			clearTimeout(timer);
		}
	}

	/**
	 * What the user did on an extension's page (a button, a form). The event must name a node of the page as it is now,
	 * of the right kind, so a stale or invented one is refused before the extension sees it.
	 */
	async panelEvent(extension: string, event: unknown, caller: ExtensionCaller = DEFAULT_CALLER): Promise<{ found: boolean }> {
		const ext = this.active().find((e) => e.name === extension);
		if (!ext?.panel || !ext.panelHandler) return { found: false };
		const e = event as Record<string, unknown> | null;
		if (!e || typeof e !== "object" || typeof e.id !== "string") throw new Error("event.id: expected a string");
		const found = findPanelTarget(ext.panel, e.id);
		if (!found) throw new Error(`event.id: unknown target ${e.id}`);
		const { node, ancestorDisabled } = found;
		if (ancestorDisabled || node.disabled === true) throw new Error(`event.id: target ${e.id} is disabled`);
		let safe: ExtensionPanelEvent;
		if (e.type === "action") {
			if (node.type !== "button") throw new Error("event.type: action needs a button");
			safe = { type: "action", id: e.id };
		} else if (e.type === "change") {
			if (!PANEL_FIELDS.has(String(node.type))) throw new Error("event.type: change needs a field");
			if (node.type === "checkbox") {
				if (typeof e.value !== "boolean") throw new Error("event.value: checkbox expects a boolean");
			} else {
				if (typeof e.value !== "string") throw new Error("event.value: field expects a string");
				if (e.value.length > 16_000) throw new Error("event.value: exceeds 16000 characters");
				if (node.type === "select" && Array.isArray(node.options)) {
					const opts = (node.options as Record<string, unknown>[]).map((o) => o?.value).filter((v): v is string => typeof v === "string");
					if (opts.length && !opts.includes(e.value)) throw new Error("event.value: not one of the select options");
				}
			}
			safe = { type: "change", id: e.id, value: e.value };
		} else if (e.type === "submit") {
			if (node.type !== "form") throw new Error("event.type: submit needs a form");
			const values = e.values;
			if (!values || typeof values !== "object" || Array.isArray(values)) throw new Error("event.values: expected an object of strings and booleans");
			const entries = Object.entries(values as Record<string, unknown>);
			if (entries.length > 50) throw new Error("event.values: at most 50 fields");
			const declaredFields = collectFormFields(node as ExtensionPanelNode);
			const clean: Record<string, string | boolean> = {};
			for (const [k, v] of entries) {
				if (!PANEL_ID.test(k) || k === "__proto__" || k === "constructor" || k === "prototype") {
					throw new Error(`event.values: invalid field id ${k}`);
				}
				const declared = declaredFields.get(k);
				if (!declared) throw new Error(`event.values: unknown field ${k}`);
				if (declared.disabled) throw new Error(`event.values: field ${k} is disabled`);
				if (declared.node.type === "checkbox") {
					if (typeof v !== "boolean") throw new Error(`event.values.${k}: checkbox expects a boolean`);
				} else {
					if (typeof v !== "string") throw new Error(`event.values.${k}: field expects a string`);
					if (declared.node.type === "select" && Array.isArray(declared.node.options)) {
						const opts = (declared.node.options as Record<string, unknown>[]).map((o) => o?.value).filter((x): x is string => typeof x === "string");
						if (opts.length && !opts.includes(v)) throw new Error(`event.values.${k}: not one of the select options`);
					}
				}
				if (typeof v === "string" && v.length > 16_000) throw new Error(`event.values.${k}: exceeds 16000 characters`);
				Object.defineProperty(clean, k, { value: v, enumerable: true, writable: true, configurable: true });
			}
			for (const [fid, f] of declaredFields) {
				if (!f.disabled && f.node.required === true) {
					const val = clean[fid];
					if (val === undefined || val === "") throw new Error(`event.values.${fid}: required field missing`);
				}
			}
			safe = { type: "submit", id: e.id, values: clean };
		} else throw new Error("event.type: expected action, change or submit");
		const ms = this.opts.methodTimeoutMs ?? METHOD_TIMEOUT_MS;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`the page handler did not answer within ${ms} ms`)), ms); });
			await Promise.race([Promise.resolve(ext.panelHandler(safe, caller)), late]);
			return { found: true };
		} catch (err) {
			this.recordError(ext.name, "panel:event", err);
			throw err;
		} finally {
			clearTimeout(timer);
		}
	}

	/**
	 * Entries extensions stored on a session, oldest first, for clients that want to render them. Filtered in SQL (a long
	 * session can hold thousands); `after` (an entry id) and `limit` page through them.
	 */
	allEntries(sessionId: string, extension?: string, type?: string, page: { after?: number; limit?: number } = {}): { id: number; extension: string; type: string; data: unknown; createdAt: number }[] {
		return this.store.allEntries(sessionId, extension, type, page);
	}

	/** The sources of the Svelte components a server extension carries for its own page; undefined when it has none. */
	ownUi(extension: string): { components: Record<string, string>; mounts: NonNullable<ExtensionInfo["ui"]>["mounts"]; replaces: Record<string, string> } | undefined {
		const ext = this.active().find((e) => e.name === extension);
		if (!ext?.ui || !ext.uiFiles) return undefined;
		const components: Record<string, string> = {};
		for (const [name, file] of Object.entries(ext.uiFiles)) {
			components[name] = assertContainedRegularFile(ext.rootDir, file, MAX_UI_SOURCE_BYTES, `component ${name}`);
		}
		return { components, mounts: ext.ui.mounts, replaces: ext.ui.replaces };
	}

	/** The client package a server extension carries (`pipaya.client`), as parsed JSON; undefined when it has none. */
	clientPackage(extension: string): unknown {
		const ext = this.loaded.find((e) => e.enabled && (e.name === extension || e.name.split("/")[0] === extension));
		const file = ext?.clientFile;
		if (!file) return undefined;
		let text: string;
		try {
			text = assertContainedRegularFile(ext.rootDir, file, MAX_CLIENT_PACKAGE_BYTES, "client package");
		} catch (e) {
			if (e instanceof Error && e.message.includes("is missing")) return undefined;
			throw e;
		}
		return JSON.parse(text);
	}

	/** Returns the declared `pipaya.settings` schema for a server extension owning `settingsId` (loaded or on disk), or `"corrupt"` when malformed. */
	serverSettingsSchema(settingsId: string): { key: string; secret?: boolean; readonly?: boolean }[] | "corrupt" | undefined {
		const loadedMatches = this.loaded.filter((e) => e.settingsId === settingsId);
		const candidateFolders = new Set<string>();
		for (const e of loadedMatches) {
			if (e.rootDir) candidateFolders.add(e.rootDir);
		}
		if (/^[\w.-]+$/.test(settingsId) && !settingsId.startsWith(".")) {
			for (const dir of this.opts.dirs) candidateFolders.add(join(dir, settingsId));
		}
		for (const folder of candidateFolders) {
			let hasPkgOnDisk = false;
			try { lstatSync(join(folder, "package.json")); hasPkgOnDisk = true; } catch { /* ENOENT */ }
			if (!hasPkgOnDisk) continue;
			const pkgFile = safeContainedFile(folder, "package.json", 512 * 1024);
			if (!pkgFile) return "corrupt";
			try {
				const json = JSON.parse(readFileSync(pkgFile, "utf8")) as unknown;
				if (!json || typeof json !== "object" || Array.isArray(json)) return "corrupt";
				const rec = json as Record<string, unknown>;
				if (!Object.hasOwn(rec, "pipaya") || rec.pipaya === undefined) continue;
				if (!rec.pipaya || typeof rec.pipaya !== "object" || Array.isArray(rec.pipaya)) return "corrupt";
				const pipaya = rec.pipaya as Record<string, unknown>;
				const sid = typeof pipaya.settingsId === "string" ? pipaya.settingsId : settingsId;
				if (sid !== settingsId) continue;
				if (!Object.hasOwn(pipaya, "settings") || pipaya.settings === undefined) continue;
				return validateServerSettingsFields(pipaya.settings);
			} catch {
				return "corrupt";
			}
		}
		const extWithSettings = loadedMatches.find((e) => e.settings !== undefined);
		if (extWithSettings?.settings !== undefined) return validateServerSettingsFields(extWithSettings.settings);
		return undefined;
	}

	/** Whether any server extension (loaded or on disk) owns `settingsId`. */
	hasServerSettingsOwner(settingsId: string): boolean {
		if (this.loaded.some((e) => e.settingsId === settingsId)) return true;
		if (!/^[\w.-]+$/.test(settingsId) || settingsId.startsWith(".")) return false;
		for (const dir of this.opts.dirs) {
			const folder = join(dir, settingsId);
			if (safeContainedFile(folder, "package.json", 512 * 1024)) return true;
			if (ENTRY_FILES.some((f) => Boolean(safeContainedFile(folder, f)))) return true;
		}
		return false;
	}

	ensureDataDir(extension: string): string {
		const dir = join(this.opts.dataDir, "extension-data", extension.replace(/[^\w.-]+/g, "_"));
		mkdirSync(dir, { recursive: true });
		return dir;
	}
}
