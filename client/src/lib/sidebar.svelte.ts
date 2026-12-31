/**
 * The sidebar's own state: drawer open (phone), collapsed and width (desktop), which tree nodes are folded, and the
 * order the user dragged folders and tabs into (per server). Persisted on this device.
 */
import type { DirBlock } from "./nav";
import { clampTo } from "./number";
import { K, read, remove, write } from "./persist";
import { dirKey, type SidebarFoldTargets } from "./sidebar-model";
import { cleanManualProjects, isManualRoot, manualRoot, placeProjects, projectBlocks, projectKey, type RepoMap, setProjectWorkdir as applyProjectWorkdir, type ManualProject, type ProjectOverrides, type SidebarBlock } from "./projects";

export const SIDEBAR_W = { min: 220, max: 560, def: 288 };
const clamp = (n: number) => clampTo(Number.isFinite(n) ? Math.round(n) : n, SIDEBAR_W.min, SIDEBAR_W.max, SIDEBAR_W.def);

/** The stored width, or null when the user never set one (then `--sidebar-w` from `:root`, which a theme may set, decides). */
export function storedWidth(raw: unknown): number | null {
  return typeof raw === "number" && Number.isFinite(raw) ? clamp(raw) : null;
}

function rootSidebarWidth(): string | undefined {
  if (typeof document === "undefined" || typeof getComputedStyle !== "function") return undefined;
  return getComputedStyle(document.documentElement).getPropertyValue("--sidebar-w");
}

/** The width `--sidebar-w` gives the page now (an extension theme's value or app.css), in px and within SIDEBAR_W like the
 * CSS that draws it (App.svelte, Sidebar.svelte); the default when unreadable. */
export function themeWidth(value: string | undefined = rootSidebarWidth()): number {
  const px = /^\s*(\d+(?:\.\d+)?)px\s*$/.exec(value ?? "");
  return px ? clamp(Number(px[1])) : SIDEBAR_W.def;
}

/** Put `key` before/after `target` within `visible` (the entries as listed now). Null when nothing changes. */
export function reorder(visible: string[], key: string, target: string, after: boolean): string[] | null {
  if (key === target) return null;
  const list = visible.filter((p) => p !== key);
  const at = list.indexOf(target);
  if (at < 0) return null;
  list.splice(at + (after ? 1 : 0), 0, key);
  return list;
}

/**
 * Freeze newly visible folders into `prev` (`dirOrder`): each unseen path is inserted right before the next
 * already-placed visible folder (so a worktree appearing inside a project or right after its home folder keeps that
 * slot instead of sinking to the bottom), or appended at the end when no placed folder follows it. Null if unchanged.
 */
export function pinDirOrder(prev: readonly string[], visible: readonly string[]): string[] | null {
  const have = new Set(prev);
  if (!visible.some((p) => !have.has(p))) return null;
  const seen = new Set<string>();
  const uniqVisible: string[] = [];
  for (const p of visible) {
    if (seen.has(p)) continue;
    seen.add(p);
    uniqVisible.push(p);
  }
  const before = new Map<string, string[]>();
  const tail: string[] = [];
  let nextPlaced: string | null = null;
  for (let i = uniqVisible.length - 1; i >= 0; i--) {
    const p = uniqVisible[i]!;
    if (have.has(p)) {
      nextPlaced = p;
    } else if (nextPlaced !== null) {
      const bucket = before.get(nextPlaced);
      if (bucket) bucket.push(p);
      else before.set(nextPlaced, [p]);
    } else {
      tail.push(p);
    }
  }
  const next: string[] = [];
  for (const p of prev) {
    const ins = before.get(p);
    if (ins) for (let i = ins.length - 1; i >= 0; i--) next.push(ins[i]!);
    next.push(p);
  }
  for (let i = tail.length - 1; i >= 0; i--) next.push(tail[i]!);
  return next;
}

/** The part of the sidebar that follows the server (pins, folder names, hand-set order); folding and width stay on the device. */
export interface SidebarShared {
  pinnedDirs: string[];
  pinnedTabs: string[];
  dirOrder: string[];
  tabOrder: string[];
  dirNames: Record<string, string>;
  groupDir: Record<string, string>;
  /** Sent only when set: older servers reject a sidebar value with fields they do not know */
  projects?: ManualProject[];
  ungrouped?: string[];
  projectNames?: Record<string, string>;
}
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const projectList = (v: unknown): ManualProject[] =>
  Array.isArray(v)
    ? cleanManualProjects(
        v
          .filter((p): p is ManualProject => !!p && typeof p === "object" && typeof p.id === "string" && typeof p.name === "string" && Array.isArray(p.dirs))
          .map((p) => {
            const wd = typeof p.workdir === "string" ? p.workdir.trim() : "";
            return wd ? { id: p.id, name: p.name, dirs: strs(p.dirs), workdir: wd } : { id: p.id, name: p.name, dirs: strs(p.dirs) };
          }),
      )
    : [];
const projectMap = (v: unknown): Record<string, ManualProject[]> =>
  v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).map(([id, list]) => [id, projectList(list)]).filter(([, list]) => list.length > 0))
    : {};
const strMap = (v: unknown): Record<string, string> =>
  v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).filter((e): e is [string, string] => typeof e[1] === "string")) : {};

/**
 * Folders used to start open and be folded here by their `dirKey` ("<serverId>\u0000<path>"); they start folded now and
 * the opened ones are listed instead (`openDirs`). Old folder entries would only hide rows from the previous / next walk.
 */
export function withoutDirKeys(keys: string[]): string[] {
  return keys.filter((k) => !k.includes("\u0000") || k.startsWith("group\u0000") || k.startsWith("branch\u0000") || k.startsWith("project\u0000") || k.startsWith("new\u0000"));
}

export class SidebarState {
  /** Told after the user edits a server's shared part, so it can be uploaded. */
  onEdit: (serverId: string) => void = () => {};

  /** The drawer on a narrow screen. */
  open = $state(false);
  collapsed = $state(read<boolean>(K.sidebar, false));
  /** Right extension dock collapsed into an edge handle (desktop). */
  dockCollapsed = $state(read<boolean>(K.dock, false));
  /** The width the user dragged to, or null: follow `--sidebar-w` (app.css, or an extension theme). See `shownWidth`. */
  width = $state<number | null>(storedWidth(read<unknown>(K.sidebarW, null)));
  /** Folded servers, projects, folder branches and split tabs. Folders are kept apart (`openDirs`): they start folded instead. */
  folded = $state<string[]>(withoutDirKeys(read<string[]>(K.folded, [])));
  /**
   * Folders opened to list their tabs, by `dirKey`. Folders start folded: the tab bar lists the open folder's tabs, so the
   * sidebar stays a list of places and a folder shows its tabs only when the user opens it.
   */
  openDirs = $state<string[]>(read<string[]>(K.openDirs, []));
  /**
   * Folders inside a project folded by hand, by `dirKey`. A project's folders (its branches) start open instead: the
   * project header already folds them all at once, so a second fold on each branch would only hide its tabs twice.
   */
  foldedProjectDirs = $state<string[]>(read<string[]>(K.foldedProjectDirs, []));
  dirOrder = $state<Record<string, string[]>>(read<Record<string, string[]>>(K.dirOrder, {}));
  // Snapshot only paths this device knew before single-folder headers. Later server syncs
  // must not make new folders look old, even if repo discovery is delayed across restarts.
  private readonly savedTreeFolds = read<Record<string, string[]> | null>(K.pendingTreeFolds, null);
  private pendingTreeFolds = this.savedTreeFolds ?? Object.fromEntries(
    Object.entries(this.dirOrder).map(([id, paths]) => [id, strs(paths).filter((p) => !isManualRoot(p))]),
  );
  private treeFoldsSaved = this.savedTreeFolds !== null;

  private saveTreeFolds() {
    write(K.pendingTreeFolds, this.pendingTreeFolds);
    this.treeFoldsSaved = true;
  }

  private saveDirOrder() {
    // Record the old paths before the first order write, including an empty snapshot on a new device.
    if (!this.treeFoldsSaved) this.saveTreeFolds();
    write(K.dirOrder, this.dirOrder);
  }

  /** Only formerly standalone rows used openDirs; existing projects already have their own folds. */
  carryTreeFolds(serverId: string, dirs: readonly DirBlock[], repos: RepoMap) {
    const paths = this.pendingTreeFolds[serverId];
    if (!Array.isArray(paths) || !paths.length || !dirs.length) return;
    const pending = new Set(paths);
    if (!dirs.some((d) => pending.has(d.path) && repos[d.path] !== undefined)) return;
    const folded = new Set(this.foldedProjectDirs);
    const open = new Set(this.openDirs);
    const before = pending.size;
    const over = this.overrides(serverId);
    const separate = new Set(over.ungrouped);
    const unresolved = dirs.some((d) => repos[d.path] === undefined);
    for (const b of projectBlocks(dirs, repos, over)) {
      if (b.kind === "project") {
        for (const d of b.dirs) pending.delete(d.path);
      } else {
        const path = b.dir.path;
        // A pending sibling can still turn a single checkout into an existing Git project.
        if ((unresolved && repos[path] !== null) || !pending.delete(path) || separate.has(path)) continue;
        const key = dirKey(serverId, path);
        if (!open.has(key)) folded.add(key);
      }
    }
    if (pending.size === before) return;
    if (folded.size !== this.foldedProjectDirs.length) {
      this.foldedProjectDirs = [...folded];
      write(K.foldedProjectDirs, this.foldedProjectDirs);
    }
    if (pending.size) this.pendingTreeFolds[serverId] = [...pending];
    else delete this.pendingTreeFolds[serverId];
    this.saveTreeFolds();
  }

  /** Folders pinned per server: they stay listed with no tabs in them. */
  pinned = $state<Record<string, string[]>>(read<Record<string, string[]>>(K.pinnedDirs, {}));
  /** Names given to folders per server, shown in place of the folder's default label. */
  dirNames = $state<Record<string, Record<string, string>>>(read<Record<string, Record<string, string>>>(K.dirNames, {}));
  /** Names given to automatic projects per server (keyed by root), kept apart from folder names so renaming a project does not rename its main checkout row. */
  projectNames = $state<Record<string, Record<string, string>>>(read<Record<string, Record<string, string>>>(K.projectNames, {}));
  /** Tabs pinned per server: they sit at the top of their folder, in their own order. A split tab is pinned as a whole. */
  pinnedTabs = $state<Record<string, string[]>>(read<Record<string, string[]>>(K.pinnedTabs, {}));
  /** Order of the tabs (group / session / terminal ids) set by dragging, per server; ranks tabs within their directory. */
  tabOrder = $state<Record<string, string[]>>(read<Record<string, string[]>>(K.tabOrder, {}));

  /** Projects the user made by hand, per server (they win over the git grouping). */
  projects = $state<Record<string, ManualProject[]>>(projectMap(read<unknown>(K.projects, {})));
  /** Folders taken out of their git repository's project, per server. */
  ungrouped = $state<Record<string, string[]>>(read<Record<string, string[]>>(K.ungrouped, {}));
  /** Servers observed to reject `projectNames` with 400 (older than v0.10.10): omit it on upload and preserve local names on pull. */
  private legacyNoProjectNames = new Set<string>(strs(read<unknown>(K.legacyNoProjectNames, [])));
  /** Servers whose v0.10.9 -> v0.10.10+ migration merged local-only `projectNames` that should be uploaded once. */
  private pendingProjectNamesMigration = new Set<string>();
  /** Servers whose next `sidebar` PUT should ask the server to atomically union `projectNames` (persisted until PUT settles so restarts never drop unconfirmed legacy names). */
  private pendingProjectNamesMerge = new Set<string>(strs(read<unknown>(K.pendingProjectNamesMerge, [])));

  private saveLegacyNoProjectNames() {
    write(K.legacyNoProjectNames, [...this.legacyNoProjectNames]);
  }

  private savePendingProjectNamesMerge() {
    write(K.pendingProjectNamesMerge, [...this.pendingProjectNamesMerge]);
  }

  private markPendingProjectNamesMerge(serverId: string) {
    if (!this.pendingProjectNamesMerge.has(serverId)) {
      this.pendingProjectNamesMerge.add(serverId);
      this.savePendingProjectNamesMerge();
    }
  }

  overrides(serverId: string): ProjectOverrides {
    return { projects: this.projects[serverId] ?? [], ungrouped: this.ungrouped[serverId] ?? [] };
  }

  /** Drop local fold keys for hand-made projects that were removed or dissolved on `serverId`. */
  private dropProjectFoldKeys(serverId: string, prev: readonly ManualProject[], next: readonly ManualProject[]) {
    if (!prev.length) return;
    const nextIds = new Set(next.map((p) => p.id));
    const droppedKeys = new Set<string>();
    for (const p of prev) {
      if (!nextIds.has(p.id)) droppedKeys.add(projectKey(serverId, manualRoot(p.id)));
    }
    if (!droppedKeys.size) return;
    const nextFolded = this.folded.filter((k) => !droppedKeys.has(k));
    if (nextFolded.length !== this.folded.length) {
      this.folded = nextFolded;
      write(K.folded, this.folded);
    }
  }

  /** Keep what `projects.ts` (joinProject, leaveProject, dissolveProject) worked out for a server. */
  setOverrides(serverId: string, o: Required<ProjectOverrides>) {
    const prev = this.projects[serverId] ?? [];
    const next = cleanManualProjects(o.projects);
    this.projects = { ...this.projects, [serverId]: next };
    this.ungrouped = { ...this.ungrouped, [serverId]: [...o.ungrouped] };
    write(K.projects, this.projects);
    write(K.ungrouped, this.ungrouped);
    this.dropProjectFoldKeys(serverId, prev, next);
    this.onEdit(serverId);
  }

  /** Name a hand-made project; blank keeps the old name. */
  renameProject(serverId: string, id: string, name: string) {
    const v = name.trim();
    if (!v) return;
    this.projects = { ...this.projects, [serverId]: (this.projects[serverId] ?? []).map((p) => (p.id === id ? { ...p, name: v } : p)) };
    write(K.projects, this.projects);
    this.onEdit(serverId);
  }

  /** Set (or clear, with null/blank) a hand-made project's main working folder. */
  setProjectWorkdir(serverId: string, id: string, path: string | null) {
    const list = this.projects[serverId] ?? [];
    const cur = list.find((p) => p.id === id);
    if (!cur) return;
    const next = path?.trim() || undefined;
    if ((cur.workdir ?? undefined) === next) return;
    const updated = applyProjectWorkdir({ projects: list, ungrouped: this.ungrouped[serverId] ?? [] }, id, path);
    this.projects = { ...this.projects, [serverId]: [...updated.projects] };
    write(K.projects, this.projects);
    this.onEdit(serverId);
  }

  /** Folder each group is listed under, per server: fixed when first seen so adding or closing panes cannot move the group. */
  groupDir = $state<Record<string, Record<string, string>>>(read<Record<string, Record<string, string>>>(K.groupDir, {}));

  /** The width on screen in px: the user's own, else the theme's. */
  shownWidth(): number {
    return this.width ?? themeWidth();
  }

  /** `save` false while dragging the edge: persist once, at the end. */
  setWidth(px: number, save = true) {
    this.width = clamp(px);
    if (save) write(K.sidebarW, this.width);
  }

  /** Back to the theme's width (double click on the edge): the stored width is forgotten. */
  resetWidth() {
    this.width = null;
    remove(K.sidebarW);
  }

  isCollapsed(): boolean {
    return this.collapsed;
  }

  setCollapsed(v: boolean, save = true) {
    this.collapsed = v;
    if (save) write(K.sidebar, this.collapsed);
  }

  toggleCollapsed() {
    this.setCollapsed(!this.collapsed, true);
  }

  setDockCollapsed(v: boolean, save = true) {
    this.dockCollapsed = v;
    if (save) write(K.dock, this.dockCollapsed);
  }

  toggleDockCollapsed() {
    this.setDockCollapsed(!this.dockCollapsed, true);
  }

  toggleFolded(key: string) {
    this.folded = this.folded.includes(key) ? this.folded.filter((p) => p !== key) : [...this.folded, key];
    write(K.folded, this.folded);
  }

  /** `inProject`: the folder is listed under a project header (it starts open there, see `foldedProjectDirs`). */
  isDirFolded(key: string, inProject = false): boolean {
    return inProject ? this.foldedProjectDirs.includes(key) : !this.openDirs.includes(key);
  }

  toggleDir(key: string, inProject = false) {
    if (inProject) {
      this.foldedProjectDirs = this.foldedProjectDirs.includes(key) ? this.foldedProjectDirs.filter((p) => p !== key) : [...this.foldedProjectDirs, key];
      write(K.foldedProjectDirs, this.foldedProjectDirs);
      return;
    }
    this.openDirs = this.openDirs.includes(key) ? this.openDirs.filter((p) => p !== key) : [...this.openDirs, key];
    write(K.openDirs, this.openDirs);
  }

  /**
   * Fold everything under the servers: projects, split tabs, folders. Servers stay as they are. Only the lists that change
   * are written; true when any did.
   */
  collapseAll(t: SidebarFoldTargets): boolean {
    let changed = false;
    const addTo = (cur: string[], keys: readonly string[]) => {
      const add = keys.filter((k, i) => !cur.includes(k) && keys.indexOf(k) === i);
      return add.length ? [...cur, ...add] : null;
    };
    const nf = addTo(this.folded, [...t.projects, ...t.groups]);
    if (nf) { this.folded = nf; write(K.folded, nf); changed = true; }
    const od = this.openDirs.filter((k) => !t.standaloneDirs.includes(k));
    if (od.length !== this.openDirs.length) { this.openDirs = od; write(K.openDirs, od); changed = true; }
    const np = addTo(this.foldedProjectDirs, t.projectDirs);
    if (np) { this.foldedProjectDirs = np; write(K.foldedProjectDirs, np); changed = true; }
    return changed;
  }

  /** Unfold servers, projects, split tabs and folders. Only the lists that change are written; true when any did. */
  expandAll(t: SidebarFoldTargets): boolean {
    let changed = false;
    const drop = new Set([...t.servers, ...t.projects, ...t.groups]);
    const nf = this.folded.filter((k) => !drop.has(k));
    if (nf.length !== this.folded.length) { this.folded = nf; write(K.folded, nf); changed = true; }
    const add = t.standaloneDirs.filter((k, i) => !this.openDirs.includes(k) && t.standaloneDirs.indexOf(k) === i);
    if (add.length) { this.openDirs = [...this.openDirs, ...add]; write(K.openDirs, this.openDirs); changed = true; }
    const np = this.foldedProjectDirs.filter((k) => !t.projectDirs.includes(k));
    if (np.length !== this.foldedProjectDirs.length) { this.foldedProjectDirs = np; write(K.foldedProjectDirs, np); changed = true; }
    return changed;
  }

  /** Explicit navigation can uncover the already-selected row without changing its identity. */
  revealTick = $state(0);

  /**
   * Unfold the one node that holds `key` (a server's id or a project's key), so the row it stands for can be seen when
   * something opens in it. Folders are left as they are: the open folder's row is marked, and the tab bar lists its tabs.
   */
  reveal(key: string) {
    if (!this.folded.includes(key)) return;
    this.revealTick++;
    this.folded = this.folded.filter((p) => p !== key);
    write(K.folded, this.folded);
  }

  isPinned(serverId: string, path: string): boolean {
    return (this.pinned[serverId] ?? []).includes(path);
  }

  togglePinned(serverId: string, path: string) {
    const list = this.pinned[serverId] ?? [];
    this.pinned = { ...this.pinned, [serverId]: list.includes(path) ? list.filter((p) => p !== path) : [...list, path] };
    write(K.pinnedDirs, this.pinned);
    this.onEdit(serverId);
  }

  dirName(serverId: string, path: string): string | undefined {
    return this.dirNames[serverId]?.[path];
  }

  /** Name a folder; a blank name goes back to the default label. */
  setDirName(serverId: string, path: string, name: string) {
    const { [path]: _, ...rest } = this.dirNames[serverId] ?? {};
    const next = name.trim() ? { ...rest, [path]: name.trim() } : rest;
    this.dirNames = { ...this.dirNames, [serverId]: next };
    write(K.dirNames, this.dirNames);
    this.onEdit(serverId);
  }

  projectName(serverId: string, root: string): string | undefined {
    const map = Object.hasOwn(this.projectNames, serverId) ? this.projectNames[serverId] : undefined;
    return map && Object.hasOwn(map, root) ? map[root] : undefined;
  }

  /** Name an automatic project; a blank name goes back to the repository's default label. */
  setProjectName(serverId: string, root: string, name: string) {
    const trimmed = name.trim();
    const cur = Object.hasOwn(this.projectNames, serverId) ? this.projectNames[serverId]! : {};
    const prev = Object.hasOwn(cur, root) ? cur[root] : undefined;
    if ((trimmed || undefined) === prev) return;
    const { [root]: _, ...rest } = cur;
    const next = trimmed ? { ...rest, [root]: trimmed } : rest;
    if (Object.keys(next).length) this.projectNames = { ...this.projectNames, [serverId]: next };
    else {
      const { [serverId]: __, ...allRest } = this.projectNames;
      this.projectNames = allRest;
    }
    write(K.projectNames, this.projectNames);
    // On a legacy v0.10.9 server `shared()` omits `projectNames`, so calling `onEdit` would only upload a stale
    // sidebar blob under a fresh timestamp and risk clobbering another device's manual projects.
    if (!this.legacyNoProjectNames.has(serverId)) this.onEdit(serverId);
  }

  isTabPinned(serverId: string, id: string): boolean {
    return (this.pinnedTabs[serverId] ?? []).includes(id);
  }

  toggleTabPinned(serverId: string, id: string) {
    const list = this.pinnedTabs[serverId] ?? [];
    this.pinnedTabs = { ...this.pinnedTabs, [serverId]: list.includes(id) ? list.filter((p) => p !== id) : [...list, id] };
    write(K.pinnedTabs, this.pinnedTabs);
    this.onEdit(serverId);
  }

  private dropFromList(map: Record<string, string[]>, serverId: string, id: string): Record<string, string[]> | null {
    const list = map[serverId];
    if (!list?.includes(id)) return null;
    const next = list.filter((p) => p !== id);
    if (next.length) return { ...map, [serverId]: next };
    const { [serverId]: _, ...rest } = map;
    return rest;
  }

  /** True when `id` currently appears in any shared tab state (`pinnedTabs`, `tabOrder`, or `groupDir`) for `serverId`. */
  hasSharedTab(serverId: string, id: string): boolean {
    if (!serverId || !id) return false;
    return (
      (this.pinnedTabs[serverId]?.includes(id) ?? false) ||
      (this.tabOrder[serverId]?.includes(id) ?? false) ||
      Object.hasOwn(this.groupDir[serverId] ?? {}, id)
    );
  }

  /** Unpin a tab if it is pinned (e.g. when a session is closed, so resuming it later does not auto-pin it). Pass `silent` when reacting to a remote server event so passive observers never re-upload stale sidebar blobs. Returns whether shared state changed. */
  unpinTab(serverId: string, id: string, silent = false): boolean {
    if (!serverId || !id) return false;
    const next = this.dropFromList(this.pinnedTabs, serverId, id);
    if (!next) return false;
    this.pinnedTabs = next;
    write(K.pinnedTabs, this.pinnedTabs);
    if (!silent) this.onEdit(serverId);
    return true;
  }

  /**
   * Swap a tab id for its replacement (e.g. `/clear` replacing a solo session): preserves pinned status at the same
   * index and slot in `tabOrder` (from the directory's visible order when given, else the stored `tabOrder`), emitting
   * at most one shared-sidebar sync.
   */
  replaceTab(serverId: string, fromId: string, toId: string, dirTabIds?: readonly string[]): boolean {
    if (!serverId || !fromId || !toId || fromId === toId) return false;
    let sharedChanged = false;
    const pinned = this.pinnedTabs[serverId];
    if (pinned?.includes(fromId)) {
      const at = pinned.indexOf(fromId);
      const next = pinned.filter((x) => x !== fromId && x !== toId);
      const idx = pinned.slice(0, at).filter((x) => x !== toId).length;
      next.splice(idx, 0, toId);
      this.pinnedTabs = { ...this.pinnedTabs, [serverId]: next };
      write(K.pinnedTabs, this.pinnedTabs);
      sharedChanged = true;
    }
    const prevOrder = this.tabOrder[serverId] ?? [];
    if (dirTabIds?.includes(fromId)) {
      const at = dirTabIds.indexOf(fromId);
      const list = dirTabIds.filter((x) => x !== fromId && x !== toId);
      const idx = dirTabIds.slice(0, at).filter((x) => x !== toId).length;
      list.splice(idx, 0, toId);
      const listSet = new Set(list);
      const rest = prevOrder.filter((x) => x !== fromId && !listSet.has(x));
      this.tabOrder = { ...this.tabOrder, [serverId]: [...rest, ...list] };
      write(K.tabOrder, this.tabOrder);
      sharedChanged = true;
    } else if (prevOrder.includes(fromId)) {
      const at = prevOrder.indexOf(fromId);
      const next = prevOrder.filter((x) => x !== fromId && x !== toId);
      const idx = prevOrder.slice(0, at).filter((x) => x !== toId).length;
      next.splice(idx, 0, toId);
      this.tabOrder = { ...this.tabOrder, [serverId]: next };
      write(K.tabOrder, this.tabOrder);
      sharedChanged = true;
    }
    if (sharedChanged) this.onEdit(serverId);
    return sharedChanged;
  }

  /** Drop pinned tab ids that are no longer among the server's active sessions, groups, or terminals. */
  prunePinnedTabs(serverId: string, activeIds: ReadonlySet<string>, silent = false) {
    if (!serverId) return;
    const list = this.pinnedTabs[serverId];
    if (!list?.length) return;
    const next = list.filter((id) => activeIds.has(id));
    if (next.length === list.length) return;
    if (next.length) this.pinnedTabs = { ...this.pinnedTabs, [serverId]: next };
    else {
      const { [serverId]: _, ...rest } = this.pinnedTabs;
      this.pinnedTabs = rest;
    }
    write(K.pinnedTabs, this.pinnedTabs);
    if (!silent) this.onEdit(serverId);
  }

  /** Forget a permanently removed tab (deleted session, closed terminal, or dissolved group) from sidebar state. Pass `silent` when reacting to a remote server event. Returns whether shared state changed. */
  forgetTab(serverId: string, id: string, silent = false): boolean {
    if (!serverId || !id) return false;
    let sharedChanged = false;
    const nextPinned = this.dropFromList(this.pinnedTabs, serverId, id);
    if (nextPinned) {
      this.pinnedTabs = nextPinned;
      write(K.pinnedTabs, this.pinnedTabs);
      sharedChanged = true;
    }
    const nextOrder = this.dropFromList(this.tabOrder, serverId, id);
    if (nextOrder) {
      this.tabOrder = nextOrder;
      write(K.tabOrder, this.tabOrder);
      sharedChanged = true;
    }
    const gdir = this.groupDir[serverId];
    if (gdir && Object.hasOwn(gdir, id)) {
      const { [id]: _, ...rest } = gdir;
      if (Object.keys(rest).length) this.groupDir = { ...this.groupDir, [serverId]: rest };
      else {
        const { [serverId]: __, ...allRest } = this.groupDir;
        this.groupDir = allRest;
      }
      write(K.groupDir, this.groupDir);
      sharedChanged = true;
    }
    const gkey = `group\u0000${id}`;
    if (this.folded.includes(gkey)) {
      this.folded = this.folded.filter((p) => p !== gkey);
      write(K.folded, this.folded);
    }
    if (sharedChanged && !silent) this.onEdit(serverId);
    return sharedChanged;
  }

  /** Put directory `path` before/after `target` within `visible` (the directories as listed now) and remember it. */
  moveDir(serverId: string, visible: string[], path: string, target: string, after: boolean) {
    const list = reorder(visible, path, target, after);
    if (list) this.setDirOrder(serverId, list);
  }

  /** Remember a new order for the currently visible directories, keeping hidden/closed ones in their existing slots. */
  setDirOrder(serverId: string, list: string[]) {
    const uniq = list.filter((x, i, a) => a.indexOf(x) === i);
    const prev = (this.dirOrder[serverId] ?? []).filter((x, i, a) => a.indexOf(x) === i);
    const merged = pinDirOrder(prev, uniq) ?? [...prev];
    const listSet = new Set(uniq);
    const slots: number[] = [];
    for (let i = 0; i < merged.length; i++) {
      if (listSet.has(merged[i]!)) slots.push(i);
    }
    const next = [...merged];
    for (let k = 0; k < slots.length && k < uniq.length; k++) next[slots[k]!] = uniq[k]!;
    this.dirOrder = { ...this.dirOrder, [serverId]: next };
    this.saveDirOrder();
    this.onEdit(serverId);
  }

  /** Put tab `id` before/after `target` among the tabs of one directory (`visible`, as listed now) and remember it. */
  moveTab(serverId: string, visible: string[], id: string, target: string, after: boolean) {
    const list = reorder(visible, id, target, after);
    if (!list) return;
    const rest = (this.tabOrder[serverId] ?? []).filter((x) => !list.includes(x));
    this.tabOrder = { ...this.tabOrder, [serverId]: [...rest, ...list] };
    write(K.tabOrder, this.tabOrder);
    this.onEdit(serverId);
  }

  /**
   * Freeze what is listed now locally: directories and tabs not placed yet are inserted/appended in their current order,
   * so closing, grouping or searching later can never make them jump. Already placed entries (even gone ones) keep their
   * rank. Passive observation MUST NOT emit `onEdit` — otherwise a device observing a new session/worktree would upload
   * its whole `sidebar` blob and overwrite another device's manual project edits under LWW.
   */
  pin(serverId: string, dirs: string[], tabs: string[], groups: Record<string, string> = {}, blocks: readonly SidebarBlock[] = []) {
    const g = this.groupDir[serverId] ?? {};
    const changed = Object.entries(groups).filter(([id, cwd]) => g[id] !== cwd);
    if (changed.length) {
      this.groupDir = { ...this.groupDir, [serverId]: { ...g, ...Object.fromEntries(changed) } };
      write(K.groupDir, this.groupDir);
    }
    // sets, not `includes` per entry: this runs on every list change, with the whole session list as `tabs`
    const placed = pinDirOrder(this.dirOrder[serverId] ?? [], dirs);
    const nextDirs = placeProjects(placed ?? this.dirOrder[serverId] ?? [], blocks) ?? placed;
    if (nextDirs) {
      this.dirOrder = { ...this.dirOrder, [serverId]: nextDirs };
      this.saveDirOrder();
    }
    const t = this.tabOrder[serverId] ?? [];
    const haveTabs = new Set(t);
    const newTabs = tabs.filter((x) => !haveTabs.has(x));
    if (newTabs.length) {
      this.tabOrder = { ...this.tabOrder, [serverId]: [...t, ...newTabs] };
      write(K.tabOrder, this.tabOrder);
    }
  }

  /** Remember `list` (the tabs of one directory, in order) as placed by hand. */
  placeTabs(serverId: string, list: string[]) {
    const rest = (this.tabOrder[serverId] ?? []).filter((x) => !list.includes(x));
    this.tabOrder = { ...this.tabOrder, [serverId]: [...rest, ...list] };
    write(K.tabOrder, this.tabOrder);
    this.onEdit(serverId);
  }

  /** This device's shared part for a server; `undefined` on first contact when empty (pass `includeEmpty = true` when pushing an intentional clear over an existing server record). */
  shared(serverId: string, includeEmpty = false): SidebarShared | undefined {
    const o: SidebarShared = {
      pinnedDirs: this.pinned[serverId] ?? [],
      pinnedTabs: this.pinnedTabs[serverId] ?? [],
      dirOrder: this.dirOrder[serverId] ?? [],
      tabOrder: this.tabOrder[serverId] ?? [],
      dirNames: this.dirNames[serverId] ?? {},
      groupDir: this.groupDir[serverId] ?? {},
    };
    const projects = this.projects[serverId] ?? [];
    const ungrouped = this.ungrouped[serverId] ?? [];
    const projectNames =
      !this.legacyNoProjectNames.has(serverId) && Object.hasOwn(this.projectNames, serverId)
        ? this.projectNames[serverId]!
        : {};
    if (projects.length) o.projects = projects;
    if (ungrouped.length) o.ungrouped = ungrouped;
    if (Object.keys(projectNames).length) o.projectNames = projectNames;
    if (includeEmpty) return o;
    const empty = !o.pinnedDirs.length && !o.pinnedTabs.length && !o.dirOrder.length && !o.tabOrder.length && !Object.keys(o.dirNames).length && !Object.keys(o.groupDir).length && !projects.length && !ungrouped.length && !Object.keys(projectNames).length;
    return empty ? undefined : o;
  }

  /**
   * Compatibility fallback for older servers (e.g. v0.10.9) that reject unknown `projectNames` with 400:
   * return a payload without `projectNames` for retry. Call `markLegacyNoProjectNames(serverId)` only after
   * the retry actually succeeds so unrelated 400s never poison this server's capability flag.
   */
  fallbackShared(_serverId: string, value: unknown, err?: unknown): SidebarShared | undefined {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const rec = value as Record<string, unknown>;
    if (!Object.hasOwn(rec, "projectNames")) return undefined;
    if (err !== undefined) {
      const parts: string[] = [];
      if (err instanceof Error && err.message) parts.push(err.message);
      if (err && typeof err === "object") {
        const o = err as Record<string, unknown>;
        if (typeof o.message === "string") parts.push(o.message);
        if (typeof o.detail === "string") parts.push(o.detail);
        if (typeof o.code === "string") parts.push(o.code);
      }
      const msg = parts.join(" ").toLowerCase();
      if (
        !msg.includes("projectnames") &&
        !msg.includes("unknown field") &&
        !msg.includes("additional properties") &&
        !msg.includes("unknown property")
      ) {
        return undefined;
      }
    }
    const { projectNames: _, ...rest } = rec;
    return rest as unknown as SidebarShared;
  }

  /** Persist that `serverId` lacks `projectNames` support (called only after the fallback retry succeeds). */
  markLegacyNoProjectNames(serverId: string): void {
    if (!this.legacyNoProjectNames.has(serverId)) {
      this.legacyNoProjectNames.add(serverId);
      this.saveLegacyNoProjectNames();
    }
  }

  /** True while `serverId` is still marked as a legacy v0.10.9 server without `projectNames` support. */
  isLegacyNoProjectNames(serverId: string): boolean {
    return this.legacyNoProjectNames.has(serverId);
  }

  /** Clear the legacy flag once a server upgrades and can accept `projectNames` again. Returns true if it was cleared. */
  clearLegacyNoProjectNames(serverId: string): boolean {
    if (!this.legacyNoProjectNames.delete(serverId)) return false;
    this.saveLegacyNoProjectNames();
    if (this.hasProjectNames(serverId)) this.markPendingProjectNamesMerge(serverId);
    return true;
  }

  /** True when this device holds at least one locally stored git project name for `serverId`. */
  hasProjectNames(serverId: string): boolean {
    return Object.keys(this.projectNames[serverId] ?? {}).length > 0;
  }

  /** True while the next sidebar PUT for `serverId` should request atomic server-side `projectNames` merge. */
  wantsProjectNamesMerge(serverId: string): boolean {
    return this.pendingProjectNamesMerge.has(serverId);
  }

  /** Clear the persisted atomic merge flag once the migration PUT settles (or a remote snapshot already holds every local key). */
  clearProjectNamesMerge(serverId: string): void {
    if (this.pendingProjectNamesMerge.delete(serverId)) this.savePendingProjectNamesMerge();
  }

  /**
   * Called before a dirty offline edit (or post-migration re-edit) pushes onto an upgraded (>= v0.10.10) server:
   * ONLY merges remote `projectNames` during an active legacy migration (`wasLegacy` or `pendingProjectNamesMerge`),
   * never during normal upgraded-client edits. When `sentValue` is provided (folding a server-merged PUT response into
   * a newer local re-edit), only keys newly added by the server (absent from `sentValue`) are merged so a key deleted
   * locally while the PUT was in flight is never revived.
   */
  mergeLegacyProjectNamesBeforePush(serverId: string, remoteValue: unknown, sentValue?: unknown): void {
    const wasLegacy = this.legacyNoProjectNames.delete(serverId);
    if (wasLegacy) {
      this.saveLegacyNoProjectNames();
      if (this.hasProjectNames(serverId)) this.markPendingProjectNamesMerge(serverId);
    }
    if (!wasLegacy && !this.pendingProjectNamesMerge.has(serverId)) return;
    const o = (remoteValue && typeof remoteValue === "object" ? remoteValue : {}) as Record<string, unknown>;
    if (o.projectNames === undefined) return;
    const remoteNames = strMap(o.projectNames);
    const localNames = Object.hasOwn(this.projectNames, serverId) ? this.projectNames[serverId]! : {};
    let merged: Record<string, string>;
    if (sentValue !== undefined) {
      // 3-way merge (`base = sentNames`, `ours = localNames`, `theirs = remoteNames`):
      // keys touched locally since `sent` keep the local edit (including deletions); untouched keys adopt the server's
      // authoritative value (both newly added keys and newer same-key values preserved by the server).
      const sentObj = (sentValue && typeof sentValue === "object" ? sentValue : {}) as Record<string, unknown>;
      const sentNames = strMap(sentObj.projectNames);
      const keys = new Set([...Object.keys(sentNames), ...Object.keys(localNames), ...Object.keys(remoteNames)]);
      merged = {};
      for (const k of keys) {
        const val =
          localNames[k] !== sentNames[k]
            ? localNames[k]
            : Object.hasOwn(remoteNames, k)
              ? remoteNames[k]
              : localNames[k];
        if (val !== undefined) merged[k] = val;
      }
    } else {
      merged = wasLegacy ? { ...localNames, ...remoteNames } : { ...remoteNames, ...localNames };
    }
    if (Object.keys(merged).length) {
      this.projectNames = { ...this.projectNames, [serverId]: merged };
    } else {
      const { [serverId]: _, ...rest } = this.projectNames;
      this.projectNames = rest;
    }
    write(K.projectNames, this.projectNames);
  }

  /**
   * Called when `applyRemote` matches our local value byte-for-byte OR when a rejected migration PUT returns a newer
   * remote snapshot while a re-edit is pending: clears `pendingProjectNamesMerge` once the server already holds all
   * unmigrated keys (`sentValue`'s `projectNames` when provided, otherwise current local `projectNames`).
   */
  confirmRemoteProjectNames(serverId: string, remoteValue: unknown, sentValue?: unknown): void {
    if (!this.pendingProjectNamesMerge.has(serverId)) return;
    const o = (remoteValue && typeof remoteValue === "object" ? remoteValue : {}) as Record<string, unknown>;
    if (o.projectNames === undefined) return;
    const remoteNames = strMap(o.projectNames);
    const requiredNames =
      sentValue !== undefined
        ? strMap(((sentValue && typeof sentValue === "object" ? sentValue : {}) as Record<string, unknown>).projectNames)
        : Object.hasOwn(this.projectNames, serverId)
          ? this.projectNames[serverId]!
          : {};
    if (Object.keys(requiredNames).every((k) => Object.hasOwn(remoteNames, k))) {
      this.clearProjectNamesMerge(serverId);
    }
  }

  /** Consume and return whether `applyShared` preserved local-only legacy `projectNames` that should be pushed once. */
  consumeProjectNamesMigration(serverId: string): boolean {
    return this.pendingProjectNamesMigration.delete(serverId);
  }

  /** Show what the server holds for `serverId`, and keep it on this device. */
  applyShared(serverId: string, v: unknown) {
    const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
    this.pinned = { ...this.pinned, [serverId]: strs(o.pinnedDirs) };
    this.pinnedTabs = { ...this.pinnedTabs, [serverId]: strs(o.pinnedTabs) };
    this.dirOrder = { ...this.dirOrder, [serverId]: strs(o.dirOrder) };
    this.tabOrder = { ...this.tabOrder, [serverId]: strs(o.tabOrder) };
    this.dirNames = { ...this.dirNames, [serverId]: strMap(o.dirNames) };
    const wasLegacy = this.legacyNoProjectNames.has(serverId);
    const migrating = wasLegacy || this.pendingProjectNamesMerge.has(serverId);
    const hasRemoteProjectNames = o.projectNames !== undefined;
    if (hasRemoteProjectNames && wasLegacy) {
      this.legacyNoProjectNames.delete(serverId);
      this.saveLegacyNoProjectNames();
    }
    if (hasRemoteProjectNames || !wasLegacy) {
      const remoteNames = strMap(o.projectNames);
      // While migrating off a legacy v0.10.9 server (including when a newer SSE arrives before our scheduled migration
      // PUT fires), apply remote sidebar fields cleanly while preserving local-only `projectNames` keys and re-arming upload.
      const localNames = migrating && Object.hasOwn(this.projectNames, serverId) ? this.projectNames[serverId]! : {};
      const nextProjectNames = migrating ? { ...localNames, ...remoteNames } : remoteNames;
      if (migrating) {
        const hasMissingLocal = Object.keys(localNames).some((k) => !Object.hasOwn(remoteNames, k));
        if (hasMissingLocal) {
          this.pendingProjectNamesMigration.add(serverId);
          this.markPendingProjectNamesMerge(serverId);
        } else if (hasRemoteProjectNames) {
          // Every local migration key is already present on the server: migration is complete so future deletes propagate normally.
          this.clearProjectNamesMerge(serverId);
        }
      }
      if (Object.keys(nextProjectNames).length) this.projectNames = { ...this.projectNames, [serverId]: nextProjectNames };
      else {
        const { [serverId]: _, ...rest } = this.projectNames;
        this.projectNames = rest;
      }
    }
    this.groupDir = { ...this.groupDir, [serverId]: strMap(o.groupDir) };
    const prevProjects = this.projects[serverId] ?? [];
    const nextProjects = projectList(o.projects);
    this.projects = { ...this.projects, [serverId]: nextProjects };
    this.ungrouped = { ...this.ungrouped, [serverId]: strs(o.ungrouped) };
    write(K.projects, this.projects);
    write(K.ungrouped, this.ungrouped);
    this.dropProjectFoldKeys(serverId, prevProjects, nextProjects);
    write(K.pinnedDirs, this.pinned);
    write(K.pinnedTabs, this.pinnedTabs);
    this.saveDirOrder();
    write(K.tabOrder, this.tabOrder);
    write(K.dirNames, this.dirNames);
    write(K.projectNames, this.projectNames);
    write(K.groupDir, this.groupDir);
  }

  /** Drop every persisted sidebar entry belonging to a removed server so stale keys do not accumulate. */
  forgetServer(serverId: string) {
    if (!serverId) return;
    this.pendingProjectNamesMigration.delete(serverId);
    this.clearProjectNamesMerge(serverId);
    if (this.legacyNoProjectNames.delete(serverId)) this.saveLegacyNoProjectNames();
    const prefix = `${serverId}\u0000`;
    const projPrefix = `project\u0000${serverId}\u0000`;
    const dropFromRecord = <T>(rec: Record<string, T>): [Record<string, T>, boolean] => {
      if (!Object.hasOwn(rec, serverId)) return [rec, false];
      const next = { ...rec };
      delete next[serverId];
      return [next, true];
    };

    const nextFolded = this.folded.filter((k) => k !== serverId && !k.startsWith(projPrefix) && !k.startsWith(`branch\u0000${prefix}`) && !k.startsWith(prefix));
    if (nextFolded.length !== this.folded.length) { this.folded = nextFolded; write(K.folded, this.folded); }
    const nextOpenDirs = this.openDirs.filter((k) => !k.startsWith(prefix));
    if (nextOpenDirs.length !== this.openDirs.length) { this.openDirs = nextOpenDirs; write(K.openDirs, this.openDirs); }
    const nextFoldedProj = this.foldedProjectDirs.filter((k) => !k.startsWith(prefix));
    if (nextFoldedProj.length !== this.foldedProjectDirs.length) { this.foldedProjectDirs = nextFoldedProj; write(K.foldedProjectDirs, this.foldedProjectDirs); }

    if (Object.hasOwn(this.pendingTreeFolds, serverId)) {
      delete this.pendingTreeFolds[serverId];
      this.saveTreeFolds();
    }
    const [dirOrder, cDirOrder] = dropFromRecord(this.dirOrder);
    if (cDirOrder) { this.dirOrder = dirOrder; this.saveDirOrder(); }
    const [pinned, cPinned] = dropFromRecord(this.pinned);
    if (cPinned) { this.pinned = pinned; write(K.pinnedDirs, this.pinned); }
    const [dirNames, cDirNames] = dropFromRecord(this.dirNames);
    if (cDirNames) { this.dirNames = dirNames; write(K.dirNames, this.dirNames); }
    const [projectNames, cProjectNames] = dropFromRecord(this.projectNames);
    if (cProjectNames) { this.projectNames = projectNames; write(K.projectNames, this.projectNames); }
    const [pinnedTabs, cPinnedTabs] = dropFromRecord(this.pinnedTabs);
    if (cPinnedTabs) { this.pinnedTabs = pinnedTabs; write(K.pinnedTabs, this.pinnedTabs); }
    const [tabOrder, cTabOrder] = dropFromRecord(this.tabOrder);
    if (cTabOrder) { this.tabOrder = tabOrder; write(K.tabOrder, this.tabOrder); }
    const [projects, cProjects] = dropFromRecord(this.projects);
    if (cProjects) { this.projects = projects; write(K.projects, this.projects); }
    const [ungrouped, cUngrouped] = dropFromRecord(this.ungrouped);
    if (cUngrouped) { this.ungrouped = ungrouped; write(K.ungrouped, this.ungrouped); }
    const [groupDir, cGroupDir] = dropFromRecord(this.groupDir);
    if (cGroupDir) { this.groupDir = groupDir; write(K.groupDir, this.groupDir); }
  }
}
