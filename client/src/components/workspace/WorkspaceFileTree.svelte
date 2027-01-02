<script lang="ts">
	import { errorText, type TrashEntry } from "../../lib/api";
	import { copyText } from "../../lib/clipboard";
	import { openContextMenu, type MenuItem } from "../../lib/context-menu";
	import { downloadSessionFile } from "../../lib/session-download.svelte";
	import { absolute, childOf, duplicateName, leafOf, parentOf, snapshot, treeError, under, uploadContent, type TreeScope, type TreeSource } from "../../lib/tree-actions";
	import { contextAt, pressMenu, recentTouch, type Point } from "../../lib/press-menu";
	import InlineRenameField from "../ui/InlineRenameField.svelte";
	import ConfirmDialog from "../ui/ConfirmDialog.svelte";
	import { tick, untrack } from "svelte";
	import { splitFilePath } from "../../lib/files";
	import { formatBytes, tilde } from "../../lib/format";
	import { localeTag, t, tc } from "../../lib/i18n";
	import { formatCombo, OVERLAY_SELECTOR, RENAME_KEY } from "../../lib/keys";
	import { workDir } from "../../lib/nav";
	import { leafName, parentPath } from "../../lib/sidebar-model";
	import { app } from "../../lib/store.svelte";
	import { EdgeResizeController, RAIL_W } from "../../lib/shell/sidebar-resize.svelte";
	import { viewport } from "../../lib/viewport.svelte";
	import { formatCompactCount, startWorkspaceDrag } from "../../lib/workspace-edits";
	import { workspaceViewer, type WorkspaceEntry } from "../../lib/workspace-viewer.svelte";
	import EmptyState from "../ui/EmptyState.svelte";
	import PinMark from "../ui/PinMark.svelte";
	import Icon from "../ui/Icon.svelte";
	import IconButton from "../ui/IconButton.svelte";
	import Notice from "../ui/Notice.svelte";
	import SearchField from "../ui/SearchField.svelte";
	import Segmented from "../ui/Segmented.svelte";
	import FileIcon from "./FileIcon.svelte";

	let {
		open = false,
		swipe = null,
		drawerWidth = 320,
		drawerEl = $bindable<HTMLElement | undefined>(),
	}: {
		open?: boolean;
		/** Visible drawer width in px while dragged by `DrawerSwipeController`, or null when idle. */
		swipe?: number | null;
		drawerWidth?: number;
		drawerEl?: HTMLElement | undefined;
	} = $props();

	const session = $derived(app.current);
	const sessionId = $derived(session?.id ?? workspaceViewer.sessionId);
	const activeWorkDir = $derived(workspaceViewer.workDir || (session ? workDir(session) : ""));
	const home = $derived(app.link?.workspace?.home);
	const folderLabel = $derived(
		activeWorkDir
			? (app.serverId ? app.sidebar.dirName(app.serverId, activeWorkDir) : null) ?? leafName(activeWorkDir, home)
			: "",
	);
	const parentLabel = $derived(activeWorkDir ? parentPath(activeWorkDir, home, folderLabel) : "");
	const branchLabelText = $derived.by(() => {
		if (!workspaceViewer.isRepo) return "";
		if (workspaceViewer.branch) return workspaceViewer.branch;
		if (workspaceViewer.head) return `HEAD · ${workspaceViewer.head}`;
		return "HEAD";
	});
	const metaText = $derived(workspaceViewer.isRepo ? branchLabelText : parentLabel);
	const metaIcon = $derived<"fork" | "folder">(workspaceViewer.isRepo ? "fork" : "folder");
	const headTooltip = $derived.by(() => {
		const prettyDir = activeWorkDir ? tilde(activeWorkDir, home) : "";
		if (workspaceViewer.isRepo && branchLabelText) {
			return prettyDir ? `${prettyDir} · ${branchLabelText}` : branchLabelText;
		}
		return prettyDir;
	});
	const shortcutHint = $derived(app.prefs.bindings.toggleFiles ? ` (${formatCombo(app.prefs.bindings.toggleFiles)})` : "");
	const totalAdd = $derived(workspaceViewer.changes.reduce((n, c) => n + c.additions, 0));
	const totalDel = $derived(workspaceViewer.changes.reduce((n, c) => n + c.deletions, 0));
	const anyPending = $derived(workspaceViewer.changes.some((c) => c.pending));
	/** Only files the user deliberately opened as tabs appear below the summary tile in the collapsed 56px rail, keeping huge 100+ file turns calm and readable. */
	const railOpenFiles = $derived(
		workspaceViewer.openFiles.map((path) => ({
			path,
			name: path.split("/").pop() ?? path,
			change: workspaceViewer.changeFor(path),
		})),
	);

	function expandToChanges(e: MouseEvent) {
		workspaceViewer.setSearch("");
		workspaceViewer.filter = "changed";
		setFilesOpen(true, e);
	}

	/** Desktop toggle buttons: hand keyboard focus to the counterpart rail/header toggle so it doesn't fall to body. */
	function setFilesOpen(next: boolean, e: MouseEvent) {
		app.filesOpen = next;
		if (e.detail === 0) {
			void tick().then(() => {
				if (open !== next) return;
				drawerEl?.querySelector<HTMLElement>(next ? ".head .foldbtn" : ".rtop .iconbtn")?.focus({ preventScroll: true });
			});
		}
	}

	// Resizable desktop sidebar width (200..420px).
	let panelWidth = $state(260);
	const fileResize = new EdgeResizeController(
		{
			isCollapsed: () => !open,
			setCollapsed: (v) => {
				app.filesOpen = !v;
			},
			shownWidth: () => panelWidth,
			setWidth: (w) => {
				panelWidth = Math.max(200, Math.min(420, Math.round(w)));
			},
		},
		{ side: "right", collapsedWidth: RAIL_W, minWidth: 200, maxWidth: 420 },
	);
	$effect(() => () => fileResize.cancel());
	let frozenPanelW = untrack(() => panelWidth);
	const cssPanelW = $derived.by(() => {
		if (!fileResize.resizing) {
			frozenPanelW = panelWidth;
			return panelWidth;
		}
		return frozenPanelW;
	});
	// Changes include pending and deleted files, so filter that list locally, never the on-disk search results.
	const changed = $derived.by(() => {
		const q = workspaceViewer.search.trim().toLowerCase();
		return q ? workspaceViewer.changes.filter((ch) => ch.path.toLowerCase().includes(q)) : workspaceViewer.changes;
	});
	let searching = $state(false);
	$effect(() => {
		const query = workspaceViewer.search;
		if (!open || !sessionId || !query.trim() || workspaceViewer.filter !== "all") return;
		searching = true;
		let current = true;
		const timer = setTimeout(async () => {
			await workspaceViewer.runSearch(query);
			if (current) searching = false;
		}, 160);
		return () => {
			current = false;
			clearTimeout(timer);
			searching = false;
		};
	});

	const filterOptions = $derived([
		{ id: "all", label: t("전체") },
		{
			id: "changed",
			label:
				workspaceViewer.changes.length > 0
					? t("변경됨 ({n})", { n: formatCompactCount(workspaceViewer.changes.length) })
					: t("변경됨"),
		},
	]);

	function refreshNow() {
		if (activeWorkDir) app.link?.refreshRepos([activeWorkDir]);
		return workspaceViewer.refreshTree({ preserveOpenDirs: true });
	}

	// Refresh open drawer when the window/tab returns to the foreground (e.g. after switching branches in an external terminal).
	$effect(() => {
		if (!open || !sessionId) return;
		let lastAt = 0;
		const onResume = () => {
			if (document.hidden || app.net !== "online") return;
			const now = Date.now();
			if (now - lastAt < 2000) return;
			lastAt = now;
			void workspaceViewer.refreshTree({ preserveOpenDirs: true });
		};
		document.addEventListener("visibilitychange", onResume);
		window.addEventListener("focus", onResume);
		return () => {
			document.removeEventListener("visibilitychange", onResume);
			window.removeEventListener("focus", onResume);
		};
	});

	// On a narrow window, take keyboard focus into the opened drawer, not the chat behind it.
	$effect(() => {
		if (!viewport.narrow || !open || !drawerEl || matchMedia("(pointer: coarse)").matches) return;
		const frame = requestAnimationFrame(() => {
			if (!drawerEl?.contains(document.activeElement)) drawerEl?.querySelector<HTMLElement>(".hact .iconbtn:last-child")?.focus({ preventScroll: true });
		});
		return () => cancelAnimationFrame(frame);
	});

	// Close mobile drawer on Escape (matching the left sidebar's Escape guard so modals/IME keep Escape).
	$effect(() => {
		if (!viewport.narrow || !open) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || e.keyCode === 229 || document.querySelector(OVERLAY_SELECTOR)) return;
			e.preventDefault();
			const inside = drawerEl?.contains(document.activeElement);
			app.filesOpen = false;
			if (inside) document.querySelector<HTMLElement>("[data-part=header] .files-toggle")?.focus({ preventScroll: true });
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	});

	async function pickFile(path: string, mode?: "file" | "diff") {
		await workspaceViewer.openFile(path, mode);
		// On narrow screens, slide the drawer away right away so the opened file tab takes focus cleanly.
		if (typeof window !== "undefined" && window.innerWidth <= 860) {
			app.filesOpen = false;
		}
	}

	type Draft = TreeScope & { action: "create" | "mkdir" | "rename" | "delete" | "rmdir"; path: string; dir: boolean; version?: Promise<string | null>; targets?: TreeSource[] };
	type Transfer = TreeScope & { cut: boolean; sources: TreeSource[] };
	let pending = $state.raw<Draft | null>(null);
	let name = $state("");
	let busy = $state(false);
	let failure = $state("");
	let clipboard = $state.raw<Transfer | null>(null);
	let drag: (() => Promise<Transfer | null>) | null = null;
	let selected = $state<string[]>([]);
	let linkedFolder = $state("");
	$effect(() => { const active = workspaceViewer.activeFile; linkedFolder = ""; selected = active ? [active] : []; });
	let anchor = "";
	let hidden = $state(true);
	let pins = $state<string[]>([]);
	let dropPath = $state<string | null>(null);
	let uploadInput: HTMLInputElement;
	let uploadTarget: (TreeScope & { path: string }) | null = null;
	const pinKey = $derived(`pipaya.filePins:${app.serverId ?? app.api?.baseUrl}:${activeWorkDir}`);
	const deleting = $derived(pending?.action === "delete" || pending?.action === "rmdir");
	const creating = $derived(pending?.action === "create" || pending?.action === "mkdir");
	const inlinePath = $derived(pending && !deleting && !creating && open ? pending.path : null);
	const collecting = $derived(pending && creating ? pending.path : null);

	function scope(): TreeScope | null {
		return app.api && sessionId && activeWorkDir ? { api: app.api, sid: sessionId, root: activeWorkDir } : null;
	}
	function current(target: TreeScope) {
		return target.api === app.api && target.sid === sessionId && target.root === activeWorkDir;
	}
	function report(e: unknown) { app.toast(treeError(e), "error"); }
	function editing(path: string) {
		return !!workspaceViewer.editingPath && under(workspaceViewer.editingPath, path);
	}
	$effect(() => {
		const key = pinKey;
		try {
			const stored = JSON.parse(localStorage.getItem(key) ?? "[]");
			pins = Array.isArray(stored) ? stored.filter((v) => typeof v === "string") : [];
		} catch { pins = []; }
	});
	function savePins(paths: string[]) {
		pins = paths;
		try { localStorage.setItem(pinKey, JSON.stringify(paths)); } catch { /* memory only */ }
	}
	function visible(entries: WorkspaceEntry[]) {
		const rows = hidden ? entries : entries.filter((e) => !e.name.startsWith("."));
		return pins.length ? [...rows].sort((a, b) => Number(pins.includes(b.path)) - Number(pins.includes(a.path))) : rows;
	}
	$effect(() => {
		if (pending && (!current(pending) || (!open && !deleting))) pending = null;
		if (clipboard && !current(clipboard)) clipboard = null;
	});
	$effect(() => {
		void sessionId; void activeWorkDir; void workspaceViewer.filter; void workspaceViewer.search; void app.api;
		linkedFolder = ""; selected = []; anchor = ""; drag = null; dropPath = null;
	});
	function rows() { return Array.from(drawerEl?.querySelectorAll<HTMLButtonElement>("button[data-file]") ?? []); }
	function row(path: string) { return rows().find((b) => b.dataset.file === path); }
	function select(e: MouseEvent & { currentTarget: HTMLButtonElement }, path: string, dir = false, diff = false) {
		linkedFolder = "";
		e.currentTarget.focus({ preventScroll: true });
		if (!dir && !diff && (e.ctrlKey || e.metaKey || e.shiftKey)) {
			const files = rows().filter((b) => b.dataset.dir !== "true").map((b) => b.dataset.file!);
			if (e.shiftKey && files.includes(anchor)) {
				const a = files.indexOf(anchor), b = files.indexOf(path);
				selected = files.slice(Math.min(a, b), Math.max(a, b) + 1);
			} else {
				selected = selected.includes(path) ? selected.filter((p) => p !== path) : [...selected, path];
				anchor = path;
			}
			return;
		}
		anchor = path;
		selected = dir || diff ? [] : [path];
		if (dir && workspaceViewer.search.trim()) void reveal(path, true);
		else if (dir) void workspaceViewer.toggleDir(path);
		else void pickFile(path, diff ? "diff" : undefined);
	}
	function pathsFor(path: string) {
		return selected.includes(path) && selected.length > 1 ? selected.filter((p) => row(p)) : [path];
	}
	// Search, chat links and restore can point past the first page of any ancestor.
	async function showRow(s: TreeScope, parent: string, child: string, live = () => current(s) && !workspaceViewer.search.trim()) {
		for (;;) {
			const page = workspaceViewer.pages.get(parent);
			const entries = parent ? workspaceViewer.dirEntries[parent] : workspaceViewer.rootEntries;
			const found = entries?.find((entry) => entry.path === child);
			if (found || !page?.offset || page.loading) return found;
			try { await workspaceViewer.loadMore(parent); }
			catch (e) { if (live()) report(e); return; }
			const next = workspaceViewer.pages.get(parent)?.offset;
			if (!live() || (next && next <= page.offset)) return;
		}
	}
	let revealId = 0;
	async function reveal(path: string, folder = false, fromChat = false) {
		const s = scope();
		if (!s) return;
		const id = ++revealId;
		const live = () => current(s) && id === revealId && (!fromChat || open) && workspaceViewer.filter === "all" && !workspaceViewer.search.trim();
		workspaceViewer.setSearch("");
		workspaceViewer.filter = "all";
		if (path.split("/").some((p) => p.startsWith("."))) hidden = true;
		const parts = (folder ? path : parentOf(path)).split("/").filter(Boolean);
		let dir = "";
		for (const part of parts) {
			const child = childOf(dir, part);
			const entry = await showRow(s, dir, child, live);
			if (!live()) return;
			if (fromChat && !entry?.dir) return app.toast(t("파일 위치를 열 수 없습니다"), "error");
			dir = child;
			if (workspaceViewer.expandedDirs[dir] !== true) await workspaceViewer.toggleDir(dir);
			if (!live()) return;
			if (fromChat && !Array.isArray(workspaceViewer.dirEntries[dir])) {
				// loadDir keeps a failed expansion out of the cache. Collapse so the next click retries.
				if (workspaceViewer.expandedDirs[dir]) await workspaceViewer.toggleDir(dir);
				return app.toast(t("파일 위치를 열 수 없습니다"), "error");
			}
		}
		if (!folder) await showRow(s, dir, path, live);
		await tick();
		if (!live()) return;
		const el = row(path);
		if (fromChat) {
			if (path && (!el || (el.dataset.dir === "true") !== folder)) return app.toast(t("파일 위치를 열 수 없습니다"), "error");
			selected = !folder ? [path] : [];
			anchor = path;
			linkedFolder = folder ? path : "";
			if (!path) drawerEl?.querySelector(".tlist")?.scrollTo(0, 0);
		}
		el?.scrollIntoView({ block: "nearest" });
		el?.focus({ preventScroll: true });
	}

	// Opening the drawer triggers followTree in App. Wait for its listing rather than
	// racing it with a second refresh or looking up a child in an empty root.
	let requested = $state.raw<(TreeScope & { path: string; folder: boolean }) | null>(null);
	$effect(() => {
		workspaceViewer.revealEntry = async (path, folder) => {
			const s = scope();
			if (!s || s.sid !== workspaceViewer.sessionId || s.root !== app.memberDir(s.sid)) return;
			const id = ++revealId;
			if (open) void workspaceViewer.refreshTree({ preserveOpenDirs: true });
			else {
				app.filesOpen = true;
				await tick(); // App has now started followTree, even when the drawer effect runs first.
			}
			if (id === revealId && current(s) && open) requested = { ...s, path, folder };
		};
		return () => { revealId++; workspaceViewer.revealEntry = undefined; };
	});
	$effect(() => {
		if (!open) revealId++;
		const target = requested;
		if (!target) return;
		if (!open || !current(target)) { requested = null; return; }
		if (workspaceViewer.treeLoading) return;
		requested = null;
		if (!workspaceViewer.treeError) untrack(() => void reveal(target.path, target.folder, true));
	});
	async function refreshAfter(s: TreeScope) {
		if (!current(s)) return;
		selected = [];
		await Promise.all([refreshNow(), workspaceViewer.filter === "all" && workspaceViewer.search.trim() ? workspaceViewer.runSearch(workspaceViewer.search) : undefined]);
	}
	function remap(path: string, next: string) {
		workspaceViewer.renameTab(path, next);
		savePins(pins.map((p) => under(p, path) ? next + p.slice(path.length) : p));
	}
	async function begin(action: Draft["action"], path: string, dir: boolean) {
		const s = scope();
		if (!s || busy || !workspaceViewer.entryActions) return;
		if (pending && !deleting) pending = null;
		failure = "";
		name = action === "rename" ? leafOf(path) : "";
		if (action === "delete" || action === "rmdir") {
			const transfer = await capture(path, dir, true);
			if (transfer && current(s) && !busy) pending = { ...s, action, path, dir, targets: transfer.sources };
		} else if (action === "rename") {
			if (editing(path)) return report(new Error(t("편집을 마친 뒤 다시 시도하세요.")));
			const version: Promise<string | null> = snapshot(s, path, dir).then((info) => info.version).catch((e) => {
				if (current(s) && pending?.version === version) { pending = null; report(e); }
				return null;
			});
			pending = { ...s, path, action, dir, version };
		} else {
			await reveal(path, true);
			if (current(s) && open) pending = { ...s, path, action, dir: action === "mkdir" };
		}
	}
	function cancelRename(path: string) {
		if (busy || pending?.path !== path) return;
		pending = null;
		void tick().then(() => row(path)?.focus({ preventScroll: true }));
	}
	async function submit() {
		const draft = pending;
		if (!draft || busy || !current(draft)) return;
		const { action, path, sid, root, api } = draft;
		const leaf = name.trim();
		if (!deleting && (!leaf || (action === "rename" && leaf === leafOf(path)))) return cancelRename(path);
		if (!deleting && (/[\\/:]/.test(leaf) || leaf.endsWith(".") || leaf.toLowerCase() === ".git")) {
			failure = t("올바른 이름을 입력하세요.");
			return;
		}
		busy = true;
		try {
			if (draft.targets) {
				const unsaved = (p: string) => editing(p) || workspaceViewer.hasDraft(p);
				if (draft.targets.some((src) => unsaved(src.path))) throw new Error(t("편집을 마친 뒤 다시 시도하세요."));
				for (const src of [...draft.targets]) {
					if (!current(draft)) return;
					if (unsaved(src.path)) throw new Error(t("편집을 마친 뒤 다시 시도하세요."));
					const { item } = await api.workspaceEntry(sid, root, action, src.path, {
						version: src.version, recursive: action === "rmdir" ? true : undefined,
					});
					if (!current(draft)) return;
					if (src.dir) workspaceViewer.closeFolder(src.path);
					else workspaceViewer.closeFile(src.path);
					draft.targets.shift();
					if (item) app.toast(t("휴지통으로 이동: {path}", { path: src.path }), "ok", undefined, { label: t("실행 취소"), run: () => restore(draft, item) });
				}
			} else if (action === "rename") {
				const version = await draft.version;
				if (!version || !current(draft) || pending !== draft) return;
				if (editing(path)) throw new Error(t("편집을 마친 뒤 다시 시도하세요."));
				await api.workspaceEntry(sid, root, action, path, { name: leaf, version });
				if (current(draft)) remap(path, childOf(parentOf(path), leaf));
			} else {
				await api.workspaceEntry(sid, root, action, childOf(path, leaf));
				if (leaf.startsWith(".")) hidden = true;
			}
			if (pending === draft) pending = null;
			await refreshAfter(draft);
			if (current(draft) && document.activeElement === document.body && !draft.targets) {
				const parent = action === "rename" ? parentOf(path) : path;
				const child = childOf(parent, leaf);
				if (!workspaceViewer.search.trim()) await showRow(draft, parent, child);
				await tick();
				if (current(draft) && document.activeElement === document.body) row(child)?.focus({ preventScroll: true });
			}
		} catch (e) {
			if (pending === draft) failure = treeError(e);
			if (draft.targets) {
				if (pending === draft) pending = { ...draft, targets: [...draft.targets] };
				void refreshAfter(draft);
			}
		} finally { busy = false; }
	}

	async function capture(path: string, dir: boolean, cut: boolean): Promise<Transfer | null> {
		const s = scope();
		if (!s || !workspaceViewer.entryActions) return null;
		try {
			const paths = pathsFor(path);
			const sources: TreeSource[] = [];
			for (let i = 0; i < paths.length; i += 8) {
				if (!current(s)) return null;
				sources.push(...await Promise.all(paths.slice(i, i + 8).map(async (p) => ({ path: p, dir, version: (await snapshot(s, p, dir)).version }))));
			}
			return current(s) ? { ...s, cut, sources } : null;
		} catch (e) { report(e); return null; }
	}
	async function remember(path: string, dir: boolean, cut: boolean) {
		clipboard = await capture(path, dir, cut);
		if (clipboard) app.toast(cut ? t("잘라내기: 붙여넣을 폴더를 선택하세요.") : t("복사: 붙여넣을 폴더를 선택하세요."), "info");
	}
	async function paste(transfer: Transfer | null, folder: string) {
		if (!transfer || !current(transfer) || busy) return;
		const { api, sid, root, cut, sources } = transfer;
		busy = true;
		try {
			for (const src of sources) {
				if (!current(transfer)) return;
				if (src.dir && under(folder, src.path)) throw new Error(t("폴더를 자기 자신이나 하위 폴더에 붙여넣을 수 없습니다."));
				if (cut && editing(src.path)) throw new Error(t("편집을 마친 뒤 다시 시도하세요."));
				let dest = childOf(folder, leafOf(src.path));
				if (cut && dest === src.path) continue;
				const duplicate = !cut && dest === src.path;
				for (let n = 1; ; n++) {
					if (duplicate) dest = duplicateName(src.path, n, src.dir);
					try {
						await api.workspaceEntry(sid, root, cut ? "move" : "copy", src.path, { name: dest, version: src.version });
						break;
					} catch (e) {
						if (!duplicate || n >= 50 || !current(transfer) || errorText(e) !== "name already exists") throw e;
					}
				}
				if (cut && current(transfer)) {
					remap(src.path, dest);
					if (clipboard === transfer) transfer.sources = transfer.sources.filter((p) => p !== src);
				}
			}
			if (cut && transfer === clipboard) clipboard = null;
		} catch (e) { report(e); return; }
		finally { busy = false; await refreshAfter(transfer); }
		if (current(transfer)) await reveal(folder, true);
	}
	async function restore(s: TreeScope, item: TrashEntry) {
		if (!current(s) || busy) return;
		busy = true;
		try {
			await s.api.workspaceEntry(s.sid, s.root, "restore", item.path, { name: item.id });
			await refreshAfter(s);
			if (current(s)) await reveal(item.path);
		} catch (e) { report(e); } finally { busy = false; }
	}
	async function trash(s: TreeScope, pt?: Point) {
		try {
			const { entries } = await s.api.workspaceTrash(s.sid, s.root);
			if (!current(s)) return;
			if (!entries.length) return app.toast(t("휴지통이 비어 있습니다."), "info");
			if (!pt) return restore(s, entries[0]!);
			openContextMenu(pt, "workspace:trash", entries.map((item) => ({
				icon: "undo", label: `${t("복원")} · ${item.path}`, title: `${item.path} · ${new Date(item.time).toLocaleString(localeTag())}`,
				run: () => restore(s, item),
			})));
		} catch (e) { report(e); }
	}
	async function upload(files: File[], dest: TreeScope & { path: string }) {
		if (busy || !current(dest)) return;
		busy = true;
		try {
			for (const file of files) {
				const content = await uploadContent(file);
				if (!current(dest)) return;
				await dest.api.workspaceEntry(dest.sid, dest.root, "upload", childOf(dest.path, file.name), { content });
			}
		} catch (e) { report(e); return; }
		finally { busy = false; await refreshAfter(dest); }
		if (current(dest)) await reveal(dest.path, true);
	}
	function fileKey(e: KeyboardEvent, path: string, missing = false, dir = false) {
		// Leave modified shortcuts to the app, even when a tree row has focus.
		if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.defaultPrevented || e.isComposing) return;
		if (!scope() || document.querySelector(OVERLAY_SELECTOR)) return;
		const key = e.key;
		if (key.startsWith("Arrow")) {
			const list = rows();
			const i = list.indexOf(e.currentTarget as HTMLButtonElement);
			if (key === "ArrowLeft" && (!dir || !workspaceViewer.expandedDirs[path])) row(parentOf(path))?.focus();
			else if (dir && workspaceViewer.search.trim() && key === "ArrowRight") void reveal(path, true);
			else if (dir && (key === "ArrowLeft" || key === "ArrowRight" && !workspaceViewer.expandedDirs[path])) void workspaceViewer.toggleDir(path);
			else if (key !== "ArrowRight" || dir) list[i + (key === "ArrowUp" ? -1 : 1)]?.focus();
		} else if (!missing && workspaceViewer.entryActions && !e.repeat) {
			if (key === RENAME_KEY) void begin("rename", path, dir);
			else if (key === "Delete") void begin(dir ? "rmdir" : "delete", path, dir);
			else if (key === "Escape" && selected.length) selected = [];
			else return;
		} else if (key !== RENAME_KEY) return;
		e.preventDefault();
		e.stopPropagation();
	}
	function menu(pt: Point, path: string, dir: boolean, missing = false) {
		const s = scope();
		if (!s) return;
		const { api, sid, root } = s;
		const items: MenuItem[] = [];
		const action = (extra: boolean, footer = false) => (icon: MenuItem["icon"], label: string, run: () => unknown) => {
			items.push({ icon, label, title: "", extra, footer, run: () => {
				void Promise.resolve().then(() => current(s) ? run() : undefined).catch(report);
			} });
		};
		const add = action(false);
		const more = action(true);
		const footer = action(false, true);
		const can = workspaceViewer.entryActions && !missing;
		const multi = !!path && pathsFor(path).length > 1;
		const copy = async (relative: boolean) => {
			const value = pathsFor(path).map((p) => relative ? p : absolute(root, p)).join("\n");
			if (await copyText(value)) app.toast(t("{name}을(를) 복사했습니다", { name: value }), "ok");
			else app.toast(t("복사하지 못했습니다"), "error");
		};

		// A normal click already opens files and toggles folders. Keep explicit file mode
		// available for changed files, where clicking the row opens a diff instead.
		if (can && dir) {
			add("file", t("새 파일"), () => begin("create", path, false));
			add("folder", t("새 폴더"), () => begin("mkdir", path, true));
			if (!path) add("arrow-up", t("파일 업로드"), chooseUpload);
		}
		function chooseUpload() {
			uploadTarget = { api, sid, root, path };
			uploadInput.click();
		}
		if (can && path && !multi) add("edit", t("이름 바꾸기"), async () => {
			if (!open) { app.filesOpen = true; await tick(); await reveal(path); }
			if (current(s)) await begin("rename", path, dir);
		});
		// Folders already have creation actions in front. Keep their transfers together under More.
		const transfer = dir ? more : add;
		const canCopy = can && path && (!dir || workspaceViewer.folderCopy);
		if (canCopy) transfer("copy", dir ? t("폴더 복사") : t("파일 복사"), () => remember(path, dir, false));
		if (can && path) transfer("scissors", t("잘라내기"), () => remember(path, dir, true));
		const dest = dir ? path : parentOf(path);
		if (can && clipboard && !clipboard.sources.some((src) => src.dir && under(dest, src.path))) {
			add("clip", t("붙여넣기"), () => paste(clipboard, dest));
		}
		if (path) add("link", t("경로 복사"), () => copy(false));
		if (!path) {
			const active = workspaceViewer.activeFile;
			if (active) add("target", t("현재 파일 찾기"), () => reveal(active));
			if (Object.values(workspaceViewer.expandedDirs).some(Boolean)) more("chevrons-down-up", t("모두 접기"), () => {
				workspaceViewer.expandedDirs = {};
				selected = [];
			});
			if (can) more("trash", t("휴지통"), () => trash(s, pt));
			more("file", hidden ? t("숨김 파일 숨기기") : t("숨김 파일 표시"), () => hidden = !hidden);
			more("link", t("경로 복사"), () => copy(false));
		} else {
			if (canCopy) more("plus", dir ? t("폴더 복제") : t("파일 복제"), async () => paste(await capture(path, dir, false), parentOf(path)));
			if (can && dir) more("arrow-up", t("파일 업로드"), chooseUpload);
			more("link", t("상대 경로 복사"), () => copy(true));
		}
		if (dir) more("terminal", t("여기서 터미널 열기"), () => app.openTerminal(absolute(root, path)));
		if (path && !multi) {
			const changed = !dir && workspaceViewer.changeFor(path);
			if (changed && !missing) more("file", t("열기"), () => pickFile(path, "file"));
			if (!dir && (changed || workspaceViewer.isRepo)) more("list", t("변경 내역 보기"), () => pickFile(path, "diff"));
			if (!missing) {
				if (workspaceViewer.search.trim() || workspaceViewer.filter === "changed") more("target", t("파일 위치 열기"), () => reveal(path));
				more("pin", pins.includes(path) ? t("고정 해제") : t("상단 고정"), () => savePins(pins.includes(path) ? pins.filter((p) => p !== path) : [...pins, path]));
				if (!dir) more("download", t("파일 다운로드"), () => downloadSessionFile(api, sid, path, leafOf(path)));
				if (can) more("info", dir ? t("폴더 정보") : t("파일 정보"), async () => {
					const stat = await snapshot(s, path, dir);
					if (current(s)) app.toast([leafOf(path), dir ? t("폴더") : formatBytes(stat.size), new Date(stat.modified).toLocaleString(localeTag())].join(" · "), "info");
				});
			}
		}

		if (path && can) footer("trash", t("삭제"), () => begin(dir ? "rmdir" : "delete", path, dir));
		openContextMenu(pt, `workspace:${path}`, items);
	}

	function listEvents(el: HTMLElement) {
		function context(e: MouseEvent) {
			if (!(e.target as Element)?.closest("button, input, .renaming")) contextAt(e, el, (pt) => menu(pt, "", true));
		}
		function destination(e: DragEvent) {
			const at = e.target instanceof Element ? e.target : (e.target as Node).parentElement; // Firefox may target a text node
			const node = at?.closest<HTMLElement>("[data-file]");
			return !node ? "" : node.dataset.dir ? node.dataset.file! : parentOf(node.dataset.file!);
		}
		function over(e: DragEvent) {
			if (!workspaceViewer.entryActions || !e.dataTransfer || (!drag && !e.dataTransfer.types.includes("Files"))) return;
			e.preventDefault();
			e.stopPropagation();
			dropPath = destination(e);
			e.dataTransfer.dropEffect = drag ? "move" : "copy";
		}
		function leave(e: DragEvent) { if (!el.contains(e.relatedTarget as Node | null)) dropPath = null; }
		function end() { drag = null; dropPath = null; }
		function drop(e: DragEvent) {
			const s = scope();
			if (!s || !workspaceViewer.entryActions || !e.dataTransfer) return;
			const dest = destination(e);
			const files = Array.from(e.dataTransfer.files);
			if (!drag && !files.length) return;
			e.preventDefault();
			e.stopPropagation();
			if (drag) void drag().then((source) => paste(source, dest));
			else void upload(files, { ...s, path: dest });
			end();
		}
		const controller = new AbortController();
		const opts = { signal: controller.signal };
		el.addEventListener("contextmenu", context, opts);
		el.addEventListener("dragover", over, opts);
		el.addEventListener("dragleave", leave, opts);
		el.addEventListener("drop", drop, opts);
		window.addEventListener("dragend", end, opts);
		return { destroy: () => controller.abort() };
	}

	function statusLabel(status: string) {
		switch (status) {
			case "A": return t("추가됨");
			case "D": return t("삭제됨");
			case "R": return t("이름 바뀜");
			case "?": return t("추적 안 됨");
			case "U": return t("충돌");
			default: return t("수정됨");
		}
	}

	function statusClass(status: string): string {
		if (status === "A" || status === "?") return "st-add";
		if (status === "D" || status === "U") return "st-del";
		return "st-mod";
	}

	function startFileDrag(e: DragEvent, path: string, dir: boolean) {
		if (!e.dataTransfer) return;
		startWorkspaceDrag(e, path, dir);
		e.dataTransfer.effectAllowed = "copyMove";
		// Chat/terminal drops use the existing MIME payload; only tree drops need a mutation snapshot.
		const s = scope();
		drag = () => s && current(s) ? capture(path, dir, true) : Promise.resolve(null);
	}

	const scrimOpacity = $derived(swipe !== null ? swipe / drawerWidth : undefined);
</script>

{#snippet fileLabel(label: string)}
	{@const dot = label.lastIndexOf(".")}
	{#if dot > 0 && label.length - dot <= 8}
		<span class="stem">{label.slice(0, dot)}</span><span class="suffix">{label.slice(dot)}</span>
	{:else}
		<span class="stem">{label}</span>
	{/if}
{/snippet}

{#snippet renameRow(path: string, padding: number, dirLabel?: string)}
	<div class="trow on renaming" class:inset={padding >= 28} style:--fill-start="{padding - 16}px" style:padding-left="{padding}px">
		<span class="fico"><FileIcon name={name || leafOf(path)} dir={!!pending?.dir} /></span>
		<div class="tstack">
			<InlineRenameField variant="inline" filename={!pending?.dir} stopKeys readonly={busy} value={name} ariaLabel={creating ? t("이름") : t("이름 바꾸기")}
				oninput={(v) => { name = v; failure = ""; }}
				oncommit={() => { if (pending?.path === path && !deleting) void submit(); }} oncancel={() => cancelRename(path)} />
			{#if dirLabel}<span class="tdir mono">{dirLabel}</span>{/if}
			{#if failure}<Notice tone="danger" size="sm">{failure}</Notice>{/if}
		</div>
	</div>
{/snippet}

{#snippet treeNodes(entries: WorkspaceEntry[], depth: number, dir = "")}
	{#each visible(entries) as entry (entry.path)}
		{@const ch = !entry.dir ? workspaceViewer.changeFor(entry.path) : undefined}
		{@const recent = !entry.dir && workspaceViewer.isRecent(entry.path)}
		{@const dirDirty = entry.dir && workspaceViewer.dirHasChanges(entry.path)}
		{#if entry.dir && inlinePath === entry.path}
			{@render renameRow(entry.path, 28 + depth * 16)}
		{:else if entry.dir}
			{@const isOpen = !!workspaceViewer.expandedDirs[entry.path]}
			<button
				type="button"
				class="trow dir wide"
				data-file={entry.path}
				data-dir="true"
				aria-expanded={isOpen}
				class:on={dropPath === entry.path || linkedFolder === entry.path}
				onkeydown={(e) => fileKey(e, entry.path, false, true)}
				draggable="true"
				use:pressMenu={(pt) => menu(pt, entry.path, true)}
				ondragstart={(e) => startFileDrag(e, entry.path, true)}
				style:--fill-start="{12 + depth * 16}px" style:padding-left="{12 + depth * 16}px"
				onclick={(e) => select(e, entry.path, true)}
				data-tip={entry.path}
			>
				<span class="chev" class:open={isOpen}><Icon name="chevron-right" /></span>
				<span class="fico"><FileIcon name={entry.name} dir open={isOpen} />{#if pins.includes(entry.path)}<PinMark />{/if}</span>
				<span class="tname">{entry.name}</span>
				{#if dirDirty}<span class="dot" aria-label={t("변경 있음")}></span>{/if}
			</button>
			{#if isOpen}
				{@const children = workspaceViewer.dirEntries[entry.path]}
				<div class="children" style:--guide="{18 + depth * 16}px">
					{#if collecting === entry.path}{@render renameRow(entry.path, 44 + depth * 16)}{/if}
					{#if children && !visible(children).length && !workspaceViewer.pages.has(entry.path) && collecting !== entry.path}
						<div class="empty-dir" style:padding-left="{48 + depth * 16}px">{children.length ? t("표시할 파일이 없습니다.") : t("빈 폴더입니다")}</div>
					{:else}
						{@render treeNodes(children ?? [], depth + 1, entry.path)}
					{/if}
				</div>
			{/if}
		{:else}
			{#if inlinePath === entry.path}
				{@render renameRow(entry.path, 28 + depth * 16)}
			{:else}
				<button
					type="button"
					class="trow file wide"
					data-file={entry.path}
					onkeydown={(e) => fileKey(e, entry.path)}
					draggable="true"
					use:pressMenu={(pt) => menu(pt, entry.path, false)}
					ondragstart={(e) => startFileDrag(e, entry.path, false)}
					class:on={selected.length ? selected.includes(entry.path) : workspaceViewer.activeFile === entry.path}
					class:opened={workspaceViewer.openFiles.includes(entry.path) && workspaceViewer.activeFile !== entry.path}
					class:recent
					style:--fill-start="{12 + depth * 16}px" style:padding-left="{28 + depth * 16}px"
					onclick={(e) => select(e, entry.path)}
					data-tip={entry.path}
				>
					<span class="fico"><FileIcon name={entry.name} />{#if pins.includes(entry.path)}<PinMark />{/if}</span>
					<span class="tname">{@render fileLabel(entry.name)}</span>
					{#if ch}
						<span class="st" class:conflict={ch.status === "U"}>{statusLabel(ch.status)}</span>
					{/if}
				</button>
			{/if}
		{/if}
	{/each}
	{@const page = workspaceViewer.pages.get(dir)}
	{#if page?.offset}
		<button type="button" class="trow load-more" style:padding-left="{28 + depth * 16}px" disabled={page.loading}
			onclick={() => workspaceViewer.loadMore(dir).catch(report)}>
			<span class="fico"><Icon name="chevron-down" /></span>{page.loading ? t("불러오는 중…") : t("항목 더 보기")}
		</button>
	{:else if page}
		<div class="pad-sm"><EmptyState tone="plain" compact>{t("항목이 많아 일부만 표시합니다")}</EmptyState></div>
	{/if}
{/snippet}

<input hidden type="file" multiple bind:this={uploadInput} onchange={() => {
	if (uploadTarget && uploadInput.files) void upload(Array.from(uploadInput.files), uploadTarget);
	uploadInput.value = "";
}} />

{#if pending && deleting}
	<ConfirmDialog
		id="workspace-entry"
		title={pending.action === "rmdir" ? t("폴더와 그 안의 모든 항목을 삭제할까요?") : t("파일을 삭제할까요?")}
		description={pending.targets?.map((src) => src.path).join(", ") ?? pending.path}
		icon="trash" tone="danger" {busy}
		oncancel={() => pending = null}
		actions={[
			{ label: t("삭제"), variant: "danger", focus: false, onclick: submit },
			{ label: t("취소"), focus: true, onclick: () => pending = null },
		]}
	>
		{#if failure}<Notice tone="danger" size="sm">{failure}</Notice>
		{:else}<Notice size="sm">{t("휴지통으로 이동하며 나중에 복원할 수 있습니다.")}</Notice>{/if}
	</ConfirmDialog>
{/if}

<!-- Mobile scrim backdrop: fades in with the right drawer, tapping outside dismisses cleanly -->
<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div
	class="fscrim"
	class:show={open}
	class:swiping={swipe !== null}
	style:opacity={scrimOpacity}
	onclick={() => (app.filesOpen = false)}
></div>

<aside
	bind:this={drawerEl}
	class="ftree"
	class:open
	class:dragging={fileResize.resizing}
	class:folding={fileResize.resizing && fileResize.foldingPreview}
	class:swiping={swipe !== null}
	inert={viewport.narrow && !open && swipe === null}
	data-part="workspace-tree"
	style:--wv-w="{cssPanelW}px"
	style:width={fileResize.resizing && open ? `${panelWidth}px` : undefined}
	style:flex-basis={fileResize.resizing && open ? `${panelWidth}px` : undefined}
	style:translate={swipe !== null ? `${(1 - swipe / drawerWidth) * 100}% 0` : undefined}
	aria-label={t("파일 뷰어")}
>
	{#if !viewport.narrow}
		<!-- A window splitter (WAI-ARIA): stays mounted in both open and rail states so dragging or clicking the edge folds and unfolds. -->
		<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
		<div
			class="grip"
			role="separator"
			aria-orientation="vertical"
			aria-label={t("파일 뷰어 너비 조절")}
			aria-valuemin={200}
			aria-valuemax={420}
			aria-valuenow={open ? panelWidth : 0}
			tabindex="0"
			data-tip={open ? t("끌어서 너비 조절 · 밀어넣어 접기 · 클릭으로 접기/펼치기") : t("끌어서 펼치기 · 클릭으로 펼치기")}
			onpointerdown={fileResize.down}
			onpointermove={fileResize.move}
			onpointerup={fileResize.up}
			onpointercancel={fileResize.up}
			onkeydown={fileResize.key}
		></div>
	{/if}

	<!-- Collapsed desktop rail (56px, mirrors left Rail.svelte): expand button + compact changed-files/+/- summary + quick-jump file icons -->
	<div class="frail" data-part="workspace-rail" inert={open || viewport.narrow}>
		<div class="rtop">
			<IconButton icon="sidebar" size="sm" class="flip-x" label={t("파일 뷰어 펼치기")} title={t("파일 뷰어 펼치기") + shortcutHint} aria-expanded={false} onclick={(e) => setFilesOpen(true, e)} />
		</div>
		<div class="rbody">
			{#if workspaceViewer.changes.length > 0}
				<button
					type="button"
					class="rchg tap"
					class:pending={anyPending}
					aria-expanded={open && workspaceViewer.filter === "changed"}
					onclick={expandToChanges}
					data-tip={totalAdd > 0 || totalDel > 0
						? t("변경된 파일 {n}개 (+{add} / -{del})", {
								n: workspaceViewer.changes.length.toLocaleString(localeTag()),
								add: totalAdd.toLocaleString(localeTag()),
								del: totalDel.toLocaleString(localeTag()),
							})
						: t("변경된 파일 {n}개", { n: workspaceViewer.changes.length.toLocaleString(localeTag()) })}
					aria-label={t("변경된 파일 {n}개", { n: workspaceViewer.changes.length })}
				>
					{#if anyPending}<span class="rpdot" aria-hidden="true"></span>{/if}
					<span class="rlab">{tc("rail", "변경")}</span>
					<span class="rcnt mono">{formatCompactCount(workspaceViewer.changes.length)}</span>
					{#if totalAdd > 0}<span class="radd mono">+{formatCompactCount(totalAdd)}</span>{/if}
					{#if totalDel > 0}<span class="rdel mono">-{formatCompactCount(totalDel)}</span>{/if}
				</button>
			{/if}
			{#if workspaceViewer.changes.length > 0 && railOpenFiles.length > 0}
				<span class="rsep" aria-hidden="true"></span>
			{/if}
			{#each railOpenFiles as item (item.path)}
				{@const isCur = workspaceViewer.activeFile === item.path}
				{@const ch = item.change}
				<button
					type="button"
					class="rfile tap"
					draggable={ch?.status !== "D"}
					ondragstart={(e) => startWorkspaceDrag(e, item.path)}
					use:pressMenu={(pt) => menu(pt, item.path, false, ch?.status === "D")}
					class:active={isCur}
					onclick={() => pickFile(item.path, ch ? "diff" : undefined)}
					data-tip={ch && (ch.additions > 0 || ch.deletions > 0)
						? `${item.path} (+${ch.additions.toLocaleString(localeTag())} -${ch.deletions.toLocaleString(localeTag())})`
						: item.path}
					aria-label={item.path}
					aria-current={isCur ? "true" : undefined}
				>
					<FileIcon name={item.name} />
					{#if ch}
						<span class="rdot {statusClass(ch.status)}" aria-hidden="true"></span>
					{/if}
				</button>
			{/each}
		</div>
	</div>

	<div class="ftree-in" inert={!open}>
	<header class="head" tabindex="-1" use:pressMenu={(pt) => menu(pt, "", true)}>
		{#if !viewport.narrow}
			<IconButton icon="sidebar" size="sm" class="foldbtn flip-x" label={t("파일 뷰어 접기")} title={t("파일 뷰어 접기") + shortcutHint} aria-expanded={true} onclick={(e) => setFilesOpen(false, e)} />
		{/if}
		<div class="htitle" data-tip={headTooltip}>
			<span class="hname">{folderLabel || t("파일 뷰어")}</span>
			{#if metaText}
				<span class="hmeta">
					<span class="hico" aria-hidden="true"><Icon name={metaIcon} /></span>
					<span class="hbranch mono">{metaText}</span>
				</span>
			{/if}
		</div>
		<div class="hact">
			{#if sessionId && activeWorkDir}
				<IconButton icon="more" size="sm" tip label={t("파일 탐색기 옵션")} onclick={(e) => {
					const rect = e.currentTarget.getBoundingClientRect();
					menu({ x: rect.left, y: rect.bottom, key: !e.detail, touch: !!e.detail && recentTouch() }, "", true);
				}} />
			{/if}
			<IconButton icon="retry" size="sm" tip label={t("새로고침")} onclick={refreshNow} />
			{#if viewport.narrow}
				<IconButton icon="x" size="sm" label={t("파일 뷰어 닫기")} title={t("파일 뷰어 닫기") + shortcutHint} aria-expanded={true} onclick={(e) => {
					app.filesOpen = false;
					if (!e.detail) document.querySelector<HTMLElement>("[data-part=header] .files-toggle")?.focus({ preventScroll: true });
				}} />
			{/if}
		</div>
	</header>

	{#if !sessionId}
		<div class="pad">
			<EmptyState>{t("대화를 열면 현재 작업 폴더의 파일과 실시간 변경 내역을 볼 수 있습니다.")}</EmptyState>
		</div>
	{:else}
		<div class="tseg">
			<Segmented
				label={t("파일 필터")}
				options={filterOptions}
				value={workspaceViewer.filter}
				size="toolbar"
				onchange={(id) => (workspaceViewer.filter = id as "all" | "changed")}
			/>
		</div>
		<div class="tctrl">
			<SearchField
				bind:value={() => workspaceViewer.search, (value) => workspaceViewer.setSearch(value)}
				placeholder={workspaceViewer.filter === "changed" ? t("변경 파일 검색…") : t("파일 검색…")}
				label={t("파일 검색")}
			/>
			{#if workspaceViewer.search}
				<IconButton icon="x" size="sm" label={t("검색어 지우기")} tip onclick={() => {
					workspaceViewer.setSearch("");
					drawerEl?.querySelector<HTMLInputElement>(".tctrl input")?.focus();
				}} />
			{/if}
		</div>

		<div class="tlist" tabindex="-1" use:listEvents>
			{#if collecting === ""}{@render renameRow("", 28)}{/if}
			{#if workspaceViewer.treeError}
				<div class="pad-sm">
					<Notice tone="danger" size="sm" onretry={() => workspaceViewer.refreshTree()}>{workspaceViewer.treeError}</Notice>
				</div>
			{:else if workspaceViewer.filter === "all" && workspaceViewer.search.trim()}
				{#if searching}
					<EmptyState tone="plain" loading compact />
				{:else if visible(workspaceViewer.searchEntries).length === 0}
					<div class="pad-sm">
						<EmptyState tone="plain" compact>{workspaceViewer.searchTruncated ? t("파일이 너무 많아 일부만 검색했습니다. 그중에는 일치하는 파일이 없습니다.") : t("일치하는 파일이 없습니다.")}</EmptyState>
					</div>
				{:else}
					{#each visible(workspaceViewer.searchEntries) as entry (entry.path)}
						{@const ch = !entry.dir && workspaceViewer.changeFor(entry.path)}
						{@const parts = splitFilePath(entry.path)}
						{@const baseLabel = parts?.base ?? entry.name}
						{@const dirLabel = parts?.dir.replace(/\/$/, "") ?? ""}
						{#if inlinePath === entry.path}
							{@render renameRow(entry.path, 12, dirLabel)}
						{:else}
							<button
								type="button"
								class="trow search-row wide"
								class:dir={entry.dir} class:file={!entry.dir}
								class:has-dir={!!dirLabel}
								data-file={entry.path} data-dir={entry.dir || undefined}
								onkeydown={(e) => fileKey(e, entry.path, false, entry.dir)}
								draggable="true"
								use:pressMenu={(pt) => menu(pt, entry.path, entry.dir)}
								ondragstart={(e) => startFileDrag(e, entry.path, entry.dir)}
								class:on={selected.length ? selected.includes(entry.path) : workspaceViewer.activeFile === entry.path}
								class:opened={workspaceViewer.openFiles.includes(entry.path) && workspaceViewer.activeFile !== entry.path}
								class:recent={workspaceViewer.isRecent(entry.path)}
								onclick={(e) => select(e, entry.path, entry.dir)}
								data-tip={entry.path}
							>
								<span class="fico"><FileIcon name={baseLabel} dir={entry.dir} /></span>
								<span class="tstack">
									<span class="tbase mono">{@render fileLabel(baseLabel)}</span>
									{#if dirLabel}<span class="tdir mono">{dirLabel}</span>{/if}
								</span>
								{#if ch}<span class="st" class:conflict={ch.status === "U"}>{statusLabel(ch.status)}</span>{/if}
							</button>
						{/if}
					{/each}
					{#if workspaceViewer.searchTruncated}
						<div class="pad-sm"><EmptyState tone="plain" compact>{t("항목이 많아 일부만 표시합니다")}</EmptyState></div>
					{/if}
				{/if}
			{:else if workspaceViewer.filter === "changed"}
				{#if workspaceViewer.changes.length === 0}
					<div class="pad-sm">
						<EmptyState tone="plain" compact>{t("변경된 파일이 없습니다. 에이전트가 파일을 수정하면 실시간으로 표시됩니다.")}</EmptyState>
					</div>
				{:else if !changed.length}
					<EmptyState tone="plain" compact>{t("일치하는 파일이 없습니다.")}</EmptyState>
				{:else}
					{#each changed as ch (ch.path)}
						{@const parts = splitFilePath(ch.path)}
						{@const baseLabel = parts?.base ?? ch.path.split("/").pop() ?? ch.path}
						{@const dirLabel = parts?.dir.replace(/\/$/, "") ?? ""}
						{#if inlinePath === ch.path}
							{@render renameRow(ch.path, 12, dirLabel)}
						{:else}
							<button
								type="button"
								class="trow file changed-row wide"
								class:has-dir={!!dirLabel}
								data-file={ch.path}
								onkeydown={(e) => fileKey(e, ch.path, ch.status === "D")}
								draggable="true"
								use:pressMenu={(pt) => menu(pt, ch.path, false, ch.status === "D")}
								ondragstart={(e) => startFileDrag(e, ch.path, false)}
								class:on={workspaceViewer.activeFile === ch.path}
								class:opened={workspaceViewer.openFiles.includes(ch.path) && workspaceViewer.activeFile !== ch.path}
								class:recent={workspaceViewer.isRecent(ch.path) || ch.pending}
								onclick={(e) => select(e, ch.path, false, true)}
								data-tip={ch.additions > 0 || ch.deletions > 0
									? `${ch.path} (+${ch.additions.toLocaleString(localeTag())} -${ch.deletions.toLocaleString(localeTag())})`
									: ch.path}
							>
								<span class="fico"><FileIcon name={baseLabel} /></span>
								<span class="tstack">
									<span class="tbase mono">{@render fileLabel(baseLabel)}</span>
									{#if dirLabel}<span class="tdir mono">{dirLabel}</span>{/if}
								</span>
								<span class="change-meta">
									{#if ch.pending}
										<span class="pend">{t("수정 중")}</span>
									{:else}
										<span class="st" class:conflict={ch.status === "U"}>{statusLabel(ch.status)}</span>
										{#if ch.additions || ch.deletions}
											<span class="cstat mono">
												{#if ch.additions > 0}<span>+{formatCompactCount(ch.additions)}</span>{/if}
												{#if ch.deletions > 0}<span>-{formatCompactCount(ch.deletions)}</span>{/if}
											</span>
										{/if}
									{/if}
								</span>
							</button>
						{/if}
					{/each}
				{/if}
			{:else if workspaceViewer.treeLoading && workspaceViewer.rootEntries.length === 0}
				<div class="pad-sm"><EmptyState loading compact>{t("파일 목록을 불러오는 중…")}</EmptyState></div>
			{:else if visible(workspaceViewer.rootEntries).length === 0 && !workspaceViewer.pages.has("") && collecting !== ""}
				<div class="pad-sm"><EmptyState tone="plain" compact>{t("표시할 파일이 없습니다.")}</EmptyState></div>
			{:else}
				{@render treeNodes(workspaceViewer.rootEntries, 0)}
			{/if}
		</div>
	{/if}
	</div>
</aside>

<style>
	.fscrim {
		display: none;
	}
	.ftree {
		position: relative;
		flex: 0 0 var(--wv-w, 260px);
		width: var(--wv-w, 260px);
		max-width: calc(var(--vw) * 0.45);
		height: 100%;
		min-height: 0;
		display: flex;
		flex-direction: column;
		overflow: hidden;
		background: var(--bg-side);
		border-left: 1px solid var(--border);
		transition:
			flex-basis var(--motion-normal) var(--ease),
			width var(--motion-normal) var(--ease);
	}
	.ftree-in,
	.frail {
		display: flex;
		flex-direction: column;
		min-height: 0;
		padding-top: var(--sat);
		padding-right: var(--sar);
		padding-bottom: var(--sab);
	}
	.ftree-in {
		flex: 1;
		width: var(--wv-w, 260px);
	}
	@media (min-width: 861px) {
		.ftree {
			overflow: visible; /* let the 9px edge grip straddle the left border */
		}
		.ftree:not(.open) {
			flex-basis: var(--rail-w);
			width: var(--rail-w);
		}
		.ftree-in,
		.frail {
			position: absolute;
			top: 0;
			height: 100%;
			overflow: hidden;
			/* Use inert for focus and pointer exclusion. Inherited visibility stays hidden on children
			   during a reduced-motion transition and sends keyboard focus back to the composer. */
			transition: opacity var(--motion-normal) var(--ease-std);
		}
		.ftree-in {
			left: 0;
			width: min(calc(var(--wv-w, 260px) - 1px), calc(var(--vw) * 0.45 - 1px)); /* subtract the drawer hairline from both limits */
		}
		.frail {
			right: 0;
			width: var(--rail-w);
			align-items: center;
		}
		.ftree:not(.open) .ftree-in,
		.ftree.open .frail {
			opacity: 0;
			pointer-events: none;
			transition: opacity var(--motion-fast) var(--ease-std);
		}
		/* dragged below minWidth toward the fold snap point: subtle fade signals an imminent snap */
		.ftree.folding .ftree-in {
			opacity: 0.65;
		}
	}
	.ftree.dragging {
		user-select: none;
		transition: none; /* follow the resize pointer 1:1 */
	}
	.ftree.dragging .ftree-in {
		width: 100%; /* track `.ftree`'s live width directly without cascading `--wv-w` through the file tree */
	}
	.grip {
		position: absolute;
		top: 0;
		bottom: 0;
		left: -4px; /* centres the 9px hit strip over the 1px left border */
		width: 9px;
		cursor: col-resize;
		touch-action: none;
		z-index: var(--z-popover);
	}
	.grip::before {
		content: "";
		position: absolute;
		inset-block: 0;
		margin-block: auto;
		left: 3px; /* centres the 4px grabber on the 2px hairline at left: 4px */
		width: 4px;
		height: var(--split-grip-length);
		border-radius: 2px;
		background: var(--accent);
		opacity: 0;
		transition: opacity var(--motion-fast) var(--ease-std);
	}
	.grip::after {
		content: "";
		position: absolute;
		top: 0;
		bottom: 0;
		left: 4px;
		width: 2px;
		background: var(--accent);
		opacity: 0;
		transition: opacity var(--motion-fast) var(--ease-std);
	}
	.grip:hover::after,
	.grip:focus-visible::after,
	.ftree.dragging .grip::after {
		opacity: 0.55;
	}
	.grip:hover::before,
	.grip:focus-visible::before,
	.ftree.dragging .grip::before {
		opacity: 0.9;
	}
	.grip:focus-visible {
		outline: none;
	}
	/* Mirror the sidebar glyph so its panel divider faces right */
	.ftree :global(.iconbtn.flip-x svg) {
		transform: scaleX(-1);
	}
	/* Collapsed desktop right rail (56px, exact vertical rhythm with left Rail.svelte, Header & TabBar) */
	.rtop {
		display: grid;
		place-items: center;
		flex: none;
		width: 100%;
		box-sizing: content-box;
		height: 44px;
		border-bottom: 1px solid var(--border);
		color: var(--text-dim);
	}
	.rtop :global(.iconbtn:focus-visible) {
		outline-offset: -2px;
	}
	@media (min-width: 601px) {
		:global(.app.has-tabbar) .rtop {
			border-bottom-color: var(--tabbar-line);
		}
	}
	.rbody {
		flex: 1;
		min-height: 0;
		width: 100%;
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 4px;
		padding: 8px 0;
		overflow-y: auto;
		overflow-x: hidden;
		scrollbar-width: none;
	}
	.rbody::-webkit-scrollbar {
		display: none;
	}
	.rchg {
		position: relative;
		flex: none;
		width: 44px;
		padding: 4px;
		border: 0;
		border-radius: var(--radius-sm);
		background: color-mix(in srgb, var(--bg-hover) 55%, transparent);
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 0;
		overflow: hidden;
		cursor: pointer;
		transition:
			background-color var(--motion-feedback) var(--ease-std),
			color var(--motion-feedback) var(--ease-std);
	}
	@media (hover: hover) {
		.rchg:hover {
			background: var(--bg-hover);
		}
	}
	.rpdot {
		position: absolute;
		top: 4px;
		right: 4px;
		width: 6px; /* optical 6px live-edit indicator matching tab/tree dots */
		height: 6px; /* optical 6px live-edit indicator matching tab/tree dots */
		border-radius: var(--radius-pill);
		background: var(--warn);
		pointer-events: none;
	}
	.rcnt,
	.radd,
	.rdel {
		max-width: 100%;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-variant-numeric: tabular-nums;
		line-height: 16px;
	}
	.rlab {
		font-size: var(--fs-2xs);
		line-height: 16px;
		color: var(--text-dim);
	}
	.rcnt {
		font-size: var(--fs-xs);
		font-weight: 700;
		color: var(--text);
	}
	.radd {
		font-size: var(--fs-2xs);
		font-weight: 600;
		color: var(--ok);
	}
	.rdel {
		font-size: var(--fs-2xs);
		font-weight: 600;
		color: var(--danger);
	}
	.rsep {
		flex: none;
		width: 28px;
		height: 1px;
		margin: 4px 0;
		background: var(--border-strong);
	}
	.rfile {
		position: relative;
		flex: none;
		width: 40px;
		height: 36px;
		display: grid;
		place-items: center;
		border: 0;
		border-radius: var(--radius-sm);
		background: transparent;
		cursor: pointer;
		transition: background-color var(--motion-feedback) var(--ease-std);
	}
	@media (hover: hover) {
		.rfile:hover {
			background: var(--bg-hover);
		}
	}
	.rfile.active {
		background: var(--accent-soft);
	}
	/* Mirror left Rail's edge bar on the right side for the currently focused file tab */
	.rfile.active::after {
		content: "";
		position: absolute;
		right: -8px;
		top: 8px;
		bottom: 8px;
		width: 3px;
		border-radius: 2px 0 0 2px;
		background: var(--text);
	}
	.rdot {
		position: absolute;
		top: 6px;
		right: 6px;
		width: 6px; /* optical 6px status indicator matching tree/tab dots */
		height: 6px; /* optical 6px status indicator matching tree/tab dots */
		border-radius: var(--radius-pill);
		background: var(--info);
		pointer-events: none;
	}
	.rdot.st-add {
		background: var(--ok);
	}
	.rdot.st-del {
		background: var(--danger);
	}
	.head {
		box-sizing: content-box;
		flex: none;
		display: flex;
		align-items: center;
		gap: 4px;
		height: 44px;
		padding: 0 12px;
		background: var(--bg-side);
		border-bottom: 1px solid var(--border);
	}
	.head > :global(.iconbtn.foldbtn) {
		margin-left: -8px; /* 16px glyph on the filter's left edge */
	}
	/* Match left Sidebar .brandrow and Header hairline over the tab strip so the top 44px line runs unbroken across all three columns */
	@media (min-width: 601px) {
		:global(.app.has-tabbar) .head {
			border-bottom-color: var(--tabbar-line);
		}
	}
	.htitle {
		flex: 1;
		min-width: 0;
		display: flex;
		flex-direction: column;
		justify-content: center;
	}
	.hname {
		min-width: 0;
		font-size: var(--fs-xs);
		font-weight: 600;
		color: var(--text);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		line-height: 16px;
	}
	.hmeta {
		min-width: 0;
		display: flex;
		align-items: center;
		gap: 4px;
		line-height: 16px;
	}
	.hico {
		width: 12px;
		height: 12px;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		flex: none;
		color: var(--text-faint);
	}
	.hico :global(svg) {
		width: 12px;
		height: 12px;
	}
	.hbranch {
		flex: 1;
		min-width: 0;
		font-size: var(--fs-2xs);
		font-weight: 500;
		color: var(--text-dim);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		line-height: 16px;
	}
	.hact {
		display: flex;
		gap: 4px;
		flex: none;
		margin-right: -8px; /* 16px glyph on the filter's right edge */
	}
	@media (pointer: coarse) {
		/* Contiguous targets; keep the outer glyphs on the filter’s 12px edges. */
		.head :global(.iconbtn.sm) { width: 40px; height: 44px; }
		.head > :global(.iconbtn.foldbtn) { margin-left: -12px; } /* center 16px glyph on the filter inset */
		.hact { gap: 0; margin-right: -12px; } /* mirror the fold button */
	}
	.head :global(.iconbtn:focus-visible),
	.trow:focus-visible {
		outline-offset: -2px; /* inside the scrolling list and header */
	}
	.tseg {
		flex: none;
		padding: 8px 12px 0;
	}
	.tctrl {
		position: relative;
		flex: none;
		padding: 8px 12px;
	}
	.tctrl:has(:global(.iconbtn)) :global(input) {
		padding-right: 36px;
	}
	.tctrl :global(.iconbtn) {
		position: absolute;
		right: 16px;
		top: 0;
		bottom: 0;
		margin-block: auto;
	}
	.empty-dir {
		padding-block: 4px;
		color: var(--text-faint);
		font-size: var(--fs-xs);
		line-height: 20px;
	}
	.tlist {
		flex: 1;
		min-height: 0;
		overflow-y: auto;
		padding: 4px 0 12px;
	}
	/* Match sibling glyph columns while keeping the full row clickable. */
	.children { position: relative; }
	.children::before {
		content: "";
		position: absolute;
		left: var(--guide);
		top: 0;
		bottom: 0;
		width: 1px;
		background: var(--border-strong);
		pointer-events: none;
	}
	.trow {
		width: 100%;
		min-height: 32px;
		display: flex;
		align-items: center;
		gap: 4px;
		padding: 4px 12px;
		border: 0;
		background: transparent;
		color: var(--text-dim);
		font-size: var(--fs-xs);
		line-height: 20px;
		text-align: left;
		cursor: pointer;
	}
	@media (hover: hover) {
		.trow:hover {
			background: var(--bg-hover);
			color: var(--text);
		}
	}
	.renaming {
		cursor: default;
		padding-block: 0;
	}
	.renaming :global(.inline-rename.inline) {
		flex: none;
		width: 100%;
		font-size: inherit;
	}
	.trow.on {
		background: var(--bg-active);
		color: var(--text);
	}
	.trow[data-file]:not(.changed-row, .search-row), .trow.renaming.inset {
		position: relative;
		isolation: isolate;
		background: transparent;
		--row-press: transparent;
	}
	.trow[data-file]:not(.changed-row, .search-row)::before, .trow.renaming.inset::before {
		content: "";
		position: absolute;
		inset: 2px 12px 2px var(--fill-start);
		border-radius: var(--radius-xs);
		z-index: -1;
		pointer-events: none;
	}
	@media (hover: hover) {
		.trow:hover::before { background: var(--bg-hover); }
	}
	.trow.on::before { background: var(--bg-active); }
	.trow.recent::before { background: var(--accent-soft); }
	.trow:is(:active, :global([data-touch-press]))::before { background: var(--bg-press); }
	.trow.opened {
		color: var(--text);
	}
	.trow.recent {
		background: var(--accent-soft);
		color: var(--text);
	}
	.changed-row,
	.search-row {
		padding: 4px 12px;
		gap: 8px;
		content-visibility: auto;
		contain-intrinsic-size: auto 32px;
	}
	.changed-row.has-dir,
	.search-row.has-dir {
		contain-intrinsic-size: auto 44px;
	}
	.tstack {
		flex: 1;
		min-width: 0;
		display: flex;
		flex-direction: column;
	}
	.file .tname, .tbase { display: flex; }
	.stem { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
	.suffix { flex: none; }
	.tbase {
		color: var(--text);
		font-size: var(--fs-xs);
		line-height: 20px;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.tdir {
		color: var(--text-faint);
		font-size: var(--fs-2xs);
		line-height: 16px;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.chev {
		width: 12px;
		height: 12px;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		flex: none;
		color: var(--text-faint);
		transition: transform var(--motion-fast) var(--ease);
	}
	.chev.open {
		transform: rotate(90deg);
	}
	.chev :global(svg) {
		width: 12px;
		height: 12px;
	}
	.fico {
		position: relative;
		width: 16px;
		height: 16px;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		flex: none;
		color: var(--text-faint);
	}
	.tname {
		flex: 1;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		line-height: 20px;
	}
	.dot {
		width: 6px; /* optical 6px indicator matching sidebar status dots */
		height: 6px; /* optical 6px indicator matching sidebar status dots */
		border-radius: var(--radius-pill);
		background: var(--accent);
		flex: none;
	}
	.st {
		font-size: var(--fs-2xs);
		font-weight: 600;
		flex: none;
		line-height: 16px;
		color: var(--text-dim);
	}
	.st.conflict { color: var(--danger); }
	.change-meta {
		flex: none;
		display: flex;
		flex-direction: column;
		align-items: end;
	}
	.change-meta .st { line-height: 20px; }
	.cstat {
		display: inline-flex;
		gap: 4px;
		font-size: var(--fs-2xs);
		line-height: 16px;
		color: var(--text-faint);
	}
	.pend {
		font-size: var(--fs-2xs);
		color: var(--warn);
		flex: none;
		line-height: 16px;
	}
	.pad {
		padding: 16px;
	}
	.pad-sm {
		padding: 8px 12px;
	}

	@media (pointer: coarse) {
		.tseg :global(.seg > button) { height: 40px; }
		.tctrl :global(input) { min-height: 42px; font-size: var(--fs-lg); }
		.tctrl :global(.iconbtn.sm) { width: 40px; height: 40px; right: 13px; }
		.tctrl:has(:global(.iconbtn)) :global(input) { padding-right: 44px; }
		.trow { min-height: 40px; }
	}
	@media (max-width: 860px) {
		.frail {
			display: none;
		}
		.fscrim {
			display: block;
			position: fixed;
			inset: 0;
			z-index: var(--z-drawer-scrim);
			background: var(--scrim);
			opacity: 0;
			pointer-events: none;
			transition: opacity var(--motion-normal) var(--ease-std);
		}
		.fscrim.show {
			opacity: 1;
			pointer-events: auto;
		}
		.fscrim.swiping {
			transition: none; /* follow the finger 1:1 */
		}
		.ftree {
			position: fixed;
			top: 0;
			right: 0;
			bottom: 0;
			width: clamp(296px, var(--vw) * 0.82, 360px);
			width: round(nearest, clamp(296px, var(--vw) * 0.82, 360px), 1px); /* 319.8px at 390px displaced every icon by 0.2px */
			max-width: min(100%, var(--vw) * 0.925); /* keep a strip of scrim at high zoom, 296px at 320 */
			z-index: var(--z-drawer);
			translate: 102% 0;
			transition: translate var(--motion-normal) var(--ease);
		}
		.ftree-in {
			width: 100%;
			height: 100%;
		}
		.ftree.open {
			translate: 0 0;
		}
		.ftree.swiping {
			transition: none; /* follow the finger 1:1 */
		}
		.grip {
			display: none;
		}
	}
</style>
