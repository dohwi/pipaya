import { searchMessages } from "./action-palettes";
import { lastCode, remember, usage } from "./shortcut-tools";
import { copyText } from "./clipboard";
import { followUps } from "./composer/follow-ups.svelte";
import { followUpKeypad, sentPrompts } from "./composer/input-keys";
import { popOutTab } from "./session-window-menu";
import { tick } from "svelte";
import { errorText } from "./api";
import { cliValue } from "./acp-auto";
import { app } from "./store.svelte";
import { workspaceViewer } from "./workspace-viewer.svelte";
import { isDesktopTauri, isTauri } from "./tauri";
import { findChat, runCommand, showRecentChats, showWorkStatus } from "./commands";
import { chooseGroupLayout } from "./layout-picker";
import { paneToward, swap, type Edge } from "./layout";
import { connectionState, orderServers, unreachable } from "./sidebar-model";
import { attentionTarget, stepRailTarget, stepRowTarget, stepWorkspaceTarget, type StepTarget } from "./step-session";
import { adjacentPane, stepFrom, tabPanes } from "./nav";
import { appTakesKey } from "./terminal";
import {
  isAltNavImeBypass,
  isNavAction,
  isStepAction,
  isNavShortcutEvent,
  navChain,
} from "./nav-focus";
import {
  BackTrail,
  browserNavKeyDirection,
  MouseNavController,
  mouseNavDirection,
  type NavDirection,
  type Page,
} from "./back-trail";
import {
  ACTIONS, formatCombo, isActionId, actionFor,
  bindingsOutsidePane,
  buildCombo,
  escapeShouldStop,
  escapeShouldUnzoom,
  hasLongerBinding,
  isBareCombo,
  isFollowUp,
  type FollowUpId,
  isMac,
  inLongerShortcut,
  keyName,
  macCloseWindowKey,
  MAX_KEYS,
  nextChord,
  OVERLAY_SELECTOR,
  PANE_NAV_ACTIONS,
  RENAME_KEY,
  type ShortcutScope,
  renameShouldFallThrough,
  splitCombo,
  tabComboYieldsFocus,
  yieldsToNativeTextEdit,
  type ActionId,
} from "./keys";
import { handleBack, hasBackLayer, topLayer } from "./dialog";
import { renameNow } from "./rename-places";
import { chord } from "./chord.svelte";
import { fileKeyTarget } from "./focus-guard";
import { extensions } from "./extensions/host.svelte";
import { composing, releasedByKeyUp, type ShortcutUpReason } from "./extensions/shortcuts";
import { voice, voiceKeyPress } from "./voice.svelte";
import { takesTier, tierChoices } from "./service-tier";
import { availableThinkingLevels, createSerialQueue, startingThinkingLevel } from "./thinking";
import { t, msg } from "./i18n";
import { paneInput, releaseSidebarFocus } from "./focus-rescue";
import { isTouch } from "./format";
import { viewport } from "./viewport.svelte";


const modelCycles = createSerialQueue();
// Capture the target at keydown, but read its latest choice only after previous saves finish.
function enqueueModelCycle(task: (id: string | null) => Promise<void>) {
  const id = app.focusedSessionId;
  const link = app.link;
  return modelCycles(async () => {
    if (app.link !== link || (id ? !app.session(id) : app.focusedSessionId !== null)) return;
    await task(id);
  });
}

/** Step to the next entry (wrapping), or the first entry when `current` is not in the list. */
function next<T>(
  list: readonly T[],
  current: (x: T) => boolean,
): T | undefined {
  const i = list.findIndex(current);
  return list[(i + 1) % list.length];
}

function cycleModel(direction = 1) {
  return enqueueModelCycle(async (id) => {
    // Only the starred models, in the order they were starred
    const starred = app.favModelList.filter((m) => m.configured && m.available !== false);
    const openPicker = { label: t("모델 선택"), run: () => { app.modelPickerTick++; } };
    if (!starred.length)
      return void app.toast(
        t("즐겨찾기한 모델이 없습니다. 모델 선택창에서 별표를 눌러 추가하세요"),
        "error",
        undefined,
        openPicker,
      );
    const e = app.effectiveOf(id);
    // a chat on an account's model is on that model's "any account" star too
    const cur = starred.findIndex(
      (x) => x.provider === e.provider && (x.id === e.model || (!!x.acpAuto && !!e.model && cliValue(x.id) === cliValue(e.model))),
    );
    if (starred.length === 1 && cur === 0)
      return void app.toast(t("바꿀 다른 즐겨찾기 모델이 없습니다"), "error", undefined, openPicker);
    const m = starred[((cur < 0 && direction < 0 ? 0 : cur) + direction + starred.length) % starred.length];
    if (!m) return;
    // A model and its starting strength travel together (like the model picker): the target's own default, else "medium",
    // clamped to a strength the target actually supports.
    const lvl = startingThinkingLevel(m);
    await app.chooseChatModel({ provider: m.provider, model: m.id, ...(lvl ? { thinkingLevel: lvl } : {}) }, id);
  });
}

function cycleThinking() {
  return enqueueModelCycle(async (id) => {
    const model = app.effectiveModelOf(id);
    if (!model?.reasoning)
      return void app.toast(t("이 모델은 추론 강도를 지원하지 않습니다"), "error", id);
    // Only the strengths this model accepts.
    const own = availableThinkingLevels(model);
    if (own.length < 2) return;
    const level = app.effectiveOf(id).thinkingLevel;
    const l = next(own, (x) => x === level);
    if (l) await app.chooseChatModel({ thinkingLevel: l }, id);
  });
}

function cycleSpeed() {
  return enqueueModelCycle(async (id) => {
    const model = app.effectiveModelOf(id);
    if (!model || model.imageGeneration || !takesTier(model))
      return void app.toast(t("이 모델은 응답 속도 변경을 지원하지 않습니다"), "error", id);
    let tiers = model.serviceTiers;
    if (!tiers?.length) {
      const link = app.link;
      if (!link) return;
      const result = await link.api.catalogTiers(model.tierCatalogId ?? model.id).catch(() => null);
      if (app.link !== link || (id ? !app.session(id) : app.focusedSessionId !== null)) return;
      const current = app.effectiveModelOf(id);
      if (current?.provider !== model.provider || current.id !== model.id) return;
      if (!result) return void app.toast(t("지원하는 응답 속도를 불러오지 못했습니다"), "error", id);
      tiers = result.tiers;
    }
    const speed = app.effectiveOf(id).serviceTier ?? null;
    const serviceTier = next([null, ...tierChoices(tiers)], (x) => x === speed);
    if (serviceTier !== undefined) await app.chooseChatModel({ serviceTier }, id);
  });
}

/** Every server as the sidebar lists it, for stepping across them. */
function stepBands() {
  return orderServers(
    app.servers.map((s) => {
      const link = app.links[s.id];
      const regularDirs = app.dirsByServer[s.id] ?? [];
      const regularBlocks = app.blocksByServer[s.id] ?? [];
      const sched = app.scheduledDirByServer[s.id] ?? null;
      return {
        id: s.id,
        local: s.local,
        state: link ? connectionState(link.net) : ("checking" as const),
        dirs: sched ? [...regularDirs, sched] : regularDirs,
        blocks: sched ? [...regularBlocks, { kind: "dir" as const, dir: sched }] : regularBlocks,
      };
    }),
  ).map((b) => ({ id: b.id, dirs: b.dirs, blocks: b.blocks, hidden: unreachable(b.state) }));
}

/** Focus pane `id` of the open server. A zoomed pane covers its neighbours: it shrinks back so the new one is seen. */
function focusPane(id: string) {
  if (app.zoomId && app.zoomId !== id) app.zoomId = null;
  void app.openSession(id);
}

/**
 * Go where a step landed. A folded project row (`project`) opens the whole project in the tab bar like a click on its
 * header; a folder row (`dir`) opens like a click on it, on the tab last used there; a tab row opens that pane. Nothing
 * to go to says so, instead of a key that seems dead.
 */
function goTo(to: StepTarget | null, none: string) {
  if (!to) return void app.toast(none, "info");
  if (to.project !== undefined) {
    if (to.server === app.serverId && app.tabProject?.serverId === to.server && app.tabProject.root === to.project && app.activeTab && !app.graphOpen) {
      return void app.toast(none, "info");
    }
    if (to.server === app.serverId) app.zoomId = null;
    return app.openProject(to.server, to.project);
  }
  if (to.dir !== undefined) {
    if (to.clearProject) {
      if (to.server === app.serverId && app.activeTab?.dir.path === to.dir && !app.tabProject && !app.graphOpen) return void app.toast(none, "info");
      if (to.server === app.serverId) app.zoomId = null;
      return app.openDir(to.server, to.dir);
    }
    if (to.server === app.serverId && app.activeTab?.dir.path === to.dir && !app.graphOpen) return void app.toast(none, "info");
    if (to.server === app.serverId) app.zoomId = null;
    return app.showDir(to.server, to.dir);
  }
  if (to.server !== app.serverId) app.openIn(to.server, { session: to.id });
  else if (to.id !== app.activeId || app.graphOpen) focusPane(to.id);
}

function stepCurrent() {
  return {
    server: app.serverId,
    id: app.activeId,
    dir: app.activeTab?.dir.path ?? app.workdirAbs,
    tabProject: app.tabProject,
  };
}

/** Previous / next row of the sidebar, across servers: a tab (a pane of a split tab), or a folded folder's row. When collapsed on desktop, walks the rail's visible tiles. */
function stepRow(step: 1 | -1) {
  if (app.sidebar.collapsed && !viewport.narrow) {
    return goTo(stepRailTarget(stepBands(), stepCurrent(), step), t("이동할 다른 작업 폴더가 없습니다"));
  }
  goTo(stepRowTarget(stepBands(), app.sidebar.folded, (server, path) => app.dirFolded(server, path), stepCurrent(), step, (sid, id) => app.outsideSplit(sid, id)), t("이동할 다른 줄이 없습니다"));
}

/** Previous / next workspace (a folder row in the sidebar: a plain folder or a worktree in a project), across servers. When collapsed on desktop, walks the rail's visible tiles. */
function stepWorkspace(step: 1 | -1) {
  if (app.sidebar.collapsed && !viewport.narrow) {
    return goTo(stepRailTarget(stepBands(), stepCurrent(), step), t("이동할 다른 작업 폴더가 없습니다"));
  }
  goTo(stepWorkspaceTarget(stepBands(), app.sidebar.folded, stepCurrent(), step), t("이동할 다른 작업 폴더가 없습니다"));
}

/**
 * Previous / next tab of the tab bar (the open folder's or project's tabs), wrapping. A split group counts as one tab per
 * pane. From a new chat (nothing focused) forward starts at the first tab, back at the last.
 */
function stepTab(step: 1 | -1, index?: number) {
  const paneIds = app.stripDirs.flatMap((d) => d.tabs.flatMap(tabPanes))
    .filter((id) => app.shows(id) && (!app.serverId || !app.outsideSplit(app.serverId, id)));
  const fileKeys = workspaceViewer.openFiles.map((p) => `file:${p}`);
  const order = [...paneIds, ...fileKeys];
  const current = workspaceViewer.activeFile ? `file:${workspaceViewer.activeFile}` : app.activeId;
  const next = index === undefined ? stepFrom(order, current, step) : order[index];
  if (index !== undefined && next === current) return;
  if (!next || next === current) {
    app.toast(t("이동할 다른 탭이 없습니다"), "info");
    return;
  }
  if (next.startsWith("file:")) {
    void workspaceViewer.activateFile(next.slice(5));
  } else {
    workspaceViewer.deactivateFile();
    focusPane(next);
  }
}

/**
 * Shared conversation visit history across desktop, web, and mobile (mouse Back/Forward buttons, BrowserBack/Forward
 * keys, Mod+[ / Mod+], Windows/Linux Alt+ArrowLeft/Right, and the phone back button).
 */
const sessionTrail = new BackTrail();

export function recordSessionVisit(server: string, session: string | null) {
  sessionTrail.visit({ server, session });
}

function isPageUsable(p: Page): boolean {
  const l = app.links[p.server];
  return !!l && !!p.session && !app.outsideSplit(p.server, p.session) && (l.sessionById.has(p.session) || l.data.terminals.some((x) => x.id === p.session));
}

/** Step backward or forward through visited conversations/terminals (across servers). Returns true when a page opened. */
export function stepSessionHistory(dir: NavDirection): boolean {
  const page = dir === "back" ? sessionTrail.back(isPageUsable) : sessionTrail.forward(isPageUsable);
  if (!page?.session) return false;
  if (page.server === app.serverId && app.net !== "idle") focusPane(page.session);
  else {
    app.zoomId = null;
    app.openIn(page.server, { session: page.session });
  }
  return true;
}

/**
 * Handle a Back/Forward gesture from a mouse side button, BrowserBack/Forward key, or history shortcut.
 * Never switches conversations behind an open modal, context menu, or while recording a shortcut.
 */
export function handleNavGesture(dir: NavDirection) {
  if (app.prefs.recordingKey) return;
  if (dir === "back") {
    if (handleBack()) return;
    if (document.querySelector(OVERLAY_SELECTOR)) return;
    if (app.graphOpen) {
      app.toggleGraph(false);
      return;
    }
    stepSessionHistory("back");
    return;
  }
  if (hasBackLayer() || topLayer() || app.graphOpen || document.querySelector(OVERLAY_SELECTOR)) return;
  stepSessionHistory("forward");
}

const mouseNav = new MouseNavController((dir) => {
  cancelChord();
  handleNavGesture(dir);
});

export const onMouseNavDown = (e: MouseEvent) => {
  mouseNav.down(e);
};

export const onMouseNavUp = (e: MouseEvent) => {
  mouseNav.up(e);
};

export const onMouseNavAuxClick = (e: MouseEvent) => {
  mouseNav.auxClick(e);
};

export const resetMouseNav = () => {
  mouseNav.reset();
};

/** Back to the pane focused before this one, also on another server. */
function lastSession() {
  const id = app.previousId;
  const server = app.previousServer;
  if (id && app.focusSeparatePane(server, id)) return;
  if (id && server && server !== app.serverId) {
    const d = app.links[server]?.data;
    if (d && (d.sessions.some((s) => s.id === id) || d.terminals.some((x) => x.id === id))) return app.openIn(server, { session: id });
  }
  if (id && id !== app.activeId && app.shows(id)) focusPane(id);
  else app.toast(t("돌아갈 이전 대화가 없습니다"), "error");
}

/**
 * Jump to the conversation that most needs the user, on any server: asking first, then failed, then finished unseen.
 * Pressing again goes on to the next one in the same state (see `attentionTarget`).
 */
function nextAttention() {
  const bands = stepBands().map((b) => {
    const d = app.links[b.id]?.data;
    return { ...b, marks: { awaiting: d?.awaiting ?? {}, failed: d?.failed ?? {}, unread: d?.unread ?? {} } };
  });
  const to = attentionTarget(bands, { server: app.serverId, id: app.activeId });
  if (!to) return void app.toast(t("확인할 대화가 없습니다"), "error");
  if (app.focusSeparatePane(to.server, to.id)) return;
  if (to.server !== app.serverId) app.openIn(to.server, { session: to.id });
  else focusPane(to.id);
}

/** Focus the neighbouring pane of the open group, by screen direction. */
function focusToward(edge: Edge) {
  const g = app.activeGroup;
  if (!g || !app.activeId) return;
  const id = paneToward(app.splitLayout(g), app.activeId, edge);
  if (id && app.shows(id)) {
    app.zoomId = null; // a zoomed pane covers its neighbours: shrink back so the newly selected one is visible
    void app.openSession(id);
  }
}

function cyclePane(step: 1 | -1, mode: "focus" | "swap") {
  const g = app.activeGroup;
  const current = app.activeId;
  if (!g || !current) return;
  const id = adjacentPane(app.splitLayout(g), current, step, (x) => app.shows(x));
  if (!id) return;
  app.zoomId = null;
  if (mode === "swap") {
    if (app.isFull(g.id)) app.toggleFull(g.id);
    void app.saveLayout(g.id, swap(g.layout, current, id));
  } else {
    void app.openSession(id);
  }
}

/** Enlarge the focused pane to the whole group, or put it back. In full mode this leaves full mode. */
function zoomPane() {
  const g = app.activeGroup;
  const id = app.activeId;
  if (!g || !id) return void app.toast(t("그룹에 속한 대화가 아닙니다"), "error");
  if (app.isFull(g.id)) app.toggleFull(g.id);
  else app.zoomId = app.zoomId === id ? null : id;
}

function toggleFull() {
  const g = app.activeGroup;
  if (!g) return void app.toast(t("그룹에 속한 대화가 아닙니다"), "error");
  app.toggleFull(g.id);
}

function arrangePanes() {
  const g = app.activeGroup;
  if (!g) return void app.toast(t("그룹에 속한 대화가 아닙니다"), "error");
  chooseGroupLayout(g.id);
}

/** The focused pane's scroll area (each pane has its own). */
function scroller(): HTMLElement | null {
  const pane = app.activeId ? document.querySelector(`[data-pane="${CSS.escape(app.activeId)}"]`) : null;
  return pane?.querySelector<HTMLElement>(".scroller") ?? null;
}

function scrollTo(where: "top" | "bottom") {
  const el = scroller();
  if (el) el.scrollTo({ top: where === "top" ? 0 : el.scrollHeight, behavior: "smooth" });
}

/** The desktop app's window, as its own close button does. A browser tab is the browser's to close. */
async function closeAppWindow() {
  if (!isDesktopTauri()) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("close_window").catch(() => {});
}

// Sticky menus own a Back step. Avoid a document-wide query on every keystroke.
const stickyMenuOpen = () => hasBackLayer() && !!document.querySelector('[role="menu"][data-sticky]:not([inert])');

/** The store keeps the last chat active even when a file has replaced its pane. */
function shortcutScope(target: EventTarget | null): ShortcutScope {
  if (app.graphOpen || (viewport.narrow && (app.filesOpen || app.sidebar.open))) return "covered";
  // A context menu opened by pointer may leave focus on its opener. A hover-only
  // menu, on the other hand, should not disable shortcuts in the composer.
  const el = target as Element | null;
  if (el?.closest?.('[role="menu"], input.inline-rename') || stickyMenuOpen()) return "control";
  if (el?.closest?.('[role="search"]')) return "find";
  if (workspaceViewer.activeFile) return "file";
  const surface = fileKeyTarget(target);
  if (surface === "viewer") return "split";
  return surface ?? "pane";
}

function shortcutBindings(scope: ShortcutScope, e?: KeyboardEvent) {
  if (scope === "pane") return e ? followUps.forEvent(e) : followUps.bindings;
  return bindingsOutsidePane(app.prefs.bindings, scope);
}

export const chordBindings = () => shortcutBindings(chord.scope);

/** Another shortcut uses the close key too, so the usual key rules decide. Not over a dialog, where none of them run. */
const closeKeyShared = (e: KeyboardEvent) => !topLayer() && inLongerShortcut(app.prefs.bindings.closeWindow, shortcutBindings(shortcutScope(e.target), e));

/**
 * ⌘W may be the first half of W+Y, so then the window closes when W or ⌘ comes up without a Y. When the shortcut is
 * recorded W first, Y may also follow after the release, within the usual wait of a chord.
 */
let closeOnRelease = false;
/** The same wait begun with Ctrl+W, which never closes the window: it only ends. */
let dropOnRelease = false;

/**
 * Capture phase, so an open dialog or a terminal cannot keep ⌘W from closing the window. True when it took the key.
 * In the middle of a chord, or when a longer shortcut uses the key, the usual rules decide instead.
 */
export function onCloseWindowKey(e: KeyboardEvent): boolean {
  const { bindings, recordingKey } = app.prefs;
  if (recordingKey || chord.prefix || macCloseWindowKey(e, bindings) !== "close" || closeKeyShared(e)) return false;
  e.preventDefault();
  e.stopPropagation();
  if (!e.repeat) runAction("closeWindow");
  return true;
}

/** Detached windows share fullscreen and closing, not the main window's session shortcuts. */
export function onWindowShortcut(e: KeyboardEvent) {
  if (e.defaultPrevented || e.isComposing || e.getModifierState?.("AltGraph")) return;
  const combo = buildCombo({ mod: e.ctrlKey || e.metaKey, alt: e.altKey, shift: e.shiftKey }, [keyName(e.code)]);
  const { fullscreen, closeWindow } = app.prefs.bindings;
  if (!combo || (combo !== fullscreen && combo !== closeWindow) || macCloseWindowKey(e, app.prefs.bindings) === "leave") return;
  const target = e.target as HTMLElement | null;
  if (isBareCombo(combo) && typingTarget(e)) return;
  if (yieldsToNativeTextEdit({ combo, event: e, target, enabled: app.prefs.nativeInputKeys })) return;
  e.preventDefault();
  if (!e.repeat) void (combo === fullscreen ? toggleFullscreen() : closeAppWindow());
}

/** The desktop app switches its window; a browser uses the Fullscreen API. */
async function toggleFullscreen() {
  try {
    if (isTauri()) {
      const win = (await import("@tauri-apps/api/window")).getCurrentWindow();
      await win.setFullscreen(!(await win.isFullscreen()));
    } else if (document.fullscreenElement) await document.exitFullscreen();
    else await document.documentElement.requestFullscreen();
  } catch {
    app.toast(t("전체 화면을 전환하지 못했습니다"), "error");
  }
}

/**
 * Fold or unfold the whole sidebar, or one server's card (`serverId`, its header's fold-all button); with the sidebar hidden
 * nothing moves on screen, so say that it happened
 */
export function foldAllSidebar(collapse: boolean, serverId?: string) {
  // focus inside a folder / project body that is about to unmount would fall to <body>: remember the outermost block holding it
  let block: Element | null = null;
  const active = collapse ? document.activeElement : null;
  if (active?.closest("[data-part=sidebar]")) {
    for (let b = active.closest(".projblock, .dirblock"); b; b = b.parentElement?.closest(".projblock, .dirblock") ?? null) {
      if (b.querySelector(":scope > .fold")?.contains(active)) block = b;
    }
    // Path rows are siblings in the DOM. A nested header itself also disappears on collapse.
    const nested = active.closest<HTMLElement>(".dirblock.nested");
    if (nested && (!serverId || serverId === nested.dataset.server)) {
      let root = nested.previousElementSibling;
      while (root?.matches(".dirblock.nested")) root = root.previousElementSibling;
      if (root?.matches(".dirblock")) block = root;
    }
  }
  const changed = collapse ? app.collapseAllSidebar(serverId) : app.expandAllSidebar(serverId);
  if (changed && block) {
    const held = block;
    void tick().then(() => {
      const at = document.activeElement;
      // outro transitions (`collapseOut`) keep `.fold` connected until the animation ends, so move focus out while it is still inside
      const leaving = !at || at === document.body || !at.isConnected || !!held.querySelector(":scope > .fold")?.contains(at);
      if (!leaving) return;
      const head = held.isConnected ? held.querySelector<HTMLElement>(":scope > .proj .projtoggle, :scope > .dir .dirtoggle") : null;
      const target = head ? (head.matches("button") ? head : (head.querySelector<HTMLElement>("button") ?? head)) : (held.closest(".srv")?.querySelector<HTMLElement>(".foldall") ?? null);
      target?.focus({ preventScroll: true });
    });
  }
  const hidden = viewport.narrow ? !app.sidebar.open : app.sidebar.collapsed;
  if (changed && hidden) app.toast(collapse ? t("사이드바 항목을 모두 접었습니다") : t("사이드바 항목을 모두 펼쳤습니다"));
}

function commandPalette() {
  const recent = usage();
  app.palette = {
    closeShortcut: "commandPalette", title: t("명령 팔레트"), empty: msg("검색 결과가 없습니다"),
    items: ACTIONS.filter(a => !a.fixed && a.id !== "commandPalette" && !isFollowUp(a.id))
      .sort((a,b) => (recent[b.id]?.time ?? 0) - (recent[a.id]?.time ?? 0))
      .map(a => ({id: a.id, title: t(a.label), sub: a.hint ? t(a.hint) : undefined,
        keywords: `${a.id} ${a.label}`, tag: formatCombo(app.prefs.bindings[a.id])})),
    onpick: async ({id}) => { await tick(); if (isActionId(id)) runAction(id); },
  };
}

async function copyMessage(code: boolean) {
  const chat = app.chat;
  if (!chat) return;
  let text = "";
  if (code) {
    for (let i = chat.items.length - 1; i >= 0 && !text; i--) {
      const item = chat.items[i];
      if (item?.kind === "assistant") text = lastCode(item.blocks.map(b => b.type === "text" ? b.text : "").join("\n\n"));
    }
  } else text = sentPrompts(chat.items).at(-1) ?? "";
  if (!text) return void app.toast(t("복사할 내용이 없습니다"), "error");
  const ok = await copyText(text);
  app.toast(ok ? t("복사했습니다") : t("복사하지 못했습니다"), ok ? "ok" : "error");
}

async function stepPrompt(direction: 1 | -1) {
  const el = scroller(), chat = app.chat, server = app.serverId, id = app.focusedSessionId;
  if (!el || !chat || !server || !id) return;
  const rect = el.getBoundingClientRect();
  const rows = [...el.querySelectorAll<HTMLElement>("[data-prompt][data-seq]")];
  const center = (row: HTMLElement) => {
    const r = row.getBoundingClientRect();
    return r.top - rect.top - Math.max(24, (rect.height - r.height) / 2);
  };
  const row = direction < 0 ? rows.reverse().find(r => center(r) < -2) : rows.find(r => center(r) > 2);
  let seq = row ? Number(row.dataset.seq) : null;
  if (!row && direction < 0 && chat.hasEarlier) {
    const first = chat.items[0];
    await chat.loadEarlier();
    if (app.chat !== chat || !first || !chat.items.includes(first)) return;
    seq = chat.items.slice(0, chat.items.indexOf(first)).reverse().find(x => x.kind === "user")?.seq ?? null;
  }
  if (seq != null) await app.jumpToMessage(server, id, {seq});
}

const RUN: Record<Exclude<ActionId, FollowUpId>, () => void | Promise<void>> = {
  commandPalette, searchMessages,
  showShortcuts: () => app.openSettings("keys"),
  focusInput: () => { window.dispatchEvent(new Event("pipaya:focus-composer")); },
  editLastPrompt: () => { window.dispatchEvent(new Event("pipaya:edit-last-prompt")); },
  previousModel: () => cycleModel(-1),
  copyCode: () => copyMessage(true),
  copyPrompt: () => copyMessage(false),
  previousPrompt: () => stepPrompt(-1), nextPrompt: () => stepPrompt(1),
  openFolder: () => {
    if (!app.serverId || !workspaceViewer.sessionId) return;
    if (!app.current) app.openDir(app.serverId, app.memberDir(app.activeId) ?? app.workdir);
    app.filesOpen = true;
  },
  closedChats: () => { if (app.serverId) app.openSessions(app.serverId); },
  popOut: () => {
    const id = app.focusedSessionId;
    if (id) popOutTab(app.serverId, {kind:"session", x:{id, title:app.session(id)?.title ?? ""}});
  },
  scheduleList: () => { if (app.serverId) app.schedulesDialog = true; },
  switchServer: () => {
    app.palette = {title:t("서버 전환"), closeShortcut:"switchServer", empty:msg("검색 결과가 없습니다"),
      items:app.servers.map(s => ({id:s.id,title:s.name,current:s.id === app.serverId})),
      onpick: ({id}) => app.openServer(id)};
  },
  tab1: () => stepTab(1, 0),
  tab2: () => stepTab(1, 1),
  tab3: () => stepTab(1, 2),
  tab4: () => stepTab(1, 3),
  tab5: () => stepTab(1, 4),
  tab6: () => stepTab(1, 5),
  tab7: () => stepTab(1, 6),
  tab8: () => stepTab(1, 7),
  tab9: () => stepTab(1, 8),
  collapseAllSidebar: () => foldAllSidebar(true),
  expandAllSidebar: () => foldAllSidebar(false),
  toggleSidebar: () => {
    // Below the desktop breakpoint the sidebar is a drawer, not a collapsible rail
    if (viewport.narrow) {
      app.sidebar.open = !app.sidebar.open;
      return;
    }
    // focus inside the panel about to be hidden would fall to <body>: hand it to the other one's toggle
    const hiding = app.sidebar.collapsed ? "rail" : "sidebar";
    const had = !!document.activeElement?.closest(`[data-part=${hiding}]`);
    app.sidebar.toggleCollapsed();
    if (had) {
      const next = hiding === "rail" ? "[data-part=sidebar] .foldbtn" : "[data-part=rail] .tools .iconbtn";
      void tick().then(() => document.querySelector<HTMLElement>(next)?.focus({ preventScroll: true }));
    }
  },
  toggleFiles: () => {
    if (app.graphOpen || !workspaceViewer.sessionId) return;
    app.toggleFiles();
  },
  toggleDock: () => {
    if (!viewport.narrow) app.sidebar.toggleDockCollapsed();
  },
  newChat: () => app.newChatInPane(),
  clearChat: () => app.clearChatInPane(),
  toggleTabPin: () => {
    if (app.graphOpen || workspaceViewer.activeFile || !app.serverId || !app.activeTab) return;
    app.sidebar.toggleTabPinned(app.serverId, app.activeTab.tab.id);
  },
  closeSession: () => {
    if (app.graphOpen) return;
    if (workspaceViewer.activeFile) {
      workspaceViewer.closeFile(workspaceViewer.activeFile);
      return;
    }
    if (workspaceViewer.splitEdge && fileKeyTarget(document.activeElement) === "viewer") {
      // Match the docked viewer's ×, which leaves the file tab (and any draft) intact.
      if (!workspaceViewer.paneControl?.editing) workspaceViewer.deactivateFile();
      return;
    }
    void app.closeActive();
  },
  closeWindow: () => void closeAppWindow(),
  reopenSession: () => {
    void app.reopenLastClosed();
  },
  prevRow: () => stepRow(-1),
  nextRow: () => stepRow(1),
  prevWorkspace: () => stepWorkspace(-1),
  nextWorkspace: () => stepWorkspace(1),
  prevTab: () => stepTab(-1),
  nextTab: () => stepTab(1),
  navBack: () => handleNavGesture("back"),
  navForward: () => handleNavGesture("forward"),
  tabOverview: () => {
    // Only where the tab-count button shows: a server, and a folder with at least one tab.
    if (app.tabOverview) app.tabOverview = false;
    else if (app.serverId && app.stripDirs.some((d) => d.tabs.length)) app.tabOverview = true;
  },
  lastSession,
  nextAttention,
  findChat,
  workStatus: showWorkStatus,
  recentChats: showRecentChats,
  findInChat: () => void app.findTick++,
  chatMedia: () => {
    const id = app.focusedSessionId;
    if (id) app.openChatMedia(id);
  },
  forkSession: () => void runCommand("fork", "last"),
  retry: () => void runCommand("retry"),
  compact: () => void runCommand("compact"),
  copyLast: () => void runCommand("copy"),
  toggleWorkExpand: () => {
    const on = !app.prefs.expandWork;
    app.prefs.setExpandWork(on);
    app.toast(on ? t("작업 내역을 모두 펼칩니다") : t("작업 내역을 한 줄로 접습니다"));
  },
  scrollTop: () => scrollTo("top"),
  scrollBottom: () => scrollTo("bottom"),
  focusLeft: () => focusToward("left"),
  focusRight: () => focusToward("right"),
  focusUp: () => focusToward("top"),
  focusDown: () => focusToward("bottom"),
  cyclePane: () => cyclePane(1, "focus"),
  cyclePaneBack: () => cyclePane(-1, "focus"),
  swapPaneNext: () => cyclePane(1, "swap"),
  swapPanePrev: () => cyclePane(-1, "swap"),
  ungroup: () => {
    if (app.activeId && app.activeGroup) return app.leaveGroup(app.activeId);
    app.toast(t("그룹에 속한 대화가 아닙니다"), "error");
  },
  newTerminal: () => void app.openTerminal(app.workdir),
  splitTerminal: () => app.splitTerminal("bottom"),
  splitTerminalRight: () => app.splitTerminal("right"),
  zoomPane,
  toggleFull,
  arrangePanes,
  workdir: () => void runCommand("cd"),
  skills: () => app.openSkills(),
  toggleSound: () => app.prefs.setSound(!app.prefs.soundOn),
  // A tap: start recording, or stop a recording the tap started. A longer press is the hold path below.
  voiceInput: () => {
    if (!voice.ready) return;
    if (voice.recording) voice.stop();
    else void voice.start(app.activeId ?? "");
  },
  modelPicker: () => void app.modelPickerTick++,
  cycleModel,
  cycleThinking,
  cycleSpeed,
  splitRight: () => app.splitActive("right"),
  splitDown: () => app.splitActive("bottom"),
  stop: () => {
    if (app.chat?.running) void app.abort();
  },
  steer: () => {}, // fixed to Enter: handled by the composer itself
  renameTab: () => {}, // fixed to F2: handled by whatever has focus (row, pane title, chip, header), see RENAME_KEY
  queueMessage: () => void app.queueSendTick++,
  toggleSendLock: () => void app.ui.toggleSendLockTick++,
  scheduleMessage: () => void app.scheduleSendTick++,
  cancelQueue: () => app.openQueue(),
  settings: () => {
    if (app.settingsOpen) app.settingsOpen = false;
    else app.openSettings();
  },
  openGraph: () => app.toggleGraph(),
  toggleTheme: () => app.prefs.setTheme(app.prefs.resolvedDark ? "light" : "dark"),
  zoomIn: () => app.prefs.stepUiScale(1),
  zoomOut: () => app.prefs.stepUiScale(-1),
  zoomReset: () => app.prefs.setUiScale(100),
  fullscreen: toggleFullscreen,
};

export function runAction(id: ActionId, fromKey = false) {
  if (fromKey && !isTouch() && !topLayer()) {
    releaseSidebarFocus(document, () => paneInput(app.liveChatPeekId ?? app.activeId));
  }
  if (fromKey && isNavAction(id)) navChain.mark();
  else navChain.clear();
  if (isFollowUp(id)) {
    if (followUps.pick(id)) remember(id);
    return;
  }
  remember(id);
  const previous = app.activeId;
  const focused = document.activeElement;
  void RUN[id]();
  // Both composers stay mounted on a split switch. Selecting the new pane alone
  // leaves typing, Enter and F2 in the previous one. Don't override a later focus.
  const next = app.activeId;
  const leavingSplit = focused?.closest('[data-part="pane"].grouped');
  if (fromKey && next && previous !== next && !isTouch() && (PANE_NAV_ACTIONS.has(id) || leavingSplit)) {
    void tick().then(() => {
      if (next !== app.activeId || topLayer() || (document.activeElement !== focused && document.activeElement !== document.body)) return;
      const pane = document.querySelector<HTMLElement>(`[data-pane="${CSS.escape(next)}"]`);
      if (pane) {
        pressed = pane; // keyboard navigation supersedes the last click as F2's target
        pane.querySelector<HTMLElement>("[data-composer], .xterm-helper-textarea")?.focus({ preventScroll: true });
        if (!pane.contains(document.activeElement)) pane.querySelector<HTMLElement>(":scope > header.bar")?.focus({ preventScroll: true });
      }
      // No usable input or bar (locked, detached, zoomed): never type into the old pane.
      if (focused instanceof HTMLElement && document.activeElement === focused && !pane?.contains(focused)) focused.blur();
    });
  }
}

/** Plain keys currently held, by physical code. Cleared on blur so a missed keyup cannot stick. */
const held = new Set<string>();
// Only repeat a single-key step that the app actually handled. A held arrow must
// never start a different shortcut when a modifier changes or focus moves.
let repeatStep: { combo: string; id: ActionId } | null = null;

const MODIFIER_CODE = /^(Control|Shift|Alt|Meta|OS|AltGraph|CapsLock|Fn)/;

function inTerminal(e: KeyboardEvent) {
  return !!(e.target as HTMLElement | null)?.closest?.("[data-terminal]");
}

function typingTarget(e: KeyboardEvent) {
  const t = e.target as HTMLElement | null;
  return (
    !!t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))
  );
}

/**
 * The element last pressed. F2 renames the place that was clicked (its sidebar row, tab, title or pane bar): a macOS
 * webview never focuses what it clicks, so the click is the only thing left to tell which one the user means.
 */
let pressed: Element | null = null;

export function notePress(e: PointerEvent) {
  if (mouseNavDirection(e.button)) return;
  navChain.clear();
  pressed = e.target instanceof Element ? e.target : null;
}

/** Leave a half-typed shortcut (Ctrl+B pressed, waiting for the next key) without running anything. */
export function cancelChord() {
  closeOnRelease = dropOnRelease = false;
  disarmPrefixAction();
  chord.prefix = null;
}

/** Keep the waiting shortcut open but stop its auto-run timer (the user is browsing the options strip). */
export function holdChord() {
  disarmPrefixAction();
}

/**
 * Ctrl+B is bound itself *and* starts longer shortcuts (Ctrl+B+B, Ctrl+B+\). Waiting forever would make plain Ctrl+B
 * dead, so when no next key comes within this time the shortcut runs its own action (like a prefix key in tmux).
 */
const PREFIX_WAIT_MS = 1500;
let prefixTimer: ReturnType<typeof setTimeout> | undefined;

function disarmPrefixAction() {
  clearTimeout(prefixTimer);
  prefixTimer = undefined;
}

/** null: only end the wait. */
function armPrefixAction(id: ActionId | null) {
  disarmPrefixAction();
  const target = followUps.target;
  const combo = id && app.prefs.bindings[id];
  prefixTimer = setTimeout(() => {
    prefixTimer = undefined;
    if (!chord.prefix) return;
    chord.prefix = null;
    clearHeldKeys();
    if (!id || app.prefs.recordingKey || topLayer() || shortcutScope(document.activeElement) !== chord.scope) return;
    if (isFollowUp(id) && (target !== followUps.target || combo !== followUps.bindings[id])) return;
    runAction(id, true);
  }, PREFIX_WAIT_MS);
}

/**
 * Capture-phase handler. While a shortcut is waiting for its next key it owns the keyboard, so the key does not
 * reach the composer or anything else: Esc cancels, Enter runs what was typed so far (if bound), any other key
 * completes the shortcut or, when nothing is bound to it, ends the wait. There is no time limit.
 */
export function onShortcutCapture(e: KeyboardEvent) {
  if (!e.repeat) closeOnRelease = dropOnRelease = false;
  if (onCloseWindowKey(e)) return;
  // Mouse macros and multimedia keyboards often emit BrowserBack / BrowserForward: always block browser page navigation
  // and walk conversation history even when focus is inside a terminal, text field, or IME composition.
  const browserNav = browserNavKeyDirection(e);
  if (browserNav) {
    e.preventDefault();
    e.stopPropagation();
    if (!e.repeat && !app.prefs.recordingKey && !e.isComposing && !topLayer() && !document.querySelector(OVERLAY_SELECTOR)) {
      cancelChord();
      runAction(browserNav === "back" ? "navBack" : "navForward", true);
    }
    return;
  }
  const prefix = chord.prefix;
  if (!prefix) {
    // A right-click menu can leave the caret in the composer. Claim Enter before
    // the editor handles it, but keep native activation for plain menu Enter.
    if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229 && !topLayer() && stickyMenuOpen() &&
        (e.altKey || e.ctrlKey || e.metaKey || !(e.target as Element | null)?.closest?.('[role="menu"]'))) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    // Any non-modifier key that is not a bound navigation shortcut ends nav-chaining before target handlers run,
    // so typing or native text editing in the newly focused composer/terminal works immediately.
    if (
      navChain.active &&
      !topLayer() &&
      !app.prefs.recordingKey &&
      !MODIFIER_CODE.test(e.code) &&
      !isNavShortcutEvent(e, shortcutBindings(shortcutScope(e.target), e), { typing: typingTarget(e), terminal: inTerminal(e) })
    ) {
      navChain.clear();
    }
    return;
  }
  if (topLayer() || app.prefs.recordingKey || e.isComposing) return;
  if (MODIFIER_CODE.test(e.code)) return;
  e.preventDefault();
  e.stopPropagation();
  if (e.repeat) return;
  disarmPrefixAction();
  chord.prefix = null;
  clearHeldKeys();
  if (e.key === "Escape" || shortcutScope(e.target) !== chord.scope) {
    navChain.clear();
    return;
  }
  const bindings = shortcutBindings(chord.scope, e);
  if (e.key === "Enter") {
    const id = actionFor(buildCombo(prefix, prefix.keys), bindings);
    if (id && !(id === "closeWindow" && chord.noClose)) runAction(id, true);
    else navChain.clear();
    return;
  }
  const step = nextChord(prefix, e, bindings);
  if (step.kind === "wait") {
    chord.prefix = step.prefix;
    const own = actionFor(buildCombo(step.prefix, step.prefix.keys), bindings);
    if (own) armPrefixAction(own);
  } else if (step.kind === "run") runAction(step.id, true);
  // ⌘W again while the first one still waits for its next key: close now.
  else if (buildCombo(prefix, prefix.keys) === app.prefs.bindings.closeWindow && macCloseWindowKey(e, app.prefs.bindings) === "close") runAction("closeWindow", true);
  else navChain.clear();
}

/** Window-level key handler: runs the action bound to the keys held right now. */
export function onShortcut(e: KeyboardEvent) {
  if (e.defaultPrevented || app.prefs.recordingKey) return;
  const ctrlClose = macCloseWindowKey(e, app.prefs.bindings) === "leave";
  if (ctrlClose && !closeKeyShared(e)) return;
  // Focus can land on the body outside the top panel. Its shortcuts still belong to the modal layer.
  if (topLayer()) return;
  const scope = shortcutScope(e.target);
  // Don't let a send shortcut also activate the focused menu item or search button.
  if ((scope === "control" || scope === "find") && e.key === "Enter" && (e.altKey || e.ctrlKey || e.metaKey) && !e.isComposing && e.keyCode !== 229) {
    e.preventDefault();
    return;
  }
  if (app.prefs.sendKey === "mod-enter" && e.code === "Enter" && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) return;
  // A focused terminal gets its keys (Ctrl+B, Esc, Alt+N...): only Mod+Shift/Alt shortcuts and F-keys reach the app,
  // plus bound navigation shortcuts while chaining right after landing on a terminal.
  const fromTerminal = inTerminal(e);
  // "Voice shortcut in inputs": its key belongs to the app in a text field and a terminal too, even mid-IME-composition.
  const voiceAnywhere = voice.takesKeyInInputs(e);
  if (fromTerminal && !voiceAnywhere && !appTakesKey(e, followUps.globalBindings, app.prefs.terminal.appKeysFirst, app.prefs.nativeInputKeys, undefined, navChain.active)) return;
  // Esc stops the agent even while an IME composition is open (Korean/Japanese input leaves isComposing set). A
  // shortcut the app took from a terminal wins over the IME too: a half-composed Korean syllable must not eat it. So does
  // a Ctrl/⌘ combo anywhere (and non-printable Alt+Arrow/Bracket/Home/End/F-key combos): the last Korean syllable typed
  // stays "composing" until the next key, so shortcuts pressed right after typing needed a second press.
  if (e.isComposing && e.key !== "Escape" && !fromTerminal && !voiceAnywhere && !(e.ctrlKey || e.metaKey) && !isAltNavImeBypass(e)) return;
  if (MODIFIER_CODE.test(e.code)) return;
  // AltGr arrives as Ctrl+Alt on Windows and Linux: on a German layout AltGr+ß types "\", which must not run Ctrl+Alt+-.
  // Where text is typed, a key with AltGr down is a character, not a shortcut.
  if (e.getModifierState?.("AltGraph") && (fromTerminal || typingTarget(e))) return;
  // Esc is fixed to "stop the agent". It only acts when nothing else wants the key: an open dialog/menu keeps it
  // (it closes them), and so does a text field other than the composer. Handlers that already used the key
  // (e.g. the composer's slash menu) called preventDefault, which returned above.
  if (e.key === "Escape" && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
    // An open dialog or menu (a row's or chip's context menu) takes this Esc to close itself: it must not also shrink
    // the zoomed pane or stop the agent behind it.
    const overlayOpen = !!document.querySelector(OVERLAY_SELECTOR);
    // An open drawer closes itself on this Esc, and the graph covers the chat: nothing behind them may react.
    if (scope !== "pane") return;
    // A dialog that could not open left a toast instead: this Esc was meant for the dialog, so it only puts the toast away.
    if (escapeShouldStop({ busy: true, overlayOpen, target: e.target as HTMLElement | null }) && app.feedback.dismissFailedPart()) {
      e.preventDefault();
      return;
    }
    // A zoomed pane shrinks back first; the next Esc is the usual "stop the agent". A rename field's Esc only cancels it.
    if (app.zoomId && escapeShouldUnzoom({ overlayOpen, target: e.target as HTMLElement | null })) {
      e.preventDefault();
      app.zoomId = null;
      return;
    }
    // Still held from closing something (a toast, a menu, a zoomed pane): only a fresh press stops the agent.
    if (e.repeat) return;
    const chat = app.chat;
    const stop = escapeShouldStop({
      busy: !!chat && (chat.running || chat.compacting || !!(app.activeId && app.running[app.activeId])),
      overlayOpen,
      target: e.target as HTMLElement | null,
    });
    if (stop) {
      e.preventDefault();
      void app.abort();
    }
    return;
  }
  // F2 renames the open thing (a conversation, a terminal or a split tab). Whatever had focus and took the key itself
  // handled it already (preventDefault, returned above); this is the rest of the window: a click on a row leaves focus on
  // the body in a macOS webview (WebKit bug 22261), and a folded sidebar has no row to focus at all.
  if (e.key === RENAME_KEY) {
    if (scope !== "pane") return;
    const now = renameNow(pressed);
    if (
      now &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      !e.shiftKey &&
      renameShouldFallThrough({
        key: e.key,
        defaultPrevented: e.defaultPrevented,
        repeat: e.repeat,
        mod: false,
        target: e.target as HTMLElement | null,
        inTerminal: fromTerminal,
        overlayOpen: !!document.querySelector(OVERLAY_SELECTOR),
        recording: app.prefs.recordingKey,
        // an inline field that is already open keeps its own key (it has focus, so this is belt and braces)
        renaming: !!document.querySelector("input.inline-rename"),
      })
    ) {
      e.preventDefault();
      now.place.start(now.target.id, now.target.title);
    }
    return;
  }
  // A shortcut the app took from a terminal is a fresh press: a keyup the terminal swallowed must not leave stale
  // held keys / repeat state that makes it silently do nothing now and then.
  if (fromTerminal && !e.repeat) clearHeldKeys();
  if (!e.repeat) repeatStep = null;
  const key = keyName(e.code);
  held.add(key);
  // A held key repeats: the extension hold that owns it also keeps the browser from typing a character (Alt+K on macOS) each time.
  if (e.repeat) {
    const heldCombo = extensions.heldShortcut ? extensions.shortcutCombo(extensions.heldShortcut) : null;
    if (heldCombo && heldCombo === buildCombo({ mod: e.ctrlKey || e.metaKey, alt: e.altKey, shift: e.shiftKey }, [key])) e.preventDefault();
  }
  // A held voice key repeats while it records: in a text field each repeat would type its character.
  if (e.repeat && voiceAnywhere) e.preventDefault();
  if (e.repeat) {
    if (!repeatStep || !navChain.active) return;
    const combo = buildCombo({ mod: e.ctrlKey || e.metaKey, alt: e.altKey, shift: e.shiftKey }, [key]);
    if (combo === repeatStep.combo && app.prefs.bindings[repeatStep.id] === combo) {
      e.preventDefault();
      runAction(repeatStep.id, true);
    }
    return;
  }
  const mods = { mod: e.ctrlKey || e.metaKey, alt: e.altKey, shift: e.shiftKey };
  const target = e.target as HTMLElement | null;
  const yieldsToInput = (combo: string, id?: ActionId) =>
    !(id === "voiceInput" && voiceAnywhere) && (
    // Shift+Tab outside the composer moves focus backwards, as everywhere else.
    tabComboYieldsFocus(combo, target) ||
    // Keys without Ctrl/Alt are normal typing in a text field: leave them alone there.
    (isBareCombo(combo) && typingTarget(e)) ||
    // Standard OS text-editing shortcuts (e.g. ⌘←/→ line jump) stay native inside focused text inputs when enabled,
    // except while chaining a navigation shortcut right after a session switch before the user clicks or types.
    (!fromTerminal && !(navChain.active && isNavAction(id)) && yieldsToNativeTextEdit({ combo, event: e, target, enabled: app.prefs.nativeInputKeys })));
  // Keys held together are one shortcut (J+K+L). Fall back to this key alone so a shortcut still works while
  // another plain key happens to be down.
  const bindings = shortcutBindings(scope, e);
  for (const keys of [[...held], [key]]) {
    if (!keys.length || keys.length > MAX_KEYS) continue;
    const combo = buildCombo(mods, keys);
    // Several keys down at once are one shortcut whatever order they went down in (K+J = J+K).
    let id = actionFor(combo, bindings, keys.length > 1);
    // The start of a longer shortcut waits for its next key even when nothing is bound to these keys alone
    // (Ctrl+B+B and Ctrl+B+C are bound, Ctrl+B is not).
    const starts = hasLongerBinding(combo, bindings);
    // A key the app does not use may belong to an extension (built-in shortcuts always win).
    if (!id && !starts && keys.length === 1) {
      const own = extensions.shortcutFor(combo);
      // An IME composition owns the key, also when a focused terminal let it through above.
      if (own && !composing(e)) {
        if (yieldsToInput(combo)) return;
        e.preventDefault();
        extensions.pressShortcut(own).catch(extensionShortcutFailed);
        return;
      }
      if (!own) id = followUpKeypad(e, bindings);
    }
    if (!id && !starts) continue;
    if (yieldsToInput(combo, id)) return;
    e.preventDefault();
    if (starts) {
      const prefix = { ...mods, keys };
      chord.scope = scope;
      chord.prefix = prefix;
      chord.noClose = ctrlClose;
      if (id === "closeWindow") {
        closeOnRelease = !ctrlClose;
        dropOnRelease = ctrlClose;
      } else if (id) armPrefixAction(id);
    } else {
      if (id === "closeWindow") {
        if (ctrlClose || e.repeat) return;
        if (closeKeyShared(e)) closeOnRelease = true;
        else runAction("closeWindow");
        return;
      }
      if (keys.length === 1 && id && isStepAction(id)) repeatStep = { combo, id };
      // "both" mode: recording starts on the way down; the keyup tells a tap (keep) from a hold (stop)
      if (id === "voiceInput") {
        if (voice.ready || voice.busy) { remember(id); voiceKeyPress.down(); }
      } else runAction(id!, true);
    }
    return;
  }
  // Windows/Linux: browser-standard Alt+ArrowLeft / Alt+ArrowRight (also sent by mouse macros) walk conversation
  // history when unbound, without disturbing macOS Option+Arrow word navigation or terminal shells.
  if (!isMac && !fromTerminal && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && (e.code === "ArrowLeft" || e.code === "ArrowRight")) {
    e.preventDefault();
    runAction(e.code === "ArrowLeft" ? "navBack" : "navForward", true);
  }
}

function extensionShortcutFailed(cause: unknown) {
  app.toast(t("확장 실패: {error}", { error: errorText(cause) }), "error", app.activeId);
}

/** Why an extension hold is over, and what the app does about it. The extension gets exactly one `up`. */
export function endExtensionHold(reason: ShortcutUpReason) {
  extensions.releaseShortcut(reason).catch(extensionShortcutFailed);
}

/**
 * Capture-phase keyup: ends an extension hold when its key (or a modifier of its combo) comes up. Capture, so a focused
 * terminal or field that swallows the keyup cannot leave the extension holding (a microphone that never turns off).
 */
export function onShortcutUpCapture(e: KeyboardEvent) {
  if ((closeOnRelease || dropOnRelease) && (MODIFIER_CODE.test(e.code) || splitCombo(app.prefs.bindings.closeWindow).keys.includes(keyName(e.code)))) {
    const drop = dropOnRelease;
    closeOnRelease = dropOnRelease = false;
    if (drop) armPrefixAction(null);
    else if (chord.prefix) armPrefixAction("closeWindow");
    else if (!topLayer() && !app.prefs.recordingKey) runAction("closeWindow");
  }
  // The voice shortcut's key came up: a tap keeps the recording it started, a hold stops it. Capture for the same
  // reason as below: a terminal that swallows the keyup must not leave the microphone open.
  if (voiceKeyPress.active && !MODIFIER_CODE.test(e.code)) voiceKeyPress.up();
  const held = extensions.heldShortcut;
  if (!held) return;
  // The working combo (the user may have changed it while the key was down), not the snapshot taken at registration.
  const combo = extensions.shortcutCombo(held);
  if (!combo) return;
  const { keys } = splitCombo(combo);
  if (releasedByKeyUp(combo, keys[0] ?? "", e)) endExtensionHold("release");
}

export function onShortcutUp(e: KeyboardEvent) {
  if (MODIFIER_CODE.test(e.code)) {
    // macOS sends no keyup for other keys while ⌘ is down, so letting go of ⌘ is the only chance to forget them.
    if (e.key === "Meta") held.clear();
    repeatStep = null;
    return;
  }
  held.delete(keyName(e.code));
  repeatStep = null;
}

/** The window lost focus: forget held keys and any half-typed shortcut. */
export function clearHeldKeys() {
  held.clear();
  repeatStep = null;
}
/** The window lost the keyboard: the keyup of whatever was down will never arrive. */
export function resetKeyboard() {
  clearHeldKeys();
  cancelChord();
  navChain.clear();
  resetMouseNav();
  endExtensionHold("blur");
  // The keyup may not arrive. Only a confirmed native microphone prompt can take over this hold.
  voiceKeyPress.blur();
}
