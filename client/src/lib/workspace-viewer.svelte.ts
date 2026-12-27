import { SvelteMap } from "svelte/reactivity";
import type { Zone } from "./layout";
import type { Api } from "./api";
import { ApiError, errorText, isUnsupportedRoute } from "./api";
import type { ChatState } from "./chat.svelte";
import { localeTag, t } from "./i18n";
import { mergeEntries, under } from "./tree-actions";
import type { PipayaEvent } from "./types";
import {
	buildEditHunk,
	deriveLatestTurnEdits,
	normalizeRelPath,
	type DiffHunk,
	type DiffLine,
	type WorkspaceChange,
	type WorkspaceDiffData,
	type WorkspaceEntry,
	type WorkspaceFileData,
} from "./workspace-edits";

export {
	buildEditHunk,
	deriveLatestTurnEdits,
	normalizeRelPath,
	type DiffHunk,
	type DiffLine,
	type WorkspaceChange,
	type WorkspaceDiffData,
	type WorkspaceEntry,
	type WorkspaceFileData,
};

export interface WorkspacePaneControl {
	path: string;
	size?: number;
	imgDims: { w: number; h: number } | null;
	editing: boolean;
	editDirty: boolean;
	editSaving: boolean;
	canEdit: boolean;
	canCopy: boolean;
	copied: boolean;
	saving: boolean;
	fileCommentOpen: boolean;
	modeOptions: { id: string; label: string }[];
	activeModeId: string;
	showChangeNav: boolean;
	changeCount: number;
	activeChangeIdx: number;
	onModeChange: (id: string) => void;
	onStartEdit: () => void;
	onCommitEdit: () => void;
	onCancelEdit: () => void;
	onToggleFileComment: (e: MouseEvent) => void;
	onCopy: () => void;
	onDownload: () => void;
	onJumpChange: (idx: number) => void;
}

const RECENT_HIGHLIGHT_MS = 10_000;
const FALLBACK_MAX_BYTES = 256 * 1024;

/**
 * Reactive store for the read-only workspace file viewer & live agent modification tracker.
 * Tracks only recent / in-flight edits from the active session's latest editing turn (not unrelated dirty git files).
 */
import { forgetServerWorkspaceTabs, MAX_STORED_WORKSPACE_DIRS, readStoredWorkspaceTabs, writeStoredWorkspaceTabs } from "./workspace-tabs";

export class WorkspaceViewerStore {
	supported = $state(true);
	entryActions = $state(false);
	folderCopy = $state(false);
	/** A missing cursor on a truncated listing means the server predates paging. */
	readonly pages = new SvelteMap<string, { offset?: number; loading?: boolean }>();
	editingPath = $state<string | null>(null);
	// In memory only: a tab switch or unmount must not discard unsaved text.
	readonly drafts = new Map<string, { base: string; text: string }>();
	get draftKey() {
		const path = this.activeFile ?? this.selectedPath;
		return path && this.api && this.workDir ? `${this.dirKey(this.api, this.workDir)}\0${path}` : "";
	}
	sessionId = $state<string | null>(null);
	workDir = $state<string>("");
	isRepo = $state(false);
	branch = $state<string | null>(null);
	head = $state<string | null>(null);
	metaLoaded = $state(false);

	filter = $state<"all" | "changed">("all");
	viewMode = $state<"file" | "diff">("file");
	search = $state("");

	rootEntries = $state<WorkspaceEntry[]>([]);
	dirEntries = $state<Record<string, WorkspaceEntry[]>>({});
	expandedDirs = $state<Record<string, boolean>>({});
	searchEntries = $state<WorkspaceEntry[]>([]);
	/** The server stopped looking before it had listed every match. */
	searchTruncated = $state(false);
	changes = $state<WorkspaceChange[]>([]);

	/** Recently touched paths (path -> expiry timestamp) for subtle live highlight when the agent edits files. */
	recentTouched = $state<Record<string, number>>({});

	/** Open read-only file tabs belonging to the current `workDir`, shown inline in the TabBar. */
	openFiles = $state<string[]>([]);
	/** Currently focused file tab in the main stage (`null` = showing the active chat/terminal pane). */
	activeFile = $state<string | null>(null);
	/** A docked viewer uses selectedPath but leaves the conversation tab and shortcuts active. */
	splitEdge = $state<Zone | null>(null);
	/** Live header metadata & action callbacks registered by the mounted `WorkspaceFilePane` so `Header.svelte` renders them natively. */
	paneControl = $state<WorkspacePaneControl | null>(null);
	/** The mounted tree owns scrolling, selection and expansion, independently of the open file tab. */
	revealEntry?: (path: string, folder: boolean) => void;

	selectedPath = $state<string | null>(null);
	fileData = $state<WorkspaceFileData | null>(null);
	/** Incremented when workspace files may have changed on disk so open media previews revalidate via ETag. */
	mediaRefreshTick = $state(0);
	diffData = $state<WorkspaceDiffData | null>(null);
	diffScope = $state<"unstaged" | "staged" | undefined>(undefined);

	treeLoading = $state(false);
	treeError = $state<string | null>(null);
	fileLoading = $state(false);
	fileError = $state<string | null>(null);

	private api: Api | null = null;
	private treeVisible = false;
	private dirLoads = new Map<string, symbol>();
	private refreshRepo?: (path: string) => void;
	private searchRequest?: AbortController;
	private getChat: ((id: string) => ChatState | null | undefined) | null = null;
	private getSessionDir: ((id: string) => string | null) | null = null;
	private onMeta: ((meta: { workDir: string; isRepo: boolean; branch: string | null }) => void) | null = null;
	private recentDiffs = new Map<string, WorkspaceDiffData>();
	private serverDiff: WorkspaceDiffData | null = null;
	private liveTurnPaths = new Set<string>();
	private latestTurnKey: string | null = null;
	private dismissedTurnKey: string | null = null;
	private dirStates = new Map<string, { openFiles: string[]; expandedDirs: Record<string, boolean> }>();
	private syncTimer: ReturnType<typeof setTimeout> | null = null;
	private refreshTimer: ReturnType<typeof setTimeout> | null = null;
	private clearRecentTimer: ReturnType<typeof setTimeout> | null = null;
	private seq = { tree: 0, search: 0, file: 0, diff: 0 };

	/** O(1) lookup indexes rebuilt automatically from `changes` so tree rendering stays O(N) even with 500+ changed files. */
	private changeIndex = $derived.by(() => {
		const byPath = new Map<string, WorkspaceChange>();
		const dirtyDirs = new Set<string>();
		for (const c of this.changes) {
			byPath.set(c.path, c);
			let slash = c.path.lastIndexOf("/");
			while (slash > 0) {
				dirtyDirs.add(c.path.slice(0, slash));
				slash = c.path.lastIndexOf("/", slash - 1);
			}
		}
		return { byPath, dirtyDirs };
	});

	private dirKey(api: Api | null, dir: string): string {
		if (!dir) return "";
		return `${api?.baseUrl ?? ""}\0${dir}`;
	}

	private readStoredTabs(key: string): string[] {
		return readStoredWorkspaceTabs(key);
	}

	private persistCurrentDirState() {
		const key = this.dirKey(this.api, this.workDir);
		if (!key) return;
		this.dirStates.delete(key);
		this.dirStates.set(key, {
			openFiles: [...this.openFiles],
			expandedDirs: { ...this.expandedDirs },
		});
		while (this.dirStates.size > MAX_STORED_WORKSPACE_DIRS) {
			const oldest = this.dirStates.keys().next().value;
			if (oldest === undefined) break;
			this.dirStates.delete(oldest);
		}
		writeStoredWorkspaceTabs(key, this.openFiles);
	}

	/** Drop in-memory and stored workspace tab state for a removed server so a subsequent `bind()` cannot write it back. */
	forgetServer(baseUrl: string) {
		if (!baseUrl) return;
		const prefix = `${baseUrl}\0`;
		for (const key of this.drafts.keys()) if (key.startsWith(prefix)) this.drafts.delete(key);
		for (const key of this.dirStates.keys()) {
			if (key.startsWith(prefix)) this.dirStates.delete(key);
		}
		if (this.api?.baseUrl === baseUrl) {
			if (this.refreshTimer) {
				clearTimeout(this.refreshTimer);
				this.refreshTimer = null;
			}
			this.entryActions = false;
			this.folderCopy = false;
			this.pages.clear();
			this.searchRequest?.abort();
			this.api = null;
			this.sessionId = null;
			this.workDir = "";
			this.openFiles = [];
			this.deactivateFile();
			this.selectedPath = null;
			this.expandedDirs = {};
		}
		forgetServerWorkspaceTabs(baseUrl);
	}

	bind(
		api: Api | null,
		sessionId: string | null,
		workDir: string,
		getChat?: (id: string) => ChatState | null | undefined,
		opts?: {
			initialRepo?: { branch: string | null } | null;
			refreshRepo?: (path: string) => void;
			getSessionDir?: (id: string) => string | null;
			onMeta?: (meta: { workDir: string; isRepo: boolean; branch: string | null }) => void;
		},
	) {
		const serverChanged = this.api !== api;
		const dirChanged = this.workDir !== workDir;
		const sessionChanged = this.sessionId !== sessionId;
		if ((serverChanged || dirChanged) && this.workDir) {
			this.persistCurrentDirState();
		}
		if (sessionChanged || dirChanged || serverChanged) {
			this.entryActions = false;
			this.folderCopy = false;
			this.pages.clear();
			this.searchRequest?.abort();
			this.dirLoads.clear();
			this.seq.search++;
			this.seq.tree++;
			this.treeLoading = false;
		}
		this.api = api;
		this.refreshRepo = opts?.refreshRepo;
		this.getChat = getChat ?? this.getChat;
		if (opts?.getSessionDir !== undefined) this.getSessionDir = opts.getSessionDir;
		if (opts?.onMeta !== undefined) this.onMeta = opts.onMeta;
		if (serverChanged) this.supported = true;
		if (serverChanged || dirChanged) {
			if (this.refreshTimer) {
				clearTimeout(this.refreshTimer);
				this.refreshTimer = null;
			}
			this.sessionId = sessionId;
			this.workDir = workDir;
			const nextKey = this.dirKey(api, workDir);
			const saved = nextKey ? this.dirStates.get(nextKey) : undefined;
			const restoredFiles = saved ? [...saved.openFiles] : this.readStoredTabs(nextKey);
			const hint = opts?.initialRepo;
			this.isRepo = Boolean(hint);
			this.branch = hint?.branch ?? null;
			this.head = null;
			this.metaLoaded = false;
			this.rootEntries = [];
			this.dirEntries = {};
			this.expandedDirs = saved ? { ...saved.expandedDirs } : {};
			this.search = "";
			this.searchEntries = [];
			this.searchTruncated = false;
			this.changes = [];
			this.recentTouched = {};
			this.openFiles = restoredFiles;
			this.deactivateFile();
			this.selectedPath = null;
			this.fileData = null;
			this.diffData = null;
			this.serverDiff = null;
			this.treeError = null;
			this.fileError = null;
			this.recentDiffs.clear();
			this.liveTurnPaths.clear();
			this.latestTurnKey = null;
			this.dismissedTurnKey = null;
			this.seq.file++;
			this.seq.diff++;
		} else if (sessionChanged) {
			// Same workDir, different session: keep open file tabs & expanded folders intact, re-sync that session's recent edits.
			this.sessionId = sessionId;
			this.liveTurnPaths.clear();
			this.dismissedTurnKey = null;
		}
		this.syncRecentChanges();
	}

	/** Recompute recent/pending changes from the active session's latest editing turn + live workspace events. */
	syncRecentChanges() {
		const sid = this.sessionId;
		const chat = sid ? this.getChat?.(sid) : null;
		const contentFor = (p: string) => (this.fileData?.path === p && !this.fileData.binary ? this.fileData.content : undefined);
		const derived = deriveLatestTurnEdits(chat, this.workDir, contentFor);
		this.latestTurnKey = derived.turnKey;

		if (derived.turnKey && derived.turnKey === this.dismissedTurnKey && this.liveTurnPaths.size === 0) {
			this.changes = [];
			this.recentDiffs.clear();
			return;
		}

		const nextChanges = [...derived.changes];
		const seen = new Set(nextChanges.map((c) => c.path));
		for (const livePath of this.liveTurnPaths) {
			if (!seen.has(livePath)) {
				seen.add(livePath);
				nextChanges.push({ path: livePath, status: "M", additions: 0, deletions: 0 });
			}
		}

		this.changes = nextChanges;
		this.recentDiffs = derived.diffs;

		// If the user is currently looking at the diff of a recently edited file, keep it freshly anchored
		// unless a live server Git diff is already active for this path (never overwrite Git hunk actions).
		const cur = this.selectedPath;
		const hasServerGitDiff =
			this.serverDiff !== null &&
			this.serverDiff.path === cur &&
			this.serverDiff.isRepo;
		if (cur && !hasServerGitDiff && this.recentDiffs.has(cur)) {
			this.diffData = this.recentDiffs.get(cur) ?? null;
		}
	}

	/** Acknowledge/clear the current list of recent changes until a newer edit arrives. */
	clearChanges() {
		this.dismissedTurnKey = this.latestTurnKey;
		this.liveTurnPaths.clear();
		this.changes = [];
		this.recentDiffs.clear();
	}

	/** Open a file in the TabBar for the current workDir and focus it. */
	async openFile(path: string, preferredMode?: "file" | "diff", edge: Zone | null = null) {
		const clean = normalizeRelPath(path, this.workDir);
		if (!clean) return;
		if (!this.openFiles.includes(clean)) {
			this.openFiles = [...this.openFiles, clean];
			this.persistCurrentDirState();
		}
		this.splitEdge = edge;
		this.activeFile = edge ? null : clean;
		await this.selectFile(clean, preferredMode);
	}

	/** Switch focus to an already-open file tab. */
	async activateFile(path: string) {
		const clean = normalizeRelPath(path, this.workDir);
		if (!this.openFiles.includes(clean)) return;
		this.splitEdge = null;
		this.activeFile = clean;
		if (this.selectedPath !== clean || !this.fileData) {
			await this.selectFile(clean);
		}
	}

	/** Return focus from any file tab back to the active chat/terminal pane. */
	deactivateFile() {
		this.splitEdge = null;
		this.activeFile = null;
	}

	/** Whether `path`, or a file under it, has unsaved text. */
	hasDraft(path: string): boolean {
		const key = `${this.dirKey(this.api, this.workDir)}\0${path}`;
		return [...this.drafts.keys()].some((k) => k === key || k.startsWith(`${key}/`));
	}

	/** Keep the tab position and focus when a tree rename succeeds. */
	renameTab(path: string, next: string) {
		const remap = (p: string) => p === path || p.startsWith(`${path}/`) ? next + p.slice(path.length) : p;
		// Unsaved text moves along with its file.
		const root = `${this.dirKey(this.api, this.workDir)}\0`;
		for (const [key, draft] of [...this.drafts]) {
			if (!key.startsWith(root)) continue;
			const moved = root + remap(key.slice(root.length));
			if (moved === key) continue;
			this.drafts.delete(key);
			this.drafts.set(moved, draft);
		}
		this.openFiles = [...new Set(this.openFiles.map(remap))];
		this.expandedDirs = Object.fromEntries(Object.entries(this.expandedDirs).map(([p, expanded]) => [remap(p), expanded]));
		this.forgetListing(path);
		this.persistCurrentDirState();
		if (this.activeFile && remap(this.activeFile) !== this.activeFile) {
			this.activeFile = remap(this.activeFile);
			void this.selectFile(this.activeFile, "file");
		} else if (this.selectedPath && remap(this.selectedPath) !== this.selectedPath) {
			if (this.splitEdge) void this.selectFile(remap(this.selectedPath), "file");
			else this.selectedPath = null;
		}
	}

	closeFile(path: string) {
		if (this.openFiles.includes(path)) this.closeTabs((p) => p === path);
	}

	private forgetListing(path: string) {
		for (const p of this.dirLoads.keys()) if (under(p, path)) this.dirLoads.delete(p);
		for (const p of this.pages.keys()) if (under(p, path)) this.pages.delete(p);
		for (const p of Object.keys(this.dirEntries)) if (under(p, path)) delete this.dirEntries[p];
	}

	/** Forget the whole subtree before refreshing, including any late expansion replies. */
	closeFolder(path: string) {
		this.forgetListing(path);
		for (const p of Object.keys(this.expandedDirs)) if (under(p, path)) delete this.expandedDirs[p];
		this.closeTabs((p) => under(p, path));
	}

	/** Pick an adjacent surviving tab once, without loading any other file being closed. */
	private closeTabs(closing: (path: string) => boolean) {
		const active = this.activeFile;
		const files = this.openFiles;
		this.openFiles = files.filter((p) => !closing(p));
		this.persistCurrentDirState();
		if (active && closing(active)) {
			const idx = files.slice(0, files.indexOf(active)).filter((p) => !closing(p)).length;
			this.activeFile = this.openFiles[idx] ?? this.openFiles.at(-1) ?? null;
			if (this.activeFile) void this.selectFile(this.activeFile);
		}
		if (this.selectedPath && closing(this.selectedPath)) {
			this.seq.file++;
			this.seq.diff++;
			this.fileLoading = false;
			this.fileError = null;
			this.splitEdge = null;
			this.selectedPath = null;
			this.fileData = null;
			this.diffData = null;
			this.serverDiff = null;
		}
	}

	changeFor(path: string): WorkspaceChange | undefined {
		return this.changeIndex.byPath.get(path);
	}

	/** True when any recently changed file lives under directory `dirPath`. */
	dirHasChanges(dirPath: string): boolean {
		return this.changeIndex.dirtyDirs.has(dirPath);
	}

	isRecent(path: string): boolean {
		return (this.recentTouched[path] ?? 0) > Date.now();
	}

	markTouched(path: string) {
		const clean = normalizeRelPath(path, this.workDir);
		if (!clean) return;
		this.recentTouched = { ...this.recentTouched, [clean]: Date.now() + RECENT_HIGHLIGHT_MS };
		if (this.clearRecentTimer) clearTimeout(this.clearRecentTimer);
		this.clearRecentTimer = setTimeout(() => {
			const now = Date.now();
			const next: Record<string, number> = {};
			for (const [k, exp] of Object.entries(this.recentTouched)) {
				if (exp > now) next[k] = exp;
			}
			this.recentTouched = next;
		}, RECENT_HIGHLIGHT_MS + 100);
	}

	private applyTreeMeta(
		res: { workDir?: string; isRepo: boolean; branch: string | null; head?: string | null },
		notify = false,
	): boolean {
		// Never mutate `this.workDir` here (it is owned by `bind()`): a mismatch means the session moved folders mid-flight.
		if (res.workDir && this.workDir && res.workDir !== this.workDir) return false;
		this.isRepo = res.isRepo;
		this.branch = res.branch;
		this.head = res.head ?? null;
		this.metaLoaded = true;
		if (notify) this.onMeta?.({ workDir: this.workDir, isRepo: res.isRepo, branch: res.branch });
		return true;
	}

	private get hasFileView() {
		return !!(this.openFiles.length || this.activeFile || this.selectedPath);
	}

	/** One owner for initial load, drawer opens and reconnects. A collapsed rail only needs
	 * transcript changes and saved tabs. With tabs, still probe viewer support and Git state. */
	async followTree(visible: boolean, online: boolean) {
		const closed = this.treeVisible && !visible;
		this.treeVisible = visible;
		if (!visible) this.searchRequest?.abort();
		if (!online || (!visible && !this.hasFileView)) return;
		if (closed && (this.metaLoaded || this.treeLoading)) return;
		await this.refreshTree({ preserveOpenDirs: true });
	}

	private setPage(dir: string, res: { truncated: boolean; nextOffset?: number }) {
		if (res.truncated) this.pages.set(dir, { offset: res.nextOffset });
		else this.pages.delete(dir);
	}

	/** Rebuild the visible prefix off-screen: a refresh must not collapse later pages. */
	private async readListing(api: Api, sid: string, dir: string, current: () => boolean) {
		let res = await api.workspaceTree(sid, dir ? { dir } : { includeChanges: false });
		let offset = 0;
		while (current() && res.nextOffset && res.nextOffset > offset && res.nextOffset < (dir ? this.dirEntries[dir]?.length ?? 0 : this.rootEntries.length)) {
			if (res.workDir !== this.workDir || res.dir !== dir) return;
			offset = res.nextOffset;
			const next = await api.workspaceTree(sid, { dir, offset, includeChanges: false });
			if (next.workDir !== res.workDir || next.dir !== dir) return;
			res = { ...next, entries: mergeEntries(res.entries, next.entries) };
		}
		return current() ? res : undefined;
	}

	async loadMore(dir: string) {
		const api = this.api, sid = this.sessionId, page = this.pages.get(dir);
		if (!api || !sid || !page?.offset || page.loading) return;
		const ticket = { ...page, loading: true };
		this.pages.set(dir, ticket);
		try {
			const res = await api.workspaceTree(sid, { dir, offset: page.offset, includeChanges: false });
			// Refresh, rebind and folder removal all replace the page object.
			if (this.pages.get(dir) !== ticket || res.workDir !== this.workDir || res.dir !== dir) return;
			const entries = dir ? this.dirEntries[dir] ?? [] : this.rootEntries;
			const merged = mergeEntries(entries, res.entries);
			if (dir) this.dirEntries[dir] = merged;
			else this.rootEntries = merged;
			this.setPage(dir, res);
		} catch (e) {
			if (this.pages.get(dir) === ticket) throw e;
		} finally {
			if (this.pages.get(dir) === ticket) this.pages.set(dir, page);
		}
	}

	async refreshTree(opts: { preserveOpenDirs?: boolean } = {}) {
		const api = this.api;
		const sid = this.sessionId;
		const dir = this.workDir;
		if (!api || !sid || !dir) return;
		const ticket = ++this.seq.tree;
		this.treeLoading = true;
		this.treeError = null;

		try {
			if (this.supported) {
				const res = await this.readListing(api, sid, "", () => this.seq.tree === ticket && this.api === api && this.sessionId === sid && this.workDir === dir);
				if (!res || this.seq.tree !== ticket || this.api !== api) return;
				if (!this.applyTreeMeta(res, true)) return;
				this.entryActions = !!res.entryActions;
				this.folderCopy = !!res.folderCopy;
				this.setPage("", res);
				this.rootEntries = res.entries;
				this.syncRecentChanges();
				if (opts.preserveOpenDirs) {
					if (this.treeVisible) {
						const openDirs = Object.keys(this.expandedDirs).filter((k) => this.expandedDirs[k]);
						await Promise.all(openDirs.map((d) => this.loadDir(d)));
						if (this.seq.tree !== ticket) return;
					}
					if (this.selectedPath || this.activeFile) this.bumpMediaRefresh();
				}
				return;
			}
		} catch (e) {
			if (this.seq.tree !== ticket) return;
			if (isUnsupportedRoute(e)) {
				this.supported = false;
				this.pages.clear();
				this.folderCopy = false;
			} else {
				this.treeError = errorText(e);
				if (this.rootEntries.length === 0) {
					this.isRepo = false;
					this.branch = null;
					this.head = null;
				}
				return;
			}
		} finally {
			if (this.seq.tree === ticket && this.supported) this.treeLoading = false;
		}

		// Graceful fallback for older servers without `/sessions/:id/workspace/tree`: keep any `initialRepo` hint from `link.repos`.
		try {
			const [filesRes, dirsRes] = await Promise.all([
				api.listFiles(dir, "").catch(() => ({ entries: [] })),
				api.listDirs(dir, false).catch(() => ({ entries: [] })),
			]);
			if (this.api !== api || this.sessionId !== sid || this.workDir !== dir || this.seq.tree !== ticket) return;
			this.head = null;
			this.metaLoaded = true;
			const topMap = new Map<string, WorkspaceEntry>();
			for (const d of dirsRes.entries) {
				if (d.name === ".git") continue;
				topMap.set(d.name, { name: d.name, path: d.name, dir: true });
			}
			for (const f of filesRes.entries) {
				const clean = f.path.replace(/\/$/, "");
				const first = clean.split("/")[0];
				if (!first || first === ".git") continue;
				const isDir = f.dir || clean.includes("/");
				if (!topMap.has(first)) topMap.set(first, { name: first, path: first, dir: isDir });
			}
			const cmp = new Intl.Collator(localeTag()).compare;
			const list = [...topMap.values()].sort((a, b) => Number(b.dir) - Number(a.dir) || cmp(a.name, b.name));
			this.rootEntries = list;
			this.syncRecentChanges();
			if (opts.preserveOpenDirs && (this.selectedPath || this.activeFile)) this.bumpMediaRefresh();
		} catch (e) {
			if (this.seq.tree === ticket) this.treeError = errorText(e);
		} finally {
			if (this.seq.tree === ticket) this.treeLoading = false;
		}
	}

	async loadDir(relDir: string) {
		const api = this.api;
		const sid = this.sessionId;
		const root = this.workDir;
		if (!api || !sid || !root) return;
		// Another root refresh may fail or use a legacy fallback. Only a newer request for
		// *this folder* or a rebind supersedes an outstanding expansion.
		const ticket = Symbol();
		this.dirLoads.set(relDir, ticket);
		try {
			if (this.supported) {
				const res = await this.readListing(api, sid, relDir, () => this.dirLoads.get(relDir) === ticket && this.api === api && this.sessionId === sid && this.workDir === root);
				if (!res || this.dirLoads.get(relDir) !== ticket || this.api !== api) return;
				if (!this.applyTreeMeta(res)) return;
				this.setPage(relDir, res);
				this.dirEntries = { ...this.dirEntries, [relDir]: res.entries };
			} else {
				const res = await api.listFiles(root, `${relDir}/`);
				if (this.dirLoads.get(relDir) !== ticket || this.api !== api || this.sessionId !== sid || this.workDir !== root) return;
				const prefix = `${relDir}/`;
				const childMap = new Map<string, WorkspaceEntry>();
				for (const e of res.entries) {
					const clean = e.path.replace(/\/$/, "");
					if (!clean.startsWith(prefix)) continue;
					const rest = clean.slice(prefix.length);
					const seg = rest.split("/")[0];
					if (!seg) continue;
					const childPath = `${relDir}/${seg}`;
					const isDir = e.dir || rest.includes("/");
					if (!childMap.has(childPath)) childMap.set(childPath, { name: seg, path: childPath, dir: isDir });
				}
				const cmp = new Intl.Collator(localeTag()).compare;
				const list = [...childMap.values()].sort((a, b) => Number(b.dir) - Number(a.dir) || cmp(a.name, b.name));
				this.dirEntries = { ...this.dirEntries, [relDir]: list };
			}
		} catch { /* ignore unreadable subdirs */ }
		finally { if (this.dirLoads.get(relDir) === ticket) this.dirLoads.delete(relDir); }
	}

	async toggleDir(relDir: string) {
		const nextOpen = !this.expandedDirs[relDir];
		this.expandedDirs = { ...this.expandedDirs, [relDir]: nextOpen };
		this.persistCurrentDirState();
		// Entries kept from before it was folded show at once; they may be out of date.
		if (nextOpen) {
			await this.loadDir(relDir);
		}
	}

	setSearch(query: string) {
		this.searchRequest?.abort();
		this.seq.search++;
		this.search = query;
		if (query.trim()) return;
		this.searchEntries = [];
		this.searchTruncated = false;
	}

	async runSearch(query: string) {
		this.setSearch(query);
		const q = query.trim();
		if (!q) return;
		const api = this.api;
		const sid = this.sessionId;
		const root = this.workDir;
		if (!api || !sid || !root) return;
		const ticket = this.seq.search;
		const ctl = (this.searchRequest = new AbortController());
		const scoped = api.scoped(ctl.signal); // keep the request's normal timeout too
		try {
			if (this.supported) {
				const res = await scoped.workspaceTree(sid, { q });
				if (ctl.signal.aborted || this.seq.search !== ticket || this.sessionId !== sid || this.workDir !== root) return;
				if (!this.applyTreeMeta(res)) return;
				this.searchEntries = res.entries;
				this.searchTruncated = res.truncated === true;
			} else {
				const res = await scoped.listFiles(root, q);
				if (ctl.signal.aborted || this.seq.search !== ticket || this.sessionId !== sid || this.workDir !== root) return;
				this.searchTruncated = false;
				this.searchEntries = res.entries.map((e) => {
					const clean = e.path.replace(/\/$/, "");
					return { name: clean.split("/").pop() ?? clean, path: clean, dir: e.dir };
				});
			}
		} catch { /* ignore */ }
		finally { if (this.searchRequest === ctl) this.searchRequest = undefined; }
	}

	async selectFile(path: string, preferredMode?: "file" | "diff") {
		const clean = normalizeRelPath(path, this.workDir);
		const api = this.api, dir = this.workDir;
		const changedPath = this.selectedPath !== clean;
		this.selectedPath = clean;
		if (changedPath) {
			this.fileData = null;
			this.diffData = null;
			this.serverDiff = null;
			this.diffScope = undefined;
			this.fileError = null;
		}
		this.syncRecentChanges();
		const hasChange = !!this.changeFor(clean);
		this.viewMode = preferredMode ?? (hasChange ? "diff" : "file");
		await this.loadFile(clean);
		if (this.selectedPath !== clean || this.api !== api || this.workDir !== dir) return; // another file was picked meanwhile
		if (hasChange || this.viewMode === "diff") {
			await this.loadDiff(clean);
		} else {
			this.diffData = null;
			this.serverDiff = null;
		}
	}

	async saveFile(path: string, content: string): Promise<{ ok: true } | { ok: false; error: string }> {
		const api = this.api;
		const sid = this.sessionId;
		if (!api || !sid) return { ok: false, error: "no active session" };
		const clean = normalizeRelPath(path, this.workDir);
		try {
			const dir = this.workDir;
			const version = this.selectedPath === clean ? this.fileData?.version : undefined;
			const res = await api.workspaceSaveFile(sid, clean, content, version);
			if (this.api === api && this.workDir === dir && this.selectedPath === clean) {
				this.fileData = {
					path: clean,
					content,
					binary: false,
					truncated: false,
					size: res.size,
					lineCount: res.lineCount,
					version: res.version,
				};
				this.syncRecentChanges();
			}
			return { ok: true };
		} catch (e) {
			if (e instanceof ApiError && e.data?.reason === "file_changed") return { ok: false, error: t("파일이 변경되었습니다. 새로고침 후 다시 시도하세요.") };
			return { ok: false, error: errorText(e) };
		}
	}

	async loadFile(path: string) {
		const api = this.api;
		const sid = this.sessionId;
		if (!api || !sid) return;
		const ticket = ++this.seq.file;
		this.fileLoading = true;
		this.fileError = null;
		try {
			if (this.supported) {
				const data = await api.workspaceFile(sid, path);
				if (this.seq.file !== ticket || this.selectedPath !== path) return;
				this.fileData = data;
			} else {
				const blob = await api.fetchFile(sid, path);
				if (this.seq.file !== ticket || this.selectedPath !== path) return;
				const truncated = blob.size > FALLBACK_MAX_BYTES;
				const slice = blob.slice(0, FALLBACK_MAX_BYTES);
				const buf = new Uint8Array(await slice.arrayBuffer());
				const binary = buf.includes(0);
				const content = binary ? "" : new TextDecoder().decode(buf);
				const lineCount = content ? content.split(/\r?\n/).length : 0;
				this.fileData = { path, content, binary, truncated, size: blob.size, lineCount };
			}
			// Re-anchor recent diff hunks using actual file content so diff line numbers match the file.
			this.syncRecentChanges();
		} catch (e) {
			if (this.seq.file === ticket) {
				this.fileData = null;
				this.fileError = errorText(e);
			}
		} finally {
			if (this.seq.file === ticket) this.fileLoading = false;
		}
	}

	async setDiffScope(scope: "unstaged" | "staged") {
		this.diffScope = scope;
		if (this.selectedPath) {
			await this.loadDiff(this.selectedPath, scope);
		}
	}

	async applyHunk(
		action: "stage" | "unstage" | "revert",
		patch: string,
	): Promise<{ ok: true } | { ok: false; error: string }> {
		const api = this.api;
		const sid = this.sessionId;
		const path = this.selectedPath;
		const scope = this.diffData?.scope ?? this.diffScope;
		if (!api || !sid || !path) return { ok: false, error: t("활성 파일이 없습니다") };
		try {
			await api.workspaceDiffHunk(sid, path, action, patch, scope);
			if (this.selectedPath !== path) {
				void this.refreshTree({ preserveOpenDirs: true });
				return { ok: true };
			}
			if (action === "revert") {
				await this.loadFile(path);
			}
			await this.loadDiff(path, this.diffScope, { preferServer: true });
			if (
				this.selectedPath === path &&
				this.diffData &&
				this.diffData.hunks.length === 0 &&
				(this.diffData.hasStaged || this.diffData.hasUnstaged)
			) {
				this.diffScope = undefined;
				await this.loadDiff(path, undefined, { preferServer: true });
			}
			void this.refreshTree({ preserveOpenDirs: true });
			return { ok: true };
		} catch (e) {
			if (this.selectedPath === path) {
				void this.loadDiff(path, this.diffScope, { preferServer: true });
			}
			return { ok: false, error: errorText(e) };
		}
	}

	async loadDiff(
		path: string,
		scope: "unstaged" | "staged" | undefined = this.diffScope,
		opts: { preferServer?: boolean } = {},
	) {
		const api = this.api;
		const sid = this.sessionId;
		if (!api || !sid) return;
		const ticket = ++this.seq.diff;
		this.syncRecentChanges();

		const recent = this.recentDiffs.get(path);

		// When in a git repo with server support, fetch real git diff so hunk patches & staged/unstaged state are live.
		if (this.supported && this.isRepo) {
			try {
				const data = await api.workspaceDiff(sid, path, scope);
				if (this.seq.diff !== ticket || this.selectedPath !== path) return;
				if (
					opts.preferServer ||
					data.hunks.length > 0 ||
					data.hasStaged ||
					data.hasUnstaged ||
					data.binary ||
					data.untracked
				) {
					this.serverDiff = data;
					this.diffData = data;
					return;
				}
				if (recent && recent.hunks.length > 0) {
					this.serverDiff = null;
					this.diffData = recent;
					return;
				}
				this.serverDiff = data;
				this.diffData = data;
				return;
			} catch {
				if (this.seq.diff !== ticket || this.selectedPath !== path) return;
				this.serverDiff = null;
				if (recent && recent.hunks.length > 0) {
					this.diffData = recent;
					return;
				}
				this.diffData = null;
				return;
			}
		}

		// Non-git repo or legacy server: prefer recent-turn edit hunks.
		if (recent && recent.hunks.length > 0) {
			this.serverDiff = null;
			this.diffData = recent;
			return;
		}

		try {
			if (this.supported) {
				const data = await api.workspaceDiff(sid, path, scope);
				if (this.seq.diff !== ticket || this.selectedPath !== path) return;
				this.serverDiff = data.isRepo ? data : null;
				this.diffData = data;
			} else {
				this.serverDiff = null;
				this.diffData = {
					path,
					isRepo: false,
					hunks: [],
					additions: 0,
					deletions: 0,
					binary: false,
					truncated: false,
				};
			}
		} catch {
			if (this.seq.diff === ticket) this.diffData = null;
		}
	}

	/** Live updates whenever the agent (or a sibling session in the same folder) edits files or switches branches. */
	onEvent(e: PipayaEvent) {
		const sid = e.sessionId;
		if (!sid) return;
		if (sid !== this.sessionId) {
			// Another session working in the exact same directory may run `git checkout` or edit files: refresh tree & branch only.
			if (
				(e.type === "workspace_changed" || e.type === "run_finished") &&
				this.workDir &&
				this.getSessionDir?.(sid) === this.workDir
			) {
				this.scheduleLiveRefresh();
			}
			return;
		}

		if (e.type === "run_started") {
			this.liveTurnPaths.clear();
		} else if (e.type === "workspace_changed") {
			const data = e.data as { path?: string | null; tool?: string } | null;
			if (data?.path) {
				const clean = normalizeRelPath(data.path, this.workDir);
				if (clean) {
					this.liveTurnPaths.add(clean);
					this.markTouched(clean);
				}
			}
			this.syncRecentChanges();
			this.scheduleLiveRefresh();
		} else if (e.type === "tool_execution_start") {
			// Immediately surface in-flight / pending edits in "변경됨" even before tool_result finishes.
			this.syncRecentChanges();
		} else if (e.type === "message_update") {
			// Text and thinking deltas only append prose. Tool block updates still need to
			// be reflected after the chat reducer has applied them.
			const kind = e.data?.event?.type;
			if (kind !== "text_delta" && kind !== "thinking_delta") this.scheduleSyncRecentChanges();
		} else if (e.type === "tool_execution_end") {
			const data = e.data as { toolName?: string } | null;
			this.syncRecentChanges();
			if (data?.toolName === "write" || data?.toolName === "edit" || data?.toolName === "bash") {
				this.scheduleLiveRefresh();
			}
		} else if (e.type === "message_end") {
			// A read-only turn can contain hundreds of messages. Preserve live edits for
			// CLI tools without workspace_changed, but don't poll Git on every message.
			this.scheduleSyncRecentChanges();
			const m = e.data?.message;
			if (m?.role === "toolResult" && (m.toolName === "write" || m.toolName === "edit" || m.toolName === "bash")) {
				this.scheduleLiveRefresh();
			}
		} else if (e.type === "run_finished") {
			this.syncRecentChanges();
			this.scheduleLiveRefresh();
		}
	}

	/** Coalesce frequent chat reactivity / streaming ticks into at most ~8 syncs/sec. */
	scheduleSyncRecentChanges() {
		if (this.syncTimer) return;
		this.syncTimer = setTimeout(() => {
			this.syncTimer = null;
			this.syncRecentChanges();
		}, 120);
	}

	/** Signal open binary/media previews in `WorkspaceFilePane` to revalidate against the server. */
	bumpMediaRefresh() {
		this.mediaRefreshTick += 1;
	}

	private scheduleLiveRefresh() {
		if (this.refreshTimer) clearTimeout(this.refreshTimer);
		this.refreshTimer = setTimeout(() => {
			this.refreshTimer = null;
			if (!this.treeVisible && !this.hasFileView && this.refreshRepo && this.workDir) {
				// /fs/repos reads branch metadata without spawning Git or listing hidden files.
				this.refreshRepo(this.workDir);
				return;
			}
			const api = this.api, sid = this.sessionId, dir = this.workDir;
			void this.refreshTree({ preserveOpenDirs: true }).then(() => {
				if (this.api !== api || this.sessionId !== sid || this.workDir !== dir) return;
				const cur = this.selectedPath;
				if (!cur) return;
				void this.loadFile(cur);
				if (this.changeFor(cur) || this.viewMode === "diff") void this.loadDiff(cur);
			});
		}, 250);
	}
}

export const workspaceViewer = new WorkspaceViewerStore();
