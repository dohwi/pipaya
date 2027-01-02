import { tick } from "svelte";
import { createSubscriber, SvelteMap } from "svelte/reactivity";
import { onModalStackChange, topLayer } from "./dialog";
import { forgetServerNotes, saveSessionNote } from "./session-note";
import { modelDisplayName, providerDisplayName } from "./model-name";
import { isAutoModelId, keepAccount, sameChoice } from "./acp-auto";
import { usageChanged } from "./account-limit-view.svelte";
import {
  Api,
  ApiError,
  type CreateSessionInput,
  errorText,
  isUnsupportedRoute,
  normalizeUrl,
  sameServerOrigin,
} from "./api";
import { promptInputText } from "./composer-text";
import { normalizeWorkdir, relPath, workdirAbs } from "./workdir-model";
import { moveBundledServer, readBundledBind, saveClientStateMirror, startBundledServer, type LocalBind, type LocalServerInfo } from "./local-server";
import {
  buildClientTransfer,
  mergeTransferServers,
  readTransferBackup,
  replaceTransferServers,
  saveTransferBackup,
  type ClientTransferBundle,
} from "./client-transfer";
import { compat, compareVersions, type Compat, type ServerVersions } from "./protocol";
import { serverUpdater } from "./server-update.svelte";
import { hostOf, uid } from "./format";
import { chatRecovered, invalidateChat, recoverChat } from "./chat-recovery";
import { ChatState, type Outgoing } from "./chat.svelte";
import { ExtensionRequests } from "./extension-requests.svelte";
import { backupServers, restoreServers } from "./server-backup";
import { mergeServers, replaceServers } from "./configuration-servers";

/** How many off-screen transcripts stay loaded so switching back to them is instant. */
const KEEP_CHATS = 8;
import { ServerLink, type NetState as LinkNet } from "./server-link.svelte";
import { applyLinkEvent, applyLiveEvent } from "./server-link-model";
import { dropListCache } from "./list-cache";
import { viewport } from "./viewport.svelte";
import { capturePlacement, restoredOrder, type ClosedPlacement } from "./closed-placement";
import { readRecentChats } from "./recent-chats";
import { projectLabel } from "./rail-model";
import { barProjectRoot } from "./bar-dirs";
import { SCHEDULED_DIR, isScheduledDir, nestedCloseIds, scheduledDir, sidebarDirs, tabOf, tabPanes, workDir, type DirBlock, type Tab } from "./nav";
import { flattenBlocks, manualRoot, sidebarTree, projectKey, projectLanding, withEmptyProjects, type SidebarBlock } from "./projects";
import { branchKey, collectSidebarFoldTargets, connectionState, dirKey, hiddenByFolder, nestKey, rowFolds, sidebarFoldSummary, unreachable, type SidebarFoldServer } from "./sidebar-model";
import { MAX_PANES, append, filterPanes, has as layoutHas, pair, panesOf, place, remove as layoutRemove, replaceSession, worthKeeping, type Layout, type Zone } from "./layout";
import { findPreset, type LayoutPreset, type LayoutPresetId } from "./layout-presets";
import { extensions } from "./extensions/host.svelte";
import { extensionUpdates } from "./extension-updates.svelte";
import { notificationPlatform, notifications } from "./notifications";
import { markSyncDirty, seedSyncKey, ServerSettingsSync } from "./server-settings";
import { ServerExtensionStore } from "./extensions/server-store";
import { IdleExtensionStores } from "./idle-extension-stores.svelte";
import { ServerExtensionFeed } from "./server-extension-feed.svelte";
import type { PairingLink } from "./pairing";
import { CloseGuard } from "./close-guard.svelte";
import { ClosedSessionStack, reopenLastClosedSession, type ClosedSessionEntry } from "./closed-sessions";
import { decideCloseHold, newCloseRisk, SessionCloseGuard, type CloseHoldInfo } from "./session-close-guard.svelte";
import { sessionTitle } from "./session-title";
import { PairingFlow } from "./pairing-flow.svelte";
import { getLang, getLangPref, onLangChange, setLangPref, setRemotePacks, t } from "./i18n";
import { queuedShown, type QueuedItem } from "./queue";
import { graphRuns } from "./graph-runs.svelte";
import { fetchLocalePacks } from "./locale-sync";
import { configureUiEnv } from "./ui-env.svelte";
import { groupNameFor } from "./group-name";
import { buildMentionIndex, planMentionAction, type MentionIndex, type MentionTarget, type PeekTarget, type RemoteMentionSource } from "./peers";
import { resolveSessionOpen } from "./ux-prefs";
import { activityOf, activitySummary, mostUrgent, type Activity } from "./activity";
import { parseConfiguration, type ConfigurationDocument } from "./extensions/configuration";
import { rehydrateSettingsFromDurable } from "./durable-storage";
import { readChoices, updateChoice } from "./composer/next-connections";
import { hasDraft, initDraftState, refreshDraftState } from "./composer/draft-state.svelte";
import { K, read, remove, write } from "./persist";
import { Preferences } from "./prefs.svelte";
import { DevicePrefsLink } from "./device-prefs.svelte";
import { ServerPrefs, serverPrefKeys, type NotificationPolicy } from "./server-prefs.svelte";
import { Feedback, type Notice, type Toast } from "./feedback.svelte";
import { inWindow, routeWindow } from "./session-windows.svelte";
import { watchWake } from "./store/wake";
import { canScheduleSession, handoffOrSwitch, isAcpChat, isAcpProvider, isAgentLocked, needsCliChatUpdate, sameAgentFamily } from "./agent-family";
import { AcpWarmer, needsEarlyPrepare } from "./acp-warm";
import { UiOverlayState, type DirPickerSpec, type MessageTarget, type RewindDialogTarget, type ViewerImage, type ViewerState, type SettingsTargetTab } from "./store/ui-overlay.svelte";
import { launchConnection, needsLaunchProfiles, readLaunchPrefs, resolveLaunch, type LaunchDefault, type LaunchPrefs } from "./session-launch";
import { applyDraftPatch, modelDefaultLevelOf, resolveDraftFallback, shouldAdoptServerDefault, startingTierOf } from "./store/draft-model";
import { clampServiceTier } from "./service-tier";
import { clampThinkingLevel } from "./thinking";
import { canAddToGroup, findSessionNeighbour, stripSessionFromGroups } from "./store/groups-ops";
import { parseAppBackup } from "./store/configuration-ops";
import { cueBackgroundEvent, handleMediaEvent, handleOpenServerEvent } from "./store/event-handler";
import type { SettingsFocus } from "./settings-focus";
import { SidebarState, reorder } from "./sidebar.svelte";
import { summarizeSchedules } from "./schedules";
import { ScheduleBook } from "./schedule-book.svelte";
import { GoalBook } from "./goal-book.svelte";
import { setGoalActivity } from "./activity";
import { goalActivity } from "./goals";
import { unowned } from "./unowned.svelte";
import { isTerminalId, type TerminalInfo, type TerminalSupport } from "./terminal";
import type {
  Group,
  DefaultModelSelection,
  PipayaEvent,
  FileRef,
  ImageBlock,
  ModelInfo,
  ProviderInfo,
  RewindMode,
  RewindResult,
  SendMode,
  Session,
  SessionDetail,
  ToolInfo,
  UploadFile,
  WorkspaceInfo,
  WorkdirInfo,
  ToolsInfo,
} from "./types";

export type NetState = LinkNet;
/** What a closed server reads as: shared and empty, so a getter never hands out something to write into. */
const NONE: never[] = [];
const NONE_MAP: Record<string, never> = {};
export type { ThemePref } from "./prefs.svelte";
export type { Toast, Notice } from "./feedback.svelte";
export { NOTICE_MS, NOTICE_MAX } from "./feedback.svelte";
export { SIDEBAR_W } from "./sidebar.svelte";
export type { PaletteItem, PaletteSpec, Draft, Server } from "./store-model";
export { defaultServerUrl } from "./store-model";
import { draftFromDefault, loadServers, normalizeThinking, pinLocal, readDraft } from "./store-model";
import type { Draft, PaletteSpec, Server } from "./store-model";
import type { ServiceTier } from "./types";
import type { CliFault, SettingsProblem } from "./settings-problems";
import { draftStorageKey, freshDraft, forgetDraft, resetDraftCache } from "./composer/saved-drafts";
import { forgetMemoryDraft } from "./composer/memory-drafts";
import { forgetAttachments } from "./composer/saved-attachments";
import { supportsMarkedMedia } from "./composer/media-attachments";
import { forgetMessageScroll, messageScroll } from "./chat-scroll";
import { forgetGraphPin, forgetServerGraphPins, transferGraphPin } from "./graph-pins";
import { buildClearedSessionInput } from "./store/clear-session";
import { revokeServerIconImages } from "./model-icon-image";
import { workspaceViewer } from "./workspace-viewer.svelte";

const watchLayers = createSubscriber(update => onModalStackChange(update));
const NO_DIRS: DirBlock[] = [];
const NO_BLOCKS: SidebarBlock[] = [];

/** A rewind toast that also says how many files the server kept no snapshot of (they stay exactly as they are). */
function withLeftAsIs(msg: string, count: number): string {
  if (count <= 0) return msg;
  return `${msg}${msg.endsWith(".") ? " " : ". "}${t("파일 {n}개는 체크포인트가 없어 그대로 두었습니다.", { n: count })}`;
}

export interface SendingState {
  /** Upload progress 0..1 when uploading attachments, or null before the first progress event. */
  progress: number | null;
  loaded: number;
  total: number;
  /** True once upload bytes finished reaching the server and we are awaiting its 202 response. */
  waiting: boolean;
  /** True when this send carries images or files (drives the composer upload progress row). */
  hasAttachments: boolean;
  /** True after a short anti-flicker delay (150 ms) so instant LAN uploads do not flash the toolbar. */
  visible: boolean;
  cancel: () => void;
  cancelCatalogWait?: () => void;
}

type LaunchFocus = { server: string | null; focus: string | null; peek: PeekTarget | null };
type PendingLaunch = { link: ServerLink; seq?: number; edit?: boolean; reclaim?: () => void };

type ForkRemoval = { snapshot: SessionDetail["forkSource"]; tail: number; unchanged: () => boolean };

class AppStore {
  servers = $state<Server[]>(loadServers());
  serverId = $state<string | null>(null);
  /** Transient UI overlays, modals, graph view, cross-component ticks, and one-shot composer handoffs. */
  readonly ui = new UiOverlayState();
  /** Add-server / edit-server dialog: `null` = closed, `"new"` = add, otherwise the id being edited. */
  get serverForm(): string | "new" | null { return this.ui.serverForm; }
  set serverForm(v: string | "new" | null) { this.ui.serverForm = v; }
  get rewindDialog(): RewindDialogTarget | null { return this.ui.rewindDialog; }
  set rewindDialog(v: RewindDialogTarget | null) { this.ui.rewindDialog = v; }
  /** Every saved server, kept live (lists, models, activity) by its own event stream; the open one is only the one in view. */
  links = $state<Record<string, ServerLink>>({});
  /** The link of the server in view. */
  get link(): ServerLink | null {
    return (this.serverId && this.links[this.serverId]) || null;
  }
  /* What the open server holds is read from its link (every server is kept live, see ServerLink); these are the open one's. */
  get net(): NetState {
    return this.link?.net ?? "idle";
  }
  /** What the open server said about its version on connect (`/health`), or null before that. */
  get serverVersions(): ServerVersions | null {
    return this.link?.versions ?? null;
  }
  /** The open server needs a newer app (`update-app`) or is older than this app (`update-server`). */
  get compat(): Compat {
    return this.net === "incompatible" ? "update-app" : compat(this.serverVersions);
  }
  get netError(): string {
    return this.link?.netError ?? "";
  }

  /** Active (not closed) sessions only. */
  get sessions(): Session[] {
    return this.link?.data.sessions ?? NONE;
  }
  set sessions(v: Session[]) {
    if (this.link) this.link.data.sessions = v;
  }
  /** Closed sessions cached in the background for read-only `@mention` previews and hover cards. */
  get closedSessions(): Session[] {
    return this.link?.data.closedSessions ?? NONE;
  }
  set closedSessions(v: Session[]) {
    if (this.link) this.link.data.closedSessions = v;
  }
  /** The tab overview (the folder's tabs as a grid of cards, behind the tab count button) is open. */
  get tabOverview(): boolean { return this.ui.tabOverview; }
  set tabOverview(v: boolean) { this.ui.tabOverview = v; }
  /** The server whose conversation list (close / delete) is open, or null. */
  get sessionsDialog(): string | null { return this.ui.sessionsDialog; }
  set sessionsDialog(v: string | null) { this.ui.sessionsDialog = v; }
  /** Narrows the open conversation list to one folder (`cwd`). */
  get sessionsFilter(): { cwd?: string } | null { return this.ui.sessionsFilter; }
  set sessionsFilter(v: { cwd?: string } | null) { this.ui.sessionsFilter = v; }
  openSessions(serverId: string, filter: { cwd?: string } | null = null) {
    this.ui.openSessions(serverId, filter);
  }
  /** Workspace root on the server; every session lives in a working directory under it. */
  get workspace(): WorkspaceInfo | null {
    return this.link?.workspace ?? null;
  }
  set workspace(v: WorkspaceInfo | null) {
    if (this.link) this.link.workspace = v;
  }
  /** Directory the next new chat starts in: "." = the server's default, else a path relative to it or absolute */
  workdir = $state(".");
  /** The server's default working directory setting (null on servers from before it existed) */
  get workdirInfo(): WorkdirInfo | null {
    return this.link?.workdirInfo ?? null;
  }
  set workdirInfo(v: WorkdirInfo | null) {
    if (this.link) this.link.workdirInfo = v;
  }
  /** Agent tools the user can switch off / always-on ones / the ones switched off; saved on the server */
  get toolsInfo(): ToolsInfo | null {
    return this.link?.toolsInfo ?? null;
  }
  set toolsInfo(v: ToolsInfo | null) {
    if (this.link) this.link.toolsInfo = v;
  }
  /** Open the directory picker */
  get dirPicker(): boolean { return this.ui.dirPicker; }
  set dirPicker(v: boolean) { this.ui.dirPicker = v; }
  /** Custom directory picker modal target */
  get customDirPicker(): DirPickerSpec | null { return this.ui.customDirPicker; }
  set customDirPicker(v: DirPickerSpec | null) { this.ui.customDirPicker = v; }
  /** Images open in the full-screen viewer (null = closed) */
  get viewer(): ViewerState | null { return this.ui.viewer; }
  set viewer(v: ViewerState | null) { this.ui.viewer = v; }

  openImage(images: ViewerImage[], index = 0) {
    this.ui.openImage(images, index);
  }
  /** Stars and the notification delay of the open server (server scope: shared with every client of that server). */
  private readonly serverPrefs = new ServerPrefs((key) => this.settingsSync?.changed(key), () => this.models);
  get favModels() { return this.serverPrefs.favModels; }
  get favDirs() { return this.serverPrefs.favDirs; }
  get favSkills() { return this.serverPrefs.favSkills; }
  isFavSkill(name: string) { return this.serverPrefs.isFavSkill(name); }
  toggleFavSkill(name: string) { this.serverPrefs.toggleFavSkill(name); }
  moveFavSkill(name: string, dir: -1 | 1, visibleKeys?: readonly string[]) { this.serverPrefs.moveFavSkill(name, dir, visibleKeys); }
  /** Minutes an unread PC notification waits before the phone is pushed too (server scope: the server acts on it) */
  get escalateMinutes() { return this.serverPrefs.escalateMinutes; }
  setEscalateMinutes(minutes: number) { this.serverPrefs.setEscalateMinutes(minutes); }
  get quietPeers() { return this.serverPrefs.quietPeers; }
  setQuietPeers(on: boolean) { this.serverPrefs.setQuietPeers(on); }
  /** Read the cached notification policy (`quietPeers` / `escalateMinutes`) for any server (open or selected in Settings). */
  notificationPolicy(serverId: string): NotificationPolicy {
    return this.serverPrefs.notificationPolicyFor(serverId);
  }
  /** Fetch the latest server-side `notificationPolicy` for `serverId` (no-op for the open server which stays synced via `settingsSync`). */
  async loadNotificationPolicy(serverId: string, signal?: AbortSignal): Promise<NotificationPolicy> {
    if (serverId === this.serverId) return this.serverPrefs.notificationPolicyFor(serverId);
    const api = this.links[serverId]?.api ?? (() => {
      const s = this.servers.find((x) => x.id === serverId);
      return s ? new Api({ baseUrl: s.baseUrl, token: s.token }) : null;
    })();
    if (!api) throw new Error(t("서버에 연결할 수 없습니다"));
    return this.serverPrefs.loadRemoteNotificationPolicy(serverId, api, signal);
  }
  /** Update `notificationPolicy` for `serverId` (uses `settingsSync` for the open server, direct PUT for another server). */
  async saveNotificationPolicy(serverId: string, patch: Partial<NotificationPolicy>): Promise<NotificationPolicy> {
    if (serverId === this.serverId) {
      return this.serverPrefs.setNotificationPolicyFor(serverId, patch);
    }
    const api = this.links[serverId]?.api ?? (() => {
      const s = this.servers.find((x) => x.id === serverId);
      return s ? new Api({ baseUrl: s.baseUrl, token: s.token }) : null;
    })();
    if (!api) throw new Error(t("서버에 연결할 수 없습니다"));
    return this.serverPrefs.saveRemoteNotificationPolicy(serverId, api, notifications.id, patch);
  }
  get favModelList() { return this.serverPrefs.favModelList; }
  isFavModel(provider: string, id: string) { return this.serverPrefs.isFavModel(provider, id); }
  toggleFavModel(provider: string, id: string) { this.serverPrefs.toggleFavModel(provider, id); }
  moveFavModel(provider: string, id: string, dir: -1 | 1, visibleKeys?: readonly string[]) { this.serverPrefs.moveFavModel(provider, id, dir, visibleKeys); }
  isFavDir(path: string) { return this.serverPrefs.isFavDir(path); }
  toggleFavDir(path: string) { this.serverPrefs.toggleFavDir(path); }
  /** Picker overlay opened by a slash command. */
  get palette(): PaletteSpec | null { return this.ui.palette; }
  set palette(v: PaletteSpec | null) { this.ui.palette = v; }
  /** Bumped by /model to open the model picker. */
  get modelPickerTick(): number { return this.ui.modelPickerTick; }
  set modelPickerTick(v: number) { this.ui.modelPickerTick = v; }
  /** Bumped by the "queue message" shortcut: the focused composer queues its input. */
  get queueSendTick(): number { return this.ui.queueSendTick; }
  set queueSendTick(v: number) { this.ui.queueSendTick = v; }
  get scheduleSendTick(): number { return this.ui.scheduleSendTick; }
  set scheduleSendTick(v: number) { this.ui.scheduleSendTick = v; }
  /** Bumped by the "find in chat" shortcut; the focused pane opens its search bar. */
  get findTick(): number { return this.ui.findTick; }
  set findTick(v: number) { this.ui.findTick = v; }
  /** Bumped when the open server reports a model-connection change (any client) */
  get configTick(): number { return this.ui.configTick; }
  set configTick(v: number) { this.ui.configTick = v; }
  /** Bumped when the open server reports a voice-input change (settings saved or a connection test run on any device) */
  get voiceTick(): number { return this.ui.voiceTick; }
  set voiceTick(v: number) { this.ui.voiceTick = v; }
  /** Model new chats start with on this server (saved default, else the server's startup default) */
  get serverDefault(): DefaultModelSelection | null {
    return this.link?.serverDefault ?? null;
  }
  set serverDefault(v: DefaultModelSelection | null) {
    if (this.link) this.link.serverDefault = v;
  }
  get sessionsLoaded(): boolean {
    return this.link?.loaded ?? false;
  }
  /** Until the first snapshot resolves this id, null is not a writable new chat. */
  private restoreTarget = $state<string | null>(null);
  get restoringPane(): boolean {
    return !this.activeId && !!this.restoreTarget;
  }
  /** The focused session: what commands, shortcuts and the header act on. */
  activeId = $state<string | null>(null);
  /** The session that had the focus before this one: the target of "back to the previous conversation". */
  previousId: string | null = null;
  /** The server `previousId` belongs to: going back may cross to another server. */
  previousServer: string | null = null;
  /** Remember the focused pane as the one to go back to (before something else takes the focus). */
  private rememberPrevious() {
    if (!this.activeId) return;
    this.previousId = this.activeId;
    this.previousServer = this.serverId;
  }
  /** Open chats ordered by actual visits, independent of the Back/Forward cursor. */
  recentChats = $state.raw<{ server: string; id: string; at: number }[]>(readRecentChats(read("pipaya.recentChats", [])));

  private recordChatVisit(id: string) {
    const server = this.serverId;
    if (!server || !this.link?.sessionById.has(id)) return;
    const next = [{ server, id, at: Date.now() }, ...this.recentChats.filter((x) => x.server !== server || x.id !== id)].slice(0, 50);
    this.recentChats = next;
    write("pipaya.recentChats", next);
  }

  /** Transcripts of every session on screen: the focused one, plus all panes of the open group. */
  chats = $state.raw<Record<string, ChatState>>({});
  /** Session groups of the open server: named split-window layouts, stored on the server. */
  get groups(): Group[] {
    return this.link?.data.groups ?? NONE;
  }
  set groups(v: Group[]) {
    if (this.link) this.link.data.groups = v;
  }
  /** Shared lookup from `@name` (active session, group, closed session, or `@server/session`) to the target it opens. */
  mentionIndex: MentionIndex = $derived.by(() => {
    const remotes: RemoteMentionSource[] = [];
    for (const s of this.servers) {
      if (s.id === this.serverId) continue;
      const link = this.links[s.id];
      if (!link) continue;
      remotes.push({
        serverId: s.id,
        handle: this.serverLabel(s),
        sessions: link.data.sessions,
        closedSessions: link.data.closedSessions,
      });
    }
    return buildMentionIndex(this.sessions, this.groups, {
      closedSessions: this.closedSessions,
      remotes,
    });
  });

  /** Memoized mention indexes per remote server (groups omitted: groups only open on the active server). */
  private remoteMentionIndices: Map<string, MentionIndex> = $derived.by(() => {
    const out = new Map<string, MentionIndex>();
    for (const s of this.servers) {
      if (s.id === this.serverId) continue;
      const link = this.links[s.id];
      if (!link) continue;
      const remotes: RemoteMentionSource[] = [];
      for (const otherSrv of this.servers) {
        if (otherSrv.id === s.id) continue;
        const other = this.links[otherSrv.id];
        if (!other) continue;
        remotes.push({
          serverId: otherSrv.id,
          handle: this.serverLabel(otherSrv),
          sessions: other.data.sessions,
          closedSessions: other.data.closedSessions,
        });
      }
      out.set(
        s.id,
        buildMentionIndex(link.data.sessions, [], {
          closedSessions: link.data.closedSessions,
          remotes,
        }),
      );
    }
    return out;
  });

  /** Look up a memoized mention index scoped to a specific server (used by read-only remote-server previews). */
  mentionIndexOf(serverId: string | null | undefined): MentionIndex {
    if (!serverId || serverId === this.serverId) return this.mentionIndex;
    return this.remoteMentionIndices.get(serverId) ?? this.mentionIndex;
  }

  /** Live activity of a mention target (open session on any connected server, or most urgent pane in a group). */
  mentionActivity(target: MentionTarget): Activity {
    if (target.kind === "group") {
      const link = this.link;
      if (!link) return "idle";
      const g = link.data.groups.find((x) => x.id === target.id);
      if (!g) return "idle";
      return mostUrgent(panesOf(g.layout).filter((id) => link.sessionById.has(id)).map((id) => activityOf(link.data, id)));
    }
    if (target.closed) return "idle";
    const sid = target.server ?? this.serverId;
    const link = sid ? this.links[sid] : undefined;
    if (!link || !link.sessionById.has(target.id)) return "idle";
    return activityOf(link.data, target.id);
  }

  private pushPeekHistory(stack: PeekTarget[], prev: PeekTarget | null): PeekTarget[] {
    if (!prev) return stack;
    const top = stack[stack.length - 1];
    if (top && top.server === prev.server && top.session === prev.session) return stack;
    const next = [...stack, prev];
    return next.length > 20 ? next.slice(next.length - 20) : next;
  }

  /**
   * Open the session or group named by a mention chip, closing the queue modal if it was opened from there.
   * Callers from click handlers pass `{ mod: e.ctrlKey || e.metaKey }` so the user's `prefs.mentionClick` setting
   * controls plain clicks while `Ctrl`/`⌘`+click triggers the opposite behavior (closed sessions stay read-only on
   * plain clicks). Menu actions pass explicit `{ direct: true | false }` to override the preference.
   */
  openMention(target: MentionTarget, opts: { direct?: boolean; mod?: boolean } = {}) {
    if (this.queueDialog) this.queueDialog = null;
    const targetServer = target.kind === "session" ? (target.server ?? this.serverId) : this.serverId;
    const targetSession = target.kind === "session" && targetServer ? this.sessionAny(target.id, targetServer) : undefined;
    const resolvedTarget: MentionTarget =
      target.kind === "session" && targetSession
        ? { ...target, closed: targetSession.closed }
        : target;
    const direct =
      opts.direct !== undefined
        ? opts.direct
        : resolvedTarget.kind === "session" &&
          resolveSessionOpen(this.prefs.mentionClick, Boolean(opts.mod), { closed: resolvedTarget.closed }) === "open";
    if (this.conversation && target.kind === "session" && targetServer) {
      if (targetServer !== this.serverId || target.id !== this.conversation.session) {
        void this.showInMain(targetServer, target.id, !direct);
      }
      return;
    }
    const action = planMentionAction(resolvedTarget, {
      direct,
      graphOpen: this.graphOpen,
      serverId: this.serverId,
      graphPeek: this.graphPeek,
      chatPeek: this.ui.chatPeek,
      activeId: this.activeId,
      baseVisibleIds: this.baseVisibleIds,
      hasSession: resolvedTarget.kind === "session" && !!targetSession,
      hasGroup: resolvedTarget.kind === "group" && this.groups.some((g) => g.id === resolvedTarget.id),
    });
    switch (action.type) {
      case "noop":
        return;
      case "openGroup":
        this.ui.closeChatPeek();
        this.openTab(action.id);
        return;
      case "openSession":
        this.ui.closeChatPeek();
        if (action.leaveGraph) {
          this.graphFrom = null;
          this.graphOpen = false;
          this.ui.closePeek();
        }
        if (action.server && action.server !== this.serverId) {
          void this.openAnyOn(action.server, action.id);
        } else {
          void this.openAny(action.id);
        }
        return;
      case "graphPeek":
        void this.peekChat(action.server, action.id, { pushHistory: true });
        return;
      case "closeChatPeek":
        this.ui.closeChatPeek();
        if (action.focusId) void this.openSession(action.focusId, false, false);
        return;
      case "chatPeek": {
        const prev = this.ui.chatPeek;
        if (prev && (prev.server !== action.server || prev.session !== action.id)) {
          this.ui.chatPeekHistory = this.pushPeekHistory(this.ui.chatPeekHistory, prev);
        }
        this.ui.chatPeek = { server: action.server, session: action.id };
        return;
      }
    }
  }

  /** Close blocking modal dialogs so a direct navigation from a notice or OS notification reveals the target chat. */
  dismissOverlaysForNavigation() {
    this.ui.closeBlockingOverlays();
    this.queueDialog = null;
    this.filePreview = null;
  }

  /**
   * Open a session from a floating toast notice according to `prefs.noticeClick` (inverted when `mod` is held;
   * `"restored"` notices default to direct navigation since the user just restored the chat to use it).
   * Peek mode reuses `openMention(..., { direct: false })` so graph view, split groups, and remote/closed sessions
   * all follow the same quick-modal rules without mounting a duplicate live pane. If the session isn't loaded locally
   * yet (e.g., an unloaded remote server), fall through to direct navigation instead of dropping the click.
   */
  openNoticeSession(sessionId: string, server?: string, mod = false, tone?: Notice["tone"]) {
    const targetServer = server ?? this.serverId;
    const s = targetServer ? this.sessionAny(sessionId, targetServer) : undefined;
    const pref = tone === "restored" ? "open" : this.prefs.noticeClick;
    const mode = resolveSessionOpen(pref, mod, { closed: s?.closed });
    if (mode === "peek" && s) {
      this.openMention(
        { kind: "session", id: sessionId, ...(server ? { server } : {}), ...(s.closed ? { closed: true } : {}) },
        { direct: false },
      );
      return;
    }
    this.dismissOverlaysForNavigation();
    if (server && server !== this.serverId) void this.openAnyOn(server, sessionId);
    else void this.openAny(sessionId);
  }
  /** Terminals open on the server (shells on its own OS), and what it supports; null support = not known (yet) */
  get terminals(): TerminalInfo[] {
    return this.link?.data.terminals ?? NONE;
  }
  set terminals(v: TerminalInfo[]) {
    if (this.link) this.link.data.terminals = v;
  }
  get terminalSupport(): TerminalSupport | null {
    return this.link?.terminalSupport ?? null;
  }

  get models(): ModelInfo[] {
    return this.link?.models ?? NONE;
  }
  get providers(): ProviderInfo[] {
    return this.link?.providers ?? NONE;
  }
  /** Settings of one server that no longer work (any server, not only the open one). */
  problemsOf(serverId: string): SettingsProblem[] {
    return this.links[serverId]?.problems ?? NONE;
  }
  /** How many settings problems all servers have together: the sidebar's settings button shows it. */
  get problemCount(): number {
    return this.servers.reduce((n, s) => n + this.issueCount(s.id), 0);
  }
  /** Agent CLI accounts of a server whose CLI failed to start or died when last used. */
  cliFaultsOf(serverId: string): CliFault[] {
    return this.links[serverId]?.cliFaults ?? NONE;
  }
  /** Everything a server's settings badge counts: broken model choices and broken agent CLIs. */
  issueCount(serverId: string): number {
    return this.problemsOf(serverId).length + this.cliFaultsOf(serverId).length;
  }
  get tools(): ToolInfo[] {
    return this.link?.tools ?? NONE;
  }

  get running(): Record<string, boolean> {
    return this.link?.data.running ?? NONE_MAP;
  }
  /** The grouped session shown full-size in its group for a moment (Esc returns to the grid) */
  zoomId = $state<string | null>(null);
  /** A drawer can already cover the chat before touchend commits its open state. */
  drawerDragging = $state(false);
  /** Groups in "full" mode (kept on this device): one pane fills the group and a strip under the header picks the pane. */
  fullGroups = $state<string[]>(read<string[]>(K.fullGroups, []));
  get awaiting(): Record<string, number> {
    return this.link?.data.awaiting ?? NONE_MAP;
  }
  get unread(): Record<string, boolean> {
    return this.link?.data.unread ?? NONE_MAP;
  }
  /** Sessions whose last run ended in an error and have not been looked at yet */
  get failed(): Record<string, boolean> {
    return this.link?.data.failed ?? NONE_MAP;
  }

  draft = $state<Draft>(readDraft());

  /** Theme, sound and shortcuts of this device. */
  readonly prefs = new Preferences();
  /** Reports this device's own preferences to every server and applies a change an agent queued for it. */
  readonly devicePrefs = new DevicePrefsLink(
    {
      prefs: this.prefs,
      launchDefault: (serverId) => this.launchPrefsOf(serverId).default,
      setLaunchDefault: (serverId, value) => this.setLaunchDefault(serverId, value),
    },
    () => notifications.id,
    (text) => this.toast(text, "info", undefined, { label: t("설정 열기"), run: () => this.openSettings() }),
  );
  /** Toasts and done-notices. */
  readonly feedback = new Feedback();
  /** Drawer, width, folded nodes, dragged order. */
  readonly sidebar = new SidebarState();
  /** Scheduled tasks per server as the sidebar shows them (the button's count, the clock on a conversation). */
  readonly schedules = new ScheduleBook();
  /** Per-session goals per server (sidebar/tab corner marks, composer queue row, activity state). */
  readonly goals = new GoalBook();

  /** Text the composer should pick up once (edit-and-branch). */
  get prefill(): string | null { return this.ui.prefill; }
  set prefill(v: string | null) { this.ui.prefill = v; }
  /** Text to put into the composer at the caret, once: voice input's transcript (a plain append would add a line break). */
  get insertText(): { paneId: string; text: string } | null { return this.ui.insertText; }
  set insertText(v: { paneId: string; text: string } | null) { this.ui.insertText = v; }
  /**
   * Live dictation in a composer: everything heard so far in this recording, rewritten as words arrive. The composer
   * shows it after the text that was there when the recording began; null when no live dictation is running.
   */
  get liveText(): { paneId: string; text: string } | null { return this.ui.liveText; }
  set liveText(v: { paneId: string; text: string } | null) { this.ui.liveText = v; }
  /** Message the next prompt answers (the Reply button); the composer shows it as a badge and quotes it on send. */
  get replyTo(): { text: string; who?: string } | null { return this.ui.replyTo; }
  set replyTo(v: { text: string; who?: string } | null) { this.ui.replyTo = v; }
  get settingsOpen(): boolean { return this.ui.settingsOpen; }
  set settingsOpen(v: boolean) { this.ui.settingsOpen = v; }
  /** Skills dialog (opened from the footer badge or a /skill:name chip). cwd decides which project's skills; sessionId marks the ones that conversation already uses; skill opens that skill's viewer directly. */
  get skillsDialog(): { cwd: string; sessionId: string | null; skill?: string } | null { return this.ui.skillsDialog; }
  set skillsDialog(v: { cwd: string; sessionId: string | null; skill?: string } | null) { this.ui.skillsDialog = v; }
  /** Bumped when any client changes a skill, so footers and dialogs re-read it. */
  get skillsTick(): number { return this.ui.skillsTick; }
  set skillsTick(v: number) { this.ui.skillsTick = v; }
  openSkills(sessionId: string | null = this.activeId, skill?: string) {
    if (!this.api) return;
    this.ui.skillsDialog = { cwd: this.session(sessionId)?.cwd ?? this.workdirAbs, sessionId, ...(skill ? { skill } : {}) };
  }
  /** MCP servers dialog (opened from the footer badge). */
  get mcpDialog(): boolean { return this.ui.mcpDialog; }
  set mcpDialog(v: boolean) { this.ui.mcpDialog = v; }
  /** Bumped when an MCP server is changed or connects/disconnects, so footers and the dialog re-read it. */
  get mcpTick(): number { return this.ui.mcpTick; }
  set mcpTick(v: number) { this.ui.mcpTick = v; }
  /** Bumped by `schedules_updated`; the scheduled-tasks list reads it to refetch. */
  get schedulesTick(): number { return this.ui.schedulesTick; }
  set schedulesTick(v: number) { this.ui.schedulesTick = v; }
  /** Bumped by `goals_updated` and server reconnects (GoalBook itself follows every server directly). */
  get goalsTick(): number { return this.ui.goalsTick; }
  set goalsTick(v: number) { this.ui.goalsTick = v; }
  async startWithSettings(id: string, serverId = this.serverId) {
    const link = serverId && this.links[serverId];
    if (!link || !link.sessionById.has(id)) return;
    const task = this.beginLaunch(link, `copy:${id}`, t("새 대화를 만드는 중…"));
    if (!task) return;
    try {
      const made = await link.api.copySettings(id);
      if (this.links[link.id] !== link) return;
      if (!link.data.sessions.some(s => s.id === made.id)) link.data.sessions.unshift(made);
      if (task.current()) await this.openAnyOn(link.id, made.id, false);
    } catch (e) {
      this.probeIfNetwork(link, e);
      this.fail(e, t("새 대화를 만들지 못했습니다"));
    } finally { task.finish(); }
  }

  openSessionSettings(id: string, serverId = this.serverId) {
    if (serverId && this.sessionAny(id, serverId)) this.ui.sessionSettings = { serverId, id };
  }
  openResults(id: string, at?: MessageTarget) {
    if (this.serverId && this.activeId === id && !this.chatPeek) this.ui.resultsDialog = { id, serverId: this.serverId, at };
  }
  openChatMedia(id: string, serverId = this.serverId, at?: MessageTarget) {
    if (serverId && this.sessionAny(id, serverId)) this.ui.mediaDialog = { serverId, id, at };
  }
  /** Open a conversation at one message; its message list does the scrolling once the transcript is there. */
  async jumpToMessage(serverId: string, id: string, target: MessageTarget) {
    this.ui.messageJump = { ...target, serverId, id, at: Date.now() };
    // a conversation's own window already shows it
    if (this.conversation?.session !== id) await this.openAnyOn(serverId, id);
  }
  /** Session whose goal edit dialog is open. null = closed. */
  get goalDialog(): string | null { return this.ui.goalDialog; }
  set goalDialog(v: string | null) { this.ui.goalDialog = v; }
  openGoal(id: string | null = this.activeId) {
    this.ui.openGoal(id);
  }
  /**
   * The graph view (every server's chats, their models and subagents) shown in place of the conversation. Opening a
   * conversation, a new chat or a terminal leaves it (`openIn`, `openSession`, `newChat`); Ctrl+G toggles it.
   */
  get graphOpen(): boolean { return this.ui.graphOpen; }
  set graphOpen(v: boolean) { this.ui.graphOpen = v; }
  /** The conversation the graph was opened from, so the toggle can go back to it. */
  get graphFrom(): { server: string; session: string } | null { return this.ui.graphFrom; }
  set graphFrom(v: { server: string; session: string } | null) { this.ui.graphFrom = v; }
  /**
   * The graph view's quick look: the chat shown in a dialog over the graph. It is the real conversation (the pane, its
   * input and status line), opened on its server the usual way while the graph stays up; the graph remembers where the
   * user came from (`graphFrom`) and goes back there when it closes.
   */
  get graphPeek(): PeekTarget | null { return this.ui.graphPeek; }
  set graphPeek(v: PeekTarget | null) {
    this.ui.graphPeek = v;
    if (!v) this.ui.graphPeekHistory = [];
  }
  get graphPeekHistory(): PeekTarget[] { return this.ui.graphPeekHistory; }
  async peekChat(server: string, session: string, opts: { pushHistory?: boolean } = {}) {
    const prev = this.ui.graphPeek;
    if (opts.pushHistory && prev && (prev.server !== server || prev.session !== session)) {
      this.ui.graphPeekHistory = this.pushPeekHistory(this.ui.graphPeekHistory, prev);
    } else if (!opts.pushHistory) {
      this.ui.graphPeekHistory = [];
    }
    this.ui.graphPeek = { server, session };
    // A closed session stays read-only inside the graph modal without switching server/activeId.
    const link = this.links[server];
    if (link && !link.sessionById.has(session) && link.closedSessionById.has(session)) return;
    // the chat's own server becomes the open one (its transcript, composer and status read from it)
    if (server !== this.serverId || this.net === "idle") {
      write(`${K.active}.${server}`, session);
      this.openServer(server, true);
      return; // attach opens the remembered session once connected (with the graph kept open: see openSession)
    }
    await this.openSession(session, false, false);
  }
  graphPeekBack() {
    while (this.ui.graphPeekHistory.length) {
      const prev = this.ui.graphPeekHistory[this.ui.graphPeekHistory.length - 1]!;
      this.ui.graphPeekHistory = this.ui.graphPeekHistory.slice(0, -1);
      if (this.sessionAny(prev.session, prev.server)) {
        this.ui.graphPeek = prev;
        const link = this.links[prev.server];
        if (link?.sessionById.has(prev.session)) {
          if (prev.server !== this.serverId || this.net === "idle") {
            write(`${K.active}.${prev.server}`, prev.session);
            this.openServer(prev.server, true);
          } else {
            void this.openSession(prev.session, false, false);
          }
        }
        return;
      }
    }
  }
  closePeek() {
    this.ui.closePeek();
  }
  /** Quick-look session modal opened over the chat view (null = closed). */
  get chatPeek(): PeekTarget | null { return this.ui.chatPeek; }
  set chatPeek(v: PeekTarget | null) {
    this.ui.chatPeek = v;
    if (!v) this.ui.chatPeekHistory = [];
  }
  get chatPeekHistory(): PeekTarget[] { return this.ui.chatPeekHistory; }
  chatPeekBack() {
    while (this.ui.chatPeekHistory.length) {
      const prev = this.ui.chatPeekHistory[this.ui.chatPeekHistory.length - 1]!;
      this.ui.chatPeekHistory = this.ui.chatPeekHistory.slice(0, -1);
      if (this.sessionAny(prev.session, prev.server)) {
        this.ui.chatPeek = prev;
        return;
      }
    }
  }
  closeChatPeek() {
    this.ui.closeChatPeek();
  }
  /** Session id of `chatPeek` ONLY when it is a live (open) session on the current server. */
  get liveChatPeekId(): string | null {
    const p = this.ui.chatPeek;
    if (!p || p.server !== this.serverId) return null;
    return this.session(p.session) ? p.session : null;
  }
  /** The session currently holding user focus for slash commands/input: a live chat peek modal when open, otherwise `activeId`. */
  get focusedSessionId(): string | null {
    return this.conversation?.session ?? this.liveChatPeekId ?? this.activeId;
  }

  toggleGraph(open = !this.ui.graphOpen) {
    if (open === this.ui.graphOpen) return;
    if (open) {
      this.ui.closeChatPeek();
      this.ui.graphFrom = this.serverId && this.activeId ? { server: this.serverId, session: this.activeId } : null;
      this.ui.graphOpen = true;
      this.sidebar.open = false;
      return;
    }
    this.ui.graphOpen = false;
    this.ui.closePeek();
    // back to the chat the graph was opened from (a quick look may have opened others meanwhile)
    const from = this.ui.graphFrom;
    if (!from) return;
    if (from.server !== this.serverId) this.openIn(from.server, { session: from.session });
    else if (from.session !== this.activeId && this.shows(from.session)) void this.openSession(from.session, false, false);
  }
  /** The scheduled-tasks window opened from the sidebar (the open server's list and form), or false. */
  get schedulesDialog(): boolean { return this.ui.schedulesDialog; }
  set schedulesDialog(v: boolean) { this.ui.schedulesDialog = v; }

  get filesOpen(): boolean { return this.ui.filesOpen; }
  set filesOpen(v: boolean) { this.ui.filesOpen = v; }
  toggleFiles() { this.ui.filesOpen = !this.ui.filesOpen; }
  /** The session the scheduled-tasks page opens a new-task form for (set by a conversation's menu, taken by the page). */
  get scheduleFor(): string | null { return this.ui.scheduleFor; }
  set scheduleFor(v: string | null) { this.ui.scheduleFor = v; }
  get scheduleCreate(): string | null { return this.ui.scheduleCreate; }
  set scheduleCreate(v: string | null) { this.ui.scheduleCreate = v; }
  /** The task the scheduled-tasks page opens in its edit form (set by a row above the input, taken by the page). */
  get scheduleEdit(): string | null { return this.ui.scheduleEdit; }
  set scheduleEdit(v: string | null) { this.ui.scheduleEdit = v; }
  openMcp() {
    if (this.api) this.ui.mcpDialog = true;
  }
  /** Subagent roles dialog (`delegate` roles, opened from the footer). cwd decides which folder's project roles are listed. */
  get subagentsDialog(): { cwd: string } | null { return this.ui.subagentsDialog; }
  set subagentsDialog(v: { cwd: string } | null) { this.ui.subagentsDialog = v; }
  openSubagents(sessionId: string | null = this.activeId) {
    if (!this.api) return;
    this.ui.subagentsDialog = { cwd: this.session(sessionId)?.cwd ?? this.workdirAbs };
  }
  /** Extension commands dialog (`/prefix:name`, opened from the footer badge). cwd decides which folder's commands are listed. */
  get commandsDialog(): { cwd: string } | null { return this.ui.commandsDialog; }
  set commandsDialog(v: { cwd: string } | null) { this.ui.commandsDialog = v; }
  openCommands(sessionId: string | null = this.activeId) {
    if (!this.api) return;
    this.ui.commandsDialog = { cwd: this.memberDir(sessionId) ?? this.workdirAbs };
  }
  /** Built-in prompt templates dialog (`/prompt:<name>`, opened from the footer or settings). */
  get templatesDialog(): { cwd: string } | null { return this.ui.templatesDialog; }
  set templatesDialog(v: { cwd: string } | null) { this.ui.templatesDialog = v; }
  openTemplates(sessionId: string | null = this.activeId) {
    if (!this.api) return;
    this.ui.templatesDialog = { cwd: this.memberDir(sessionId) ?? this.workdirAbs };
  }
  /**
   * The section the settings window opens on. `"servers"` and `"agent"` are old links (the server list and the model
   * connection); `Settings` maps them to the sections they became, so a stored or linked value still lands somewhere.
   */
  get settingsTab(): SettingsTargetTab { return this.ui.settingsTab; }
  get settingsSeq(): number { return this.ui.settingsSeq; }
  set settingsTab(v: SettingsTargetTab) { this.ui.settingsTab = v; }
  /** The server whose sections the settings window opens on (`"new"` for the add form), or null for the open server. */
  get settingsServer(): string | "new" | null { return this.ui.settingsServer; }
  set settingsServer(v: string | "new" | null) { this.ui.settingsServer = v; }
  /** True when a section was asked for (not a plain open): on a phone it opens straight on that section instead of the list. */
  get settingsDirect(): boolean { return this.ui.settingsDirect; }
  set settingsDirect(v: boolean) { this.ui.settingsDirect = v; }
  /** One row to bring into view once the section opens (handed over once: the section that shows it clears it). */
  get settingsFocus(): SettingsFocus | null { return this.ui.settingsFocus; }
  set settingsFocus(v: SettingsFocus | null) { this.ui.settingsFocus = v; }
  openSettings(
    tab?: SettingsTargetTab,
    server: string | "new" | null = null,
    focus: SettingsFocus | null = null,
    onback?: () => void,
  ) {
    if (this.conversation) return this.toast(t("메인 창에서 사용하세요"), "info");
    this.ui.openSettings(tab, server, focus, onback);
  }
  /** Opens the scheduled-tasks page with a new-task form for this conversation. */
  openScheduleFor(sessionId: string) {
    if (!canScheduleSession(this.session(sessionId))) return;
    if (this.conversation) {
      this.scheduleFor = sessionId;
      this.schedulesDialog = true;
      return;
    }
    this.ui.openScheduleFor(sessionId);
  }
  openScheduleNew(serverId?: string | null) {
    const target = serverId ?? this.serverId;
    if (!target) return;
    this.ui.openScheduleNew(target, target !== this.serverId);
  }
  /** Opens the scheduled-tasks page with this task in the edit form. */
  openScheduleEdit(id: string) {
    if (this.conversation) {
      this.scheduleEdit = id;
      this.schedulesDialog = true;
      return;
    }
    this.ui.openScheduleEdit(id);
  }
  /** In-flight sends keyed by `serverId\0sessionId` so one slow upload never blocks other conversations. */
  private sendingMap = $state<Record<string, SendingState>>({});
  private sendKey(serverId: string | null, sessionId: string | null): string {
    return `${serverId ?? ""}\0${sessionId ?? ""}`;
  }
  /** Active send/upload state for `id` on the open server, or null when idle. */
  sendingOf(id: string | null = this.activeId): SendingState | null {
    return this.sendingMap[this.sendKey(this.serverId, id)] ?? null;
  }
  /** True while a send/upload is in flight for `id` on the open server. */
  isSending(id: string | null = this.activeId): boolean {
    return Boolean(this.sendingOf(id));
  }
  /** Whether the focused session is currently sending. */
  get sending(): boolean {
    return this.isSending(this.activeId);
  }
  /** Cancel an in-flight send/upload for `id` on the open server. */
  cancelSend(id: string | null = this.activeId): void {
    this.sendingOf(id)?.cancel();
  }

  private beginSend(serverId: string | null, sessionId: string | null, hasAttachments: boolean, estimatedTotal: number) {
    let key = this.sendKey(serverId, sessionId);
    const abort = new AbortController();
    let disposed = false;
    let verifying = false;
    const initial: SendingState = {
      progress: null,
      loaded: 0,
      total: estimatedTotal,
      waiting: false,
      hasAttachments,
      visible: false,
      cancel: () => abort.abort(),
      cancelCatalogWait: () => { if (verifying) abort.abort(); },
    };
    this.sendingMap = { ...this.sendingMap, [key]: initial };
    const revealTimer = hasAttachments
      ? setTimeout(() => {
          if (disposed) return;
          const cur = this.sendingMap[key];
          if (cur && !cur.visible) this.sendingMap = { ...this.sendingMap, [key]: { ...cur, visible: true } };
        }, 150)
      : undefined;
    const onProgress = (loaded: number, total: number) => {
      if (disposed) return;
      const cur = this.sendingMap[key];
      if (!cur) return;
      const progress = total > 0 ? Math.min(1, loaded / total) : null;
      const waiting = total > 0 && loaded >= total;
      this.sendingMap = { ...this.sendingMap, [key]: { ...cur, loaded, total, progress, waiting } };
    };
    const migrate = (nextSessionId: string | null) => {
      if (disposed) return;
      const nextKey = this.sendKey(serverId, nextSessionId);
      if (nextKey === key) return;
      const cur = this.sendingMap[key];
      const { [key]: _old, ...rest } = this.sendingMap;
      this.sendingMap = cur ? { ...rest, [nextKey]: cur } : rest;
      key = nextKey;
    };
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      if (revealTimer !== undefined) clearTimeout(revealTimer);
      if (key in this.sendingMap) {
        const { [key]: _gone, ...rest } = this.sendingMap;
        this.sendingMap = rest;
      }
    };
    const verify = async (link: ServerLink) => {
      verifying = true;
      try { return await link.waitForCatalog(undefined, abort.signal); }
      finally { verifying = false; }
    };
    return { abort, onProgress, migrate, dispose, verify };
  }

  /** The open server's connection. */
  get api(): Api | null {
    return this.link?.api ?? null;
  }
  private attachToken = 0;

  /* ---------- derived ---------- */

  get server(): Server | undefined {
    return this.servers.find((s) => s.id === this.serverId);
  }

  /**
   * Update the connected server, then say so and reload what it serves. The one path for every "update the server" button.
   * `force` goes ahead although conversations are running: they are cut off by the restart.
   */
  async updateServerSoftware(api: Api | null = this.api, force = false): Promise<boolean> {
    if (!api) return false;
    const outcome = await serverUpdater.apply(api, force);
    if (outcome === "pending") {
      const targetServer = this.serverIdOfApi(api);
      this.toast(t("실행 중인 대화가 끝나면 서버를 업데이트합니다"), "ok", undefined, {
        label: t("대기 취소"),
        run: () => void this.cancelServerUpdate(targetServer ? (this.links[targetServer]?.api ?? api) : api),
      });
      return true;
    }
    if (outcome !== "updated") return false;
    this.notifyServerUpdated();
    return true;
  }

  /** Cancel a queued server update waiting for running conversations to finish. */
  async cancelServerUpdate(api: Api | null = this.api): Promise<boolean> {
    if (!api) return false;
    const ok = await serverUpdater.cancel(api);
    if (ok) this.toast(t("서버 업데이트 대기를 취소했습니다"), "ok");
    return ok;
  }

  private notifyServerUpdated() {
    this.toast(serverUpdater.updatedTo ? t("서버를 v{version}(으)로 업데이트했습니다", { version: serverUpdater.updatedTo }) : t("서버를 업데이트했습니다"), "ok");
    void this.sync();
  }

  /** Reconnect the open server now (its stream is dropped and everything is read again). */
  async sync(): Promise<void> {
    await this.link?.sync();
  }

  /** Reconnect every server that is currently not online (the banner's "reconnect" button). */
  async syncAll(): Promise<void> {
    const targets = Object.values(this.links).filter((l) => !l.online);
    if (targets.length) await Promise.all(targets.map((l) => l.resume(true, true)));
    else await this.link?.sync();
  }

  /** Connection of the open server (kept as `conn` for components that only need url/token). */
  get conn(): { baseUrl: string; token: string } | null {
    const s = this.server;
    return s ? { baseUrl: s.baseUrl, token: s.token } : null;
  }

  get current(): Session | undefined {
    return this.session(this.activeId);
  }

  terminal(id: string | null | undefined): TerminalInfo | undefined {
    return isTerminalId(id) ? this.terminals.find((x) => x.id === id) : undefined;
  }

  /** A session or a terminal that is open: something a pane can show. */
  shows(id: string | null | undefined): boolean {
    return !!this.session(id) || !!this.terminal(id);
  }

  session(id: string | null | undefined): Session | undefined {
    // a lookup, not a scan: it runs once per row on every list change
    return id ? this.link?.sessionById.get(id) : undefined;
  }

  /** Look up either an open or cached closed session on the given server (defaults to the open server). */
  sessionAny(id: string | null | undefined, serverId?: string | null): Session | undefined {
    if (!id) return undefined;
    const link = serverId ? this.links[serverId] : this.link;
    return link?.sessionById.get(id) ?? link?.closedSessionById.get(id);
  }

  /** Transcript of the focused session. */
  get chat(): ChatState | null {
    return this.chatOf(this.activeId);
  }

  chatOf(id: string | null | undefined): ChatState | null {
    return (id && this.chats[id]) || null;
  }

  /** The group of the focused session: opening any of its sessions shows the whole group. */
  get activeGroup(): Group | undefined {
    return this.activeId ? this.groupOf(this.activeId) : undefined;
  }

  /** Only a tiled group lends a detached pane's space to its neighbours. Keep the return controls
   * when every member is out, and never change the shared group or its tab/strip membership. */
  splitLayout(g: Group, server = this.serverId): Layout {
    if (!server || this.conversation || viewport.narrow || this.isFull(g.id)) return g.layout;
    return filterPanes(g.layout, id => !inWindow(server, id)) ?? g.layout;
  }

  outsideSplit(server: string, id: string): boolean {
    if (!inWindow(server, id)) return false;
    const g = this.groupOf(id, server);
    return !!g && !layoutHas(this.splitLayout(g, server), id);
  }

  /** A click on a member hidden from the grid should raise its window, not select an invisible pane. */
  focusSeparatePane(server: string | null, id: string): boolean {
    if (!server || !this.outsideSplit(server, id)) return false;
    void routeWindow("open", { server, session: id }).then(ok => {
      if (!ok) this.toast(t("세션 창을 열 수 없습니다"), "error");
    });
    return true;
  }

  /** Set by the live quick-look pane only, not by a request to lazy-load its dialog. */
  mountedPeek = $state.raw<PeekTarget | null>(null);

  /** A mounted transcript is not necessarily visible: a drawer, file, graph or dialog can cover it. */
  get readableId(): string | null {
    if (this.settingsOpen || this.tabOverview) return null;
    watchLayers();
    const modal = topLayer();
    const peek = this.graphOpen ? this.graphPeek : this.chatPeek;
    if (modal && !(peek && modal.querySelector("[data-chat-peek]"))) return null;
    if (peek) {
      if (peek.server !== this.mountedPeek?.server || peek.session !== this.mountedPeek.session) return null;
      if (peek.server !== this.serverId || !this.session(peek.session)) return null;
      if (this.graphOpen && peek.session !== this.activeId) return null;
    } else if (this.graphOpen || workspaceViewer.activeFile || (viewport.narrow && (this.drawerDragging || this.sidebar.open || this.filesOpen))) return null;
    const id = peek?.session ?? this.conversation?.session ?? this.activeId;
    if (!id || isTerminalId(id) || needsCliChatUpdate(this.session(id))) return null;
    if (!peek && !this.conversation && !viewport.narrow && this.activeGroup) {
      const layout = this.splitLayout(this.activeGroup);
      if (!layoutHas(layout, id)) return null;
      if (this.zoomId && this.zoomId !== id && !this.isFull(this.activeGroup.id) && layoutHas(layout, this.zoomId)) return null;
    }
    const chat = this.chatOf(id);
    return chat?.ready && !chat.loadError ? id : null;
  }

  /** Background chat panes currently shown on screen (excluding any chat peek modal on top). */
  private get baseVisibleIds(): string[] {
    if (this.conversation) return [this.conversation.session];
    const out = new Set<string>();
    if (this.activeId && !isTerminalId(this.activeId)) out.add(this.activeId);
    const g = this.activeGroup;
    if (g && !viewport.narrow)
      for (const id of panesOf(this.splitLayout(g))) if (this.session(id)) out.add(id);
    return [...out];
  }

  /** Sessions whose transcripts must be loaded: the focused one, every pane of the group on a wide screen, and any live peeked chat. */
  get visibleIds(): string[] {
    const out = new Set<string>(this.baseVisibleIds);
    if (this.liveChatPeekId) out.add(this.liveChatPeekId);
    return [...out];
  }

  private dropFull(groupId: string) {
    if (!this.fullGroups.includes(groupId)) return;
    this.fullGroups = this.fullGroups.filter((x) => x !== groupId);
    write(K.fullGroups, this.fullGroups);
  }

  isFull(groupId: string | undefined): boolean {
    return !!groupId && this.fullGroups.includes(groupId);
  }

  toggleFull(groupId: string) {
    this.fullGroups = this.isFull(groupId) ? this.fullGroups.filter((x) => x !== groupId) : [...this.fullGroups, groupId];
    this.zoomId = null;
    write(K.fullGroups, this.fullGroups);
  }

  /** Every pane on screen, terminals included (toasts land in whichever of them they are about). */
  get shownIds(): string[] {
    if (this.conversation) return [this.conversation.session];
    // under the graph view no pane is drawn but the quick look's (which shows the active chat once it is open there)
    if (this.graphOpen) return this.graphPeek && this.graphPeek.session === this.activeId && this.graphPeek.server === this.serverId ? [this.activeId] : [];
    const g = this.activeGroup;
    const out = new Set<string>(this.activeId ? [this.activeId] : []);
    if (g && !viewport.narrow) for (const id of panesOf(this.splitLayout(g))) if (this.shows(id)) out.add(id);
    if (this.liveChatPeekId) out.add(this.liveChatPeekId);
    return [...out];
  }

  /** The split tab holding `sessionId` on `serverId` (default: the open server). */
  groupOf(sessionId: string, serverId?: string | null): Group | undefined {
    const groups = serverId === undefined ? this.groups : (this.linkOf(serverId)?.data.groups ?? NONE);
    return groups.find((g) => layoutHas(g.layout, sessionId));
  }

  groupById(id: string, serverId?: string | null): Group | undefined {
    return this.linkOf(serverId)?.data.groups.find((g) => g.id === id);
  }

  /** The model and thinking level shown in the UI: the session's, or the draft's for a new chat. */
  get effective(): Draft {
    return this.effectiveOf(this.activeId);
  }

  // A model chosen for another connection is a draft choice, not a mutation of the CLI that owns the current chat.
  private nextConnections = $state(readChoices());
  private configureQueues = new Map<string, Promise<unknown>>();
  private watchChoices() {
    const refresh = (event: StorageEvent) => {
      if (event.key === K.nextConnections || event.key === null) this.nextConnections = readChoices();
    };
    window.addEventListener("storage", refresh);
    return () => window.removeEventListener("storage", refresh);
  }
  private forgetNext(key: string, expected?: string) {
    this.nextConnections = updateChoice(this.nextConnections, key, undefined, expected);
  }
  nextConnection(id: string | null) {
    return id ? this.nextConnections[this.sendKey(this.serverId, id)] : undefined;
  }

  private continueDrafted = new Set<string>();

  /**
   * The account's usage limit stopped chat `id`: get the composer ready to go on with another model, sending nothing.
   * The fallback model (when set and of another agent) becomes the chat's next connection, else the model picker opens;
   * the composer gets a draft asking to continue. The person checks the model and the text and sends: that send carries
   * the chat to the new model with a summary, as any change to another agent does (`nextConnections`).
   */
  prepareContinueElsewhere(id: string, ranTools = false): "fallback" | "picker" | null {
    const link = this.link;
    const s = this.session(id);
    if (!link || !s || this.isSending(id)) return null;
    // once per stopped reply: pressing again (the picker closed without a choice) reopens the picker, no second draft
    const mark = `${this.sendKey(this.serverId, id)}\0${this.chatOf(id)?.items.length ?? 0}`;
    if (!this.continueDrafted.has(mark)) {
      this.continueDrafted.add(mark);
      const text = ranTools
        ? t("이전 대화가 사용량 한도로 작업 도중 멈췄습니다. 이미 실행된 단계가 있을 수 있으니 현재 상태를 먼저 확인한 뒤, 반복하지 말고 이어서 진행해 주세요.")
        : t("이전 대화에서 멈춘 작업을 이어서 진행해 주세요.");
      this.insertText = { paneId: id, text };
    }
    const fb = link.fallbackModel?.model;
    if (fb && link.models.some((m) => m.provider === fb.provider && m.id === fb.model) && !sameAgentFamily(s, { provider: fb.provider, model: fb.model }, link.models)) {
      void this.chooseChatModel({ provider: fb.provider, model: fb.model, ...(fb.thinkingLevel ? { thinkingLevel: fb.thinkingLevel } : {}) }, id);
      return "fallback";
    }
    this.modelPickerTick++;
    return "picker";
  }

  private enqueueSessionConfig(queueKey: string, task: () => Promise<boolean>): Promise<boolean> {
    const link = this.link;
    const prev = this.configureQueues.get(queueKey) ?? Promise.resolve();
    const next = prev.then(() => this.link === link ? task() : false);
    const settled = next.catch(() => {}).finally(() => {
      if (this.configureQueues.get(queueKey) === settled) this.configureQueues.delete(queueKey);
    });
    this.configureQueues.set(queueKey, settled);
    return next;
  }

  async chooseChatModel(patch: Partial<Draft>, id = this.activeId): Promise<boolean> {
    const source = this.session(id);
    if (!id || !source || !this.link) return this.configure(patch, id);
    const queueKey = this.sendKey(this.serverId, source.id);
    return this.enqueueSessionConfig(queueKey, () => this.chooseChatModelNow(patch, id));
  }

  private async chooseChatModelNow(patch: Partial<Draft>, id: string): Promise<boolean> {
    const source = this.session(id);
    if (!source || !this.link) return false;
    if (this.isSending(id)) return false;
    const previous = this.effectiveOf(id);
    // Send the wildcard directly to PATCH only for a known-empty chat. The server picks an
    // eligible account on first send. A loading transcript is not evidence of an empty chat.
    const chat = this.chatOf(id);
    const freshAuto = chat?.ready && !chat.loadError && !chat.hasEarlier && !chat.items.length
      && isAcpProvider(source.provider) && (patch.provider ?? previous.provider) === source.provider && isAutoModelId(patch.model);
    if (patch.model !== undefined && !freshAuto) patch = { ...patch, model: keepAccount(this.models, { provider: source.provider, model: source.model }, { provider: patch.provider ?? previous.provider, model: patch.model }) };
    const choice = { ...previous, ...patch };
    const target = this.models.find((m) => m.provider === choice.provider && m.id === choice.model);
    const modelChanged = choice.provider !== previous.provider || choice.model !== previous.model;
    if (modelChanged) {
      choice.serviceTier = patch.serviceTier !== undefined
        ? patch.serviceTier
        : startingTierOf(this.models, this.serverDefault, choice.provider, choice.model);
      if (patch.thinkingLevel === undefined) {
        choice.thinkingLevel = modelDefaultLevelOf(this.models, choice.provider, choice.model) ?? choice.thinkingLevel;
      }
      if (patch.accountPinned === undefined && !sameAgentFamily(previous, choice, this.models)) {
        delete choice.accountPinned;
      }
    }
    choice.thinkingLevel = clampThinkingLevel(choice.thinkingLevel, target);
    if (choice.serviceTier !== undefined) choice.serviceTier = clampServiceTier(choice.serviceTier, target);
    if (!choice.accountPinned || !isAcpProvider(choice.provider)) delete choice.accountPinned;
    const key = this.sendKey(this.serverId, id);
    if (!freshAuto && !sameAgentFamily(source, choice, this.models)) {
      this.nextConnections = updateChoice(this.nextConnections, key, { choice, requestId: uid() });
      return true;
    }
    const beforeNextId = this.nextConnections[key]?.requestId;
    const nextPatch = {
      ...patch,
      ...(patch.thinkingLevel !== undefined ? { thinkingLevel: choice.thinkingLevel } : {}),
      ...(patch.serviceTier !== undefined ? { serviceTier: choice.serviceTier } : {}),
    };
    const ok = await this.configureNow(nextPatch, id);
    if (ok && beforeNextId) this.forgetNext(key, beforeNextId);
    return ok;
  }

  effectiveOf(id: string | null): Draft {
    const pending = this.nextConnection(id);
    const raw: Draft = pending
      ? pending.choice
      : (() => {
          if (!id || isTerminalId(id)) return this.draft;
          // A chat can be open while the list does not hold it. Never show the new-chat draft as its model.
          const s = this.sessionAny(id) ?? this.chatOf(id)?.selection;
          return s
            ? {
                provider: s.provider,
                model: s.model,
                thinkingLevel: normalizeThinking(s.thinkingLevel),
                serviceTier: s.serviceTier,
                ...(s.accountPinned ? { accountPinned: true } : {}),
              }
            : { provider: "", model: "", thinkingLevel: normalizeThinking(undefined) };
        })();
    const model = this.models.find((m) => m.provider === raw.provider && m.id === raw.model);
    const thinkingLevel = clampThinkingLevel(raw.thinkingLevel, model);
    const serviceTier = raw.serviceTier !== undefined ? clampServiceTier(raw.serviceTier, model) : raw.serviceTier;
    return thinkingLevel === raw.thinkingLevel && serviceTier === raw.serviceTier ? raw : { ...raw, thinkingLevel, serviceTier };
  }

  get effectiveModel(): ModelInfo | undefined {
    return this.effectiveModelOf(this.activeId);
  }

  effectiveModelOf(id: string | null): ModelInfo | undefined {
    const e = this.effectiveOf(id);
    return this.models.find(
      (m) => m.provider === e.provider && m.id === e.model,
    );
  }

  /** Sessions with work in progress (a run or a compaction); closing the window would cut these off. */
  busyIds(): string[] {
    const ids = new Set(Object.keys(this.running).filter((id) => this.running[id]));
    for (const id of this.visibleIds) if (this.chatOf(id)?.compacting) ids.add(id);
    return [...ids];
  }

  /** Window close asked while work is running: the confirmation. */
  private readonly closing = new CloseGuard({
    local: () => this.servers.find((s) => s.local),
    openId: () => this.serverId,
    openApi: () => this.api,
    busyIds: () => this.busyIds(),
  });
  get closeConfirm() { return this.closing.confirm; }
  /** Resolves true when the window may close now (nothing running, or the user confirmed and the work was stopped). */
  requestClose(): Promise<boolean> { return this.closing.request(); }

  private closeHoldFor(id: string, serverId: string, scheduledCount: number): CloseHoldInfo | null {
    const link = this.links[serverId];
    if (!link) return null;
    const isMember = link.data.groups.some((g) => layoutHas(g.layout, id));
    const pinned = !isMember && this.sidebar.isTabPinned(serverId, id);
    return decideCloseHold({
      terminal: isTerminalId(id),
      pinned,
      awaiting: link.data.awaiting[id] ?? 0,
      running: !!link.data.running[id],
      compacting: !!link.data.compacting[id] || (serverId === this.serverId && !!this.chatOf(id)?.compacting),
      scheduledCount,
    });
  }

  /** Closing a tab that needs confirmation (working/asking, active scheduled tasks, or pinned). */
  private readonly sessionClosing = new SessionCloseGuard(
    (id, serverId) => {
      const link = this.links[serverId];
      if (!link) return null;
      if (isTerminalId(id)) return this.closeHoldFor(id, serverId, 0);
      const children = () => nestedCloseIds(this.rawDirsByServer[serverId] ?? [], id);
      const snapshot = (count = (key: string) => this.schedules.of(serverId, key).count) => {
        const nested = children();
        if (!nested.length) return this.closeHoldFor(id, serverId, count(id));
        return { targets: [id, ...nested].map((key) => ({
          id: key,
          title: sessionTitle(link.sessionById.get(key)?.title),
          info: this.closeHoldFor(key, serverId, count(key)),
        })) };
      };
      if (!link.online || !this.schedules.supported(serverId) || this.schedules.isFresh(serverId)) return snapshot();
      // During boot or the schedule debounce, fetch once for the entire set, not once per child.
      const scope = children().length ? undefined : id;
      return link.api.schedules(scope, AbortSignal.timeout(1500)).then(
        (r) => {
          if (this.links[serverId] !== link) return null;
          const { bySession } = summarizeSchedules(r.schedules);
          return snapshot((key) => scope && key !== scope ? this.schedules.of(serverId, key).count : bySession.get(key)?.count ?? 0);
        },
        (e) => {
          if (this.links[serverId] !== link) return null;
          if (isUnsupportedRoute(e)) this.schedules.markUnsupported(serverId);
          return snapshot();
        },
      );
    },
    (id, serverId) =>
      isTerminalId(id)
        ? (this.links[serverId]?.data.terminals.find((x) => x.id === id)?.title || t("터미널"))
        : sessionTitle(this.links[serverId]?.sessionById.get(id)?.title),
  );
  get sessionCloseConfirm() { return this.sessionClosing.ask; }

  /** LIFO history of sessions closed from this client, backing the undo-close shortcut. */
  private readonly closedHistory = new ClosedSessionStack();
  private reopenQueue: Promise<void> = Promise.resolve();

  /** Drop a session from the undo-close stack once it has been restored or permanently deleted. */
  forgetClosedSession(serverId: string, id: string) {
    this.closedHistory.remove(serverId, id);
  }

  /** The link for `serverId`, defaulting to the open server. */
  private linkOf(serverId?: string | null): ServerLink | null {
    const sid = serverId === undefined ? this.serverId : serverId;
    return (sid && this.links[sid]) || null;
  }

  /** If a user action hit a network failure while the link still thought it was online, probe and reconnect promptly. */
  private probeIfNetwork(link: ServerLink, e: unknown): void {
    if (e instanceof ApiError && e.status === 0 && this.links[link.id] === link) void link.probe();
  }

  get runningHere(): boolean {
    return !!this.chat?.running;
  }

  /* ---------- boot / connection ---------- */

  private stopInit: (() => void) | null = null;

  /** Immutable for the lifetime of a conversation window. Navigation belongs to its main window. */
  conversation = $state.raw<{ server: string; session: string } | null>(null);
  continuedIn = $state<string | null>(null);

  async showInMain(server: string, session: string, peek = false) {
    const ok = await routeWindow(peek ? "peek" : "show", { server, session });
    if (!ok) this.toast(t("메인 창에서 대화를 열지 못했습니다"), "error", undefined, {
      label: t("다시 시도"), run: () => void this.showInMain(server, session, peek),
    });
    return ok;
  }

  /** A secondary window owns one pane, not main-window navigation, device reporting or notification delivery. */
  attachConversation(server: string, id: string): () => void {
    this.prefs.init();
    const conn = loadServers().find(s => s.id === server);
    if (!conn) return () => {};
    this.conversation = { server, session: id };
    this.servers = [conn];
    this.serverId = server;
    this.activeId = id;
    this.serverPrefs.load(server);
    const link = unowned(() => new ServerLink(conn, {
      ready: (l, _warm, reset) => {
        if (reset && this.chats[id]) invalidateChat(this.chats[id]);
        this.syncServerBooks(l, true);
        this.schedulesTick++;
        this.goalsTick++;
        if (l.sessionById.has(id)) {
          this.warmChat(id);
          void this.ensureChat(id, true);
        }
      },
      event: (l, e) => {
        handleMediaEvent(e);
        applyLiveEvent(l.data, e);
        applyLinkEvent(l.data, e, () => void l.refreshActivity());
        this.followBookEvent(l, e);
        if (e.type === "schedules_updated") this.schedulesTick++;
        if (e.type === "goals_updated") this.goalsTick++;
        if ((e.type === "session_updated" || e.type === "session_created") && (e.data as Session).id === id && !this.chats[id] && l.sessionById.has(id)) {
          void this.ensureChat(id);
        }
        // The destination snapshot must also buffer live changes while a handoff is in flight.
        if (!e.sessionId) return;
        const chat = this.chats[e.sessionId];
        if (!chat) return;
        chat.apply(e);
        if (e.type === "run_finished" || e.type === "compaction_finished" || e.type === "session_rewound" || e.type === "session_updated") void chat.refreshContext();
        if (e.type === "run_finished") void chat.loadCheckpoints();
        if (e.type === "compaction_finished" || e.type === "compaction_failed") void this.flushHeld(chat);
      },
    }));
    this.links = { [server]: link };
    link.start();
    const stopChoices = this.watchChoices();
    return () => {
      stopChoices();
      link.stop();
      this.schedules.forget(server);
      this.goals.forget(server);
      for (const chat of Object.values(this.chats)) chat.dispose();
      this.hoverChat = undefined;
      this.chats = {};
      this.links = {};
      this.continuedIn = null;
      this.conversation = null;
    };
  }

  init(): () => void {
    if (this.stopInit) return this.stopInit;
    this.sidebar.onEdit = (id) => this.onSidebarEdit(id);
    this.bindUpdateHints();
    initDraftState();
    void rehydrateSettingsFromDurable().then((restored) => {
      if (restored) {
        resetDraftCache();
        refreshDraftState();
        if (this.servers.length === 0) {
          this.servers = loadServers();
        }
        this.prefs.reload();
        const saved = read<string | null>(K.currentServer, null);
        const first = this.servers.find((s) => s.id === saved) ?? this.servers[0];
        if (first && !this.serverId) this.openServer(first.id);
      }
    });
    this.prefs.init();
    this.devicePrefs.watch();
    for (const l of Object.values(this.links)) if (l.online) this.devicePrefs.attach(l.id, l.api);
    // Session @names are language-neutral codenames, so switching the UI language never renames anything.
    // Client extensions hear the change too (they may keep text in it).
    let language = getLang();
    const stopLang = onLangChange(() => {
      if (getLang() === language) return;
      language = getLang();
      extensions.emit({ type: "language_changed", sessionId: null, at: Date.now() });
    });
    const stopChoices = this.watchChoices();
    const stopWake = watchWake((longAway, networkRestored, returning) => this.resyncLinks(longAway, networkRestored, returning));
    const saved = read<string | null>(K.currentServer, null);
    const first = this.servers.find((s) => s.id === saved) ?? this.servers[0];
    this.syncLinks(); // every saved server goes live at once; `first` is only the one in view
    if (first) this.openServer(first.id);
    void this.ensureLocalServer();
    const dispose = () => {
      this.devicePrefs.dispose();
      stopLang();
      stopChoices();
      stopWake();
      if (this.stopInit === dispose) this.stopInit = null;
    };
    this.stopInit = dispose;
    return dispose;
  }

  /**
   * Desktop app: start the bundled server (loopback only) and keep it in the list, so a PC works with no separate install.
   * It becomes the open server only when nothing else is open; existing remote servers are left as they are.
   */
  async ensureLocalServer() {
    try {
      await this.startLocalServer();
    } finally {
      this.localChecked = true;
    }
  }

  /** False until the desktop app has tried to start its bundled server (so the empty-list screen does not flash). */
  localChecked = $state(false);

  /** Where the bundled server listens now (desktop only); null when this build has none. */
  localBind(): Promise<LocalBind | null> {
    return readBundledBind();
  }

  /** Change where the bundled server listens ("" = this PC only) and restart it there. Throws the reason on failure. */
  async setLocalBind(host: string, port: number) {
    await this.applyLocalInfo(await moveBundledServer(host, port));
  }

  private async startLocalServer() {
    const info = await startBundledServer();
    if (info) await this.applyLocalInfo(info);
  }

  // A persisted server entry alone is not proof that this desktop started it.
  private bundledUrl = $state<string>();
  private bundledApi: Api | null = null;
  get desktopUpdateTarget() {
    return { checked: this.localChecked, local: this.bundledApi, unsavedFiles: workspaceViewer.drafts.size > 0, sending: Object.keys(this.sendingMap).length > 0 };
  }
  get usingBundledServer(): boolean {
    return !!this.bundledUrl && !!this.server?.local && this.api?.baseUrl === this.bundledUrl;
  }

  private async applyLocalInfo(info: LocalServerInfo) {
    const baseUrl = normalizeUrl(info.baseUrl);
    this.bundledUrl = baseUrl;
    this.bundledApi = new Api({ baseUrl, token: info.token });
    const cur = this.servers.find((s) => s.local);
    if (cur) {
      if (cur.baseUrl !== baseUrl || cur.token !== info.token) {
        const i = this.servers.findIndex((s) => s.id === cur.id);
        this.servers[i] = { ...cur, baseUrl, token: info.token };
        this.saveServers();
        this.syncLinks();
        if (cur.id === this.serverId) this.openServer(cur.id, true);
      }
    } else {
      const server: Server = { id: uid(), name: t("로컬"), baseUrl, token: info.token, local: true };
      this.servers = pinLocal([...this.servers, server]);
      this.saveServers();
      this.syncLinks();
    }
    const local = this.servers.find((s) => s.local)!;
    if (!this.serverId || !this.servers.some((s) => s.id === this.serverId)) this.openServer(local.id);
  }

  /* ---------- servers ---------- */

  private mirrorTimer: ReturnType<typeof setTimeout> | null = null;

  /** Debounced desktop-only mirror of remote servers, preferences and shortcuts for a sibling canary install. */
  scheduleClientStateMirror() {
    if (this.mirrorTimer) clearTimeout(this.mirrorTimer);
    this.mirrorTimer = setTimeout(() => {
      this.mirrorTimer = null;
      void saveClientStateMirror(this.exportClientTransfer(false));
    }, 800);
  }

  private saveServers() {
    write(K.servers, this.servers);
    this.scheduleClientStateMirror();
  }

  /** Display name: the user's label, else the host. */
  serverLabel(s: Server): string {
    return s.name.trim() || hostOf(s.baseUrl);
  }

  /** Add a (already verified) server and switch to it. */
  addServer(input: { name: string; baseUrl: string; token: string }): Server {
    const baseUrl = normalizeUrl(input.baseUrl);
    const dup = this.servers.find((s) => s.baseUrl === baseUrl);
    if (dup) {
      // Same address again: treat it as editing (e.g. a rotated token) instead of listing it twice.
      this.updateServer(dup.id, { ...input, baseUrl });
      this.openServer(dup.id, true);
      return dup;
    }
    const server: Server = {
      id: uid(),
      name: input.name.trim(),
      baseUrl,
      token: input.token.trim(),
    };
    this.servers.push(server);
    this.saveServers();
    this.openServer(server.id);
    return server;
  }

  /** Connecting from a link or QR (the card shown over the whole app). */
  private readonly pairing = new PairingFlow({
    add: (input) => {
      const before = this.servers.length;
      this.addServer(input);
      return this.servers.length > before;
    },
    toast: (text, kind) => this.toast(text, kind),
  });
  get linking() { return this.pairing.linking; }
  connectByLink(link: PairingLink) { this.pairing.connect(link); }
  confirmLinking() { return this.pairing.confirm(); }
  closeLinking() { this.pairing.close(); }

  updateServer(
    id: string,
    patch: Partial<Pick<Server, "name" | "baseUrl" | "token">>,
  ) {
    const i = this.servers.findIndex((s) => s.id === id);
    if (i < 0) return;
    const cur = this.servers[i]!;
    const baseUrl = patch.baseUrl !== undefined ? normalizeUrl(patch.baseUrl) : cur.baseUrl;
    const next: Server = {
      ...cur,
      name: patch.name !== undefined ? patch.name.trim() : cur.name,
      baseUrl,
      token: patch.token?.trim() ?? (sameServerOrigin(cur.baseUrl, baseUrl) ? cur.token : ""),
    };
    this.servers[i] = next;
    this.saveServers();
    if (next.baseUrl !== cur.baseUrl) this.forgetLaunchPrefs(id);
    const connChanged =
      next.baseUrl !== cur.baseUrl || next.token !== cur.token;
    if (id === this.serverId && connChanged) this.openServer(id, true);
    if (connChanged) this.syncLinks();
  }

  /** Put server `id` before/after `target` in the list (the order the sidebar and the rail show) and remember it. */
  moveServer(id: string, target: string, after: boolean) {
    const ids = reorder(this.servers.map((s) => s.id), id, target, after);
    if (!ids) return;
    this.servers = pinLocal(ids.map((i) => this.servers.find((s) => s.id === i)!));
    this.saveServers();
  }

  /** Forget a server. The desktop app's own server cannot be removed: the app starts it and lists it itself. */
  removeServer(id: string) {
    const removed = this.servers.find((s) => s.id === id);
    if (!removed || removed.local) return;
    for (const key of Object.keys(this.nextConnections)) if (key.startsWith(`${id}\0`)) this.forgetNext(key);
    this.sessionClosing.cancelServer(id);
    this.closedHistory.forgetServer(id);
    this.feedback.dismissServerNotices(id);
    forgetServerNotes(id);
    // Discard any idle extension editor before syncLinks() so it does not flush settings-sync back into localStorage.
    this.idleExtensions.discard(id);
    this.sidebarSyncs.get(id)?.dispose();
    this.sidebarSyncs.delete(id);
    const wasOpen = id === this.serverId;
    this.servers = this.servers.filter((s) => s.id !== id);
    this.saveServers();
    this.syncLinks();
    try {
      remove(`${K.active}.${id}`);
      remove(`${K.workdir}.${id}`);
      for (const key of serverPrefKeys(id)) remove(key);
      remove(`pipaya.settings-sync.${id}`);
      remove(this.sidebarSyncKey(id));
      remove(`pipaya.extensions.v1.${id}`);
      remove(`pipaya.extensions.pending.${id}`);
      remove(`pipaya.extensions.local-ids.${id}`);
      dropListCache(id);
      this.sidebar.forgetServer(id);
      forgetServerGraphPins(id);
      const sameUrlRemaining = this.servers.some((s) => s.baseUrl === removed.baseUrl);
      if (!sameUrlRemaining) {
        workspaceViewer.forgetServer(removed.baseUrl);
        revokeServerIconImages(removed.baseUrl);
      }
    } catch {
      /* ignore */
    }
    if (!wasOpen) return;
    const next = this.servers[0];
    if (next) this.openServer(next.id);
    else this.closeServer();
  }

  /** Make `links` match the saved servers: a link for each, rebuilt when its address or token changed, dropped when it is gone. */
  private syncLinks() {
    const next: Record<string, ServerLink> = {};
    let changed = false;
    for (const s of this.servers) {
      const old = this.links[s.id];
      if (old && old.server.baseUrl === s.baseUrl && old.server.token === s.token) {
        next[s.id] = old;
        continue;
      }
      old?.stop();
      if (old) {
        this.schedules.forget(s.id);
        this.goals.forget(s.id);
        this.devicePrefs.detach(s.id);
        this.sidebarSyncs.get(s.id)?.dispose();
        this.sidebarSyncs.delete(s.id);
      }
      const link = unowned(() => new ServerLink(s, {
        mobile: ["android", "ios"].includes(notificationPlatform()),
        catchUpChats: (l) => {
          if (l === this.link) for (const id of this.visibleIds) void (this.recoverVisible(id) ?? this.chats[id]?.catchUp());
        },
        catalog: (l) => {
          if (this.links[l.id] !== l) return;
          void l.refreshLaunchProfiles();
          if (this.link === l) this.ensureDraftModel();
        },
        event: (l, e, silent) => this.onLinkEvent(l, e, silent),
        // Pushed pages, scheduled tasks and goals use ephemeral events (never replayed by SSE): refresh them on every
        // connect/reconnect for every server so reboot/update/wake never leaves sidebar badges or settings stale.
        ready: (l, warm, reset) => {
          if (reset) {
            this.invalidateBootstrap(l);
            const chats = l === this.link ? this.chats : this.parkedChats[l.id] ?? {};
            for (const chat of Object.values(chats)) invalidateChat(chat);
          }
          if (warm && l.catalogReady) void l.refreshLaunchProfiles();
          this.serverExtensionFeed.onEvent(l.id, "extensions_updated", {});
          this.syncServerBooks(l, !warm);
          this.schedulesTick++;
          this.goalsTick++;
          if (this.stopInit && this.links[l.id] === l) this.devicePrefs.attach(l.id, l.api);
          if (!warm) {
            if (this.links[l.id] === l) this.startSidebarSync(l.api, l.id, l.versions?.version);
            this.mcpTick++;
            this.skillsTick++;
            this.configTick++;
            this.voiceTick++;
          } else if (this.links[l.id] === l) {
            const existing = this.sidebarSyncs.get(l.id);
            if (existing) void existing.reconnect().catch(() => {});
            else this.startSidebarSync(l.api, l.id, l.versions?.version);
          }
          void this.attach(l, warm, reset);
        },
        shape: (l) => this.sidebarShape(l.id),
        extraPaths: (l) => {
          const pinned = this.sidebar.pinned[l.id] ?? [];
          const manual = (this.sidebar.projects[l.id] ?? []).flatMap((p) => p.dirs);
          return manual.length ? [...new Set([...pinned, ...manual])] : pinned;
        },
      }));
      next[s.id] = link;
      changed = true;
      this.rebindChats(this.parkedFor === s.id ? this.chats : this.parkedChats[s.id] ?? {}, link.api);
      link.start();
    }
    for (const id of Object.keys(this.links)) if (!next[id]) {
      this.dropParkedChats(id);
      this.forgetLaunchPrefs(id);
      this.schedules.forget(id);
      this.goals.forget(id);
      void this.idleExtensions.drop(id);
      this.devicePrefs.detach(id);
      this.sidebarSyncs.get(id)?.dispose();
      this.sidebarSyncs.delete(id);
      this.links[id]!.stop();
      changed = true;
    }
    if (changed) this.links = next;
    notifications.track(Object.values(next).map((l) => l.api));
  }

  /** The id of the saved server behind `api`. */
  serverIdOfApi(api: unknown): string | null {
    return Object.values(this.links).find((l) => l.api === api)?.id ?? null;
  }

  /** Put a server in view: its conversations open here, and its lists (already live) are shown at once. */
  openServer(id: string, force = false, pending?: { terminal?: string | null; chat?: { cwd?: string }; session?: string }) {
    const target = this.servers.find((s) => s.id === id);
    if (!target) return;
    if (!force && this.serverId === id && this.net !== "idle") return;
    // leaving a server: what was open there is where "back to the previous conversation" goes
    if (this.serverId && this.serverId !== id) this.rememberPrevious();
    // Clear any deferred new-chat/terminal requested for a previous server that never finished connecting.
    this.pendingTerminal = pending?.terminal ?? null;
    this.pendingRestoreFocus = undefined;
    this.chatLaunch = undefined;
    this.pendingChat = pending?.chat ?? null;
    this.pendingJump = pending?.session ? { id: pending.session } : undefined;
    this.syncLinks();
    this.attachToken++;
    const nextUrl = this.servers.find((s) => s.id === id)?.baseUrl ?? null;
    // The extension host reads the open server's list once at launch (init); a later switch (or changing the open server's URL) swaps it.
    const changing = this.openedFor !== null && (this.openedFor !== id || (nextUrl !== null && this.openedBaseUrl !== null && this.openedBaseUrl !== nextUrl));
    const reopenedAfterClose = this.openedWasClosed;
    if (changing) this.draft = readDraft(); // Never carry an explicit tier to a different server.
    this.ui.closeChatPeek();
    this.serverId = id;
    this.openedFor = id;
    this.openedBaseUrl = nextUrl;
    this.openedWasClosed = false;
    write(K.currentServer, id);
    this.settingsSync?.dispose();
    this.settingsSync = null;
    this.serverPrefs.load(id);
    // This server's list now belongs to the extension host: the idle editor of it (and its sync) is done. The host
    // reads the list from storage (the editor writes it at once), and the editor's uploads finish before the host's pull.
    this.idleExtensions.handOver(id);
    if (changing || reopenedAfterClose) void extensions.switchServer();
    notifications.connect(null);
    serverUpdater.reset();
    this.workdir = read<string>(`${K.workdir}.${id}`, ".");
    this.palette = null;
    this.tabOverview = false;
    this.skillsDialog = null;
    this.commandsDialog = null;
    this.mcpDialog = false;
    this.schedulesDialog = false;
    this.queueDialog = null;
    this.goalDialog = null;
    // The transcripts of the server we leave are parked, and the ones parked for this server come back: coming back to a
    // server shows its conversation at once and refreshes it in place (attach), instead of an empty pane for the length of
    // a request followed by the whole transcript being laid out again (the jump on every switch between servers).
    // Opening the server already in view again (a forced open, a changed token or address) is not a switch: what is on
    // screen is this server's, and replacing it with the empty parked set lost what was typed into it.
    const same = this.parkedFor === id;
    if (this.parkedFor && !same) this.parkedChats[this.parkedFor] = this.chats;
    const parked = same ? this.chats : this.parkedChats[id] ?? {};
    delete this.parkedChats[id];
    this.parkedFor = id;
    const link = this.links[id];
    const want = pending?.session ?? read<string | null>(this.activeKey, null);
    const back = !!(want && parked[want]?.ready && (same || (link?.loaded && this.shows(want))));
    this.activeId = back ? want : null;
    this.restoreTarget = link && !back && !pending?.chat && !pending?.terminal ? want : null;
    this.hoverChat = undefined;
    this.chats = back || same ? parked : this.keepLocalInput(parked);
    this.sidebar.open = false;
    if (!link) return;
    if (link.online && link.loaded) void this.attach(link);
    else void link.ensureConnected(); // join the boot snapshot, or retry a failed server now
  }

  private closeServer() {
    this.restoreTarget = null;
    this.chatLaunch = undefined;
    this.attachToken++;
    this.pendingJump = undefined;
    this.pendingChat = null;
    this.pendingTerminal = null;
    const hadOpen = this.openedFor !== null;
    this.serverId = null;
    this.openedFor = null;
    this.openedBaseUrl = null;
    this.openedWasClosed = hadOpen;
    this.settingsSync?.dispose();
    this.settingsSync = null;
    this.serverPrefs.clear();
    if (hadOpen) void extensions.switchServer();
    notifications.connect(null);
    this.ui.closeChatPeek();
    this.activeId = null;
    for (const chat of Object.values(this.chats)) chat.dispose();
    this.hoverChat = undefined;
    this.chats = {};
    try {
      localStorage.removeItem(K.currentServer);
    } catch {
      /* ignore */
    }
  }

  /** Go to a server and open one of its sessions, or start a new chat in one of its working directories. */
  openIn(serverId: string, to: { session?: string; workdir?: string; terminal?: boolean }) {
    if (this.conversation) {
      if (to.session) void this.showInMain(serverId, to.session);
      return;
    }
    this.noticeJump = undefined;
    this.graphOpen = false;
    this.ui.closePeek();
    this.ui.closeChatPeek();
    if (serverId !== this.serverId || this.net === "idle") {
      // A terminal or new chat asked for on another server opens once that server is connected (see attach).
      const pending = { terminal: to.terminal ? (to.workdir ?? ".") : null, chat: !to.session && !to.terminal ? { cwd: to.workdir } : undefined, session: to.session };
      if (to.workdir !== undefined)
        write(`${K.workdir}.${serverId}`, to.workdir);
      if (to.session) write(`${K.active}.${serverId}`, to.session);
      else
        try {
          localStorage.removeItem(`${K.active}.${serverId}`);
        } catch {
          /* ignore */
        }
      this.openServer(serverId, true, pending);
      return;
    }
    this.pendingJump = undefined;
    this.pendingChat = null;
    this.pendingTerminal = null;
    if (to.session) void this.openSession(to.session);
    else if (to.terminal) void this.openTerminal(to.workdir);
    else {
      if (to.workdir !== undefined) this.setWorkdir(to.workdir);
      if (this.link && !this.link.loaded) this.pendingChat = { cwd: to.workdir };
      else void this.startChat();
    }
  }

  /** Working directory of a terminal to open as soon as the server being switched to is connected */
  private pendingTerminal: string | null = null;

  /** A new chat to start as soon as the server being switched to is connected */
  private pendingChat: { cwd?: string } | null = null;
  /** The chat asked for on the server being switched to. Unlike a restored one, it is looked up when the lists do not hold it. */
  private pendingJump?: { id: string };
  /** The notification click still looking for its server; any later navigation drops it. */
  private noticeJump?: symbol;
  /** Only the latest navigation may take focus when a slow create finally returns. */
  private chatLaunch?: LaunchFocus;
  private folderLaunch?: { launch: LaunchFocus; source: string };
  private launches = new SvelteMap<string, PendingLaunch>();

  /** Claim before the first await, across menus, shortcuts and message buttons. A different launch or
   * navigation supersedes focus, not the server write: its result still belongs in the original list. */
  private beginLaunch(link: ServerLink, key: string, text: string, branch?: { id: string; seq?: number; edit: boolean }) {
    const slot = `${link.id}\0${key}`;
    const pending = this.launches.get(slot);
    if (pending?.link === link) {
      pending.reclaim?.();
      return;
    }
    const snapshot = () => ({ server: this.serverId, focus: this.activeId, peek: this.chatPeek });
    // Explicit creation wins over a pending saved-pane lookup. Don't expose a blank draft mid-launch.
    if (this.restoringPane) this.pendingJump = undefined;
    const launch = this.chatLaunch = snapshot();
    const current = () => this.links[link.id] === link && this.chatLaunch === launch &&
      this.serverId === launch.server && this.activeId === launch.focus && this.chatPeek === launch.peek;
    let dismiss = this.feedback.pending(text, current, branch?.id);
    // A new click after switching tabs asks to open the same in-flight chat here, not to create a second one.
    const entry: PendingLaunch = { link, seq: branch?.seq, edit: branch?.edit };
    this.launches.set(slot, entry);
    const reclaim = () => {
      if (current()) return;
      Object.assign(launch, snapshot());
      this.chatLaunch = launch;
      dismiss();
      dismiss = this.feedback.pending(text, current, branch?.id);
    };
    return {
      launch, current,
      allowReclaim: (allow: boolean) => { entry.reclaim = allow ? reclaim : undefined; },
      finish: () => {
        dismiss();
        if (this.launches.get(slot) === entry) this.launches.delete(slot);
        if (this.chatLaunch === launch) {
          this.chatLaunch = undefined;
          // A launch can target a different server. It owns the pane it started from until navigation.
          if (this.serverId === launch.server) this.restoreTarget = null;
        }
      },
    };
  }

  /** All fork entry points on one source share the guard; only the chosen message shows the clock. */
  forkState(id: string, seq: number, edit = false): "pending" | "blocked" | undefined {
    const entry = this.launches.get(`${this.serverId}\0fork:${id}`);
    if (!entry || entry.link !== this.link) return;
    return entry.edit === edit && entry.seq === (edit ? seq - 1 : seq) ? "pending" : "blocked";
  }

  private get activeKey(): string {
    return `${K.active}.${this.serverId}`;
  }

  /** Verify each existing stream independently. A route change needs a fresh connection. */
  private resyncLinks(longAway: boolean, networkRestored: boolean, returning: boolean) {
    const active = this.link;
    void active?.resume(longAway, networkRestored, returning);
    for (const l of Object.values(this.links)) if (l !== active) void l.resume(longAway, networkRestored, returning);
  }

  /** Keep a server's scheduled tasks and goals live (all saved servers, not only the open one). */
  private syncServerBooks(link: ServerLink, immediate: boolean) {
    const retry = () => this.links[link.id] === link && link.online;
    this.schedules.follow(link.id, link.api, { immediate, retry });
    this.goals.follow(link.id, link.api, { immediate, retry });
  }

  private followBookEvent(link: ServerLink, e: PipayaEvent) {
    const retry = () => this.links[link.id] === link && link.online;
    if (e.type === "schedules_updated") this.schedules.follow(link.id, link.api, { retry });
    else if (e.type === "goals_updated") this.goals.follow(link.id, link.api, { retry });
  }

  /** Show a notice about a session. One the lists do not hold is read first, so the notice can name it. */
  private announce(link: ServerLink, sid: string, tone: Notice["tone"]) {
    if (this.sessionAny(sid, link.id)) return this.feedback.announce(sid, tone, link.id);
    void link.findSession(sid).then((result) => {
      if (result === "gone" || this.links[link.id] !== link) return;
      // What it says may have stopped being news during the read.
      if (link.id === this.serverId && sid === this.readableId) return;
      if (tone === "asking" ? !link.data.awaiting[sid] : link.data.running[sid]) return;
      this.feedback.announce(sid, tone, link.id);
    });
  }

  private cueBackground(link: ServerLink, e: PipayaEvent) {
    cueBackgroundEvent(link, e, {
      cue: (kind) => this.prefs.cue(kind),
      announce: (sid, kind) => this.announce(link, sid, kind),
      isGoalActive: (sid) => this.goals.isFresh(link.id) && this.goals.of(link.id, sid)?.status === "active",
    });
  }

  /** A server's event arrived: the one in view reacts in full, the others just keep their lists and activity current. */
  private onLinkEvent(link: ServerLink, e: PipayaEvent, silent: boolean) {
    if (e.type === "group_created" || e.type === "group_updated" || e.type === "group_deleted") {
      for (const pending of this.pendingPaneRestores) {
        if (pending.link === link && pending.id === e.data.id) pending.changed = true;
      }
    }
    // Server extension pages, schedules and goals follow every server's events whether or not it is the open one.
    this.serverExtensionFeed.onEvent(link.id, e.type, e.data);
    applyLiveEvent(link.data, e);
    if (this.graphOpen) graphRuns.onEvent(link.id, e.type, e.data);
    this.followBookEvent(link, e);
    if (e.type === "device_prefs_requested") this.devicePrefs.onEvent(link.id, e.data as { deviceId?: unknown; id?: unknown });
    else if (e.type === "client_settings_updated") {
      const data = e.data as { key?: unknown; updatedAt?: unknown; origin?: unknown };
      if (data.key === "sidebar") {
        void this.sidebarSyncs.get(link.id)?.onEvent(data).catch(() => {});
      }
    }
    if (e.type === "sidebar_icons_updated") void link.refreshSidebarIcons();
    if (e.type === "acp_usage_updated") usageChanged(link.api, (e.data as { profileId?: string } | undefined)?.profileId);
    if (e.type === "configuration_updated" && (e.data as { scope?: string } | undefined)?.scope === "acp") {
      void link.refreshLaunchProfiles(true);
    }
    if (link.id === this.serverId) return this.handle(e, silent);
    if (e.type === "schedules_updated") this.schedulesTick++;
    else if (e.type === "goals_updated") this.goalsTick++;
    else if (e.type === "mcp_updated") this.mcpTick++;
    else if (e.type === "skills_updated") this.skillsTick++;
    // The client extensions of a server shown in settings follow what its other devices change.
    if (e.type === "client_settings_updated") this.idleExtensions.onEvent(link.id, e.data as { key?: unknown; updatedAt?: unknown; origin?: unknown });
    // Notices of a server not in view still reach this device.
    if (e.type === "notification" && !silent) {
      const data = e.data as { deviceId: string; notification: import("./notification-contract").NotificationSpec & { id: string; at: number } };
      void notifications.receive(data.deviceId, data.notification, link.api).catch(() => {});
    } else if (e.type === "device_revoked") notifications.revoked((e.data as { deviceId: string }).deviceId, link.api);
    if (!silent) this.cueBackground(link, e);
    if (e.type === "session_updated" && link.sessionById.get(e.data.id)?.cwd !== e.data.cwd) void link.refreshWorkspace();
    applyLinkEvent(link.data, e, () => { void link.refreshActivity(); });
    if (e.type === "question_resolved" && e.sessionId && !link.data.awaiting[e.sessionId]) {
      this.feedback.dismissSessionNotices(e.sessionId, link.id, ["asking"]);
    }
    if ((e.type === "session_updated" || e.type === "session_created") && !(e.data as Session).closed) {
      this.closedHistory.remove(link.id, (e.data as Session).id);
    }
    if (e.type === "session_updated" && (e.data as Session).closed) this.cleanupClosedSession(link.id, (e.data as Session).id, true);
    else if (e.type === "session_deleted") this.cleanupDeletedSession(link.id, (e.data as { id: string }).id, true);
    else if (e.type === "group_deleted") this.cleanupDeletedGroup(link.id, (e.data as { id: string }).id, true);
    else if (e.type === "terminal_closed") this.cleanupClosedTerminal(link.id, (e.data as { id: string }).id, true);
    if (e.type === "provider_updated" || e.type === "configuration_updated") {
      void link.refreshCatalog();
      this.configTick++;
      if (e.type === "configuration_updated") {
        const scope = (e.data as { scope?: string } | undefined)?.scope;
        if (scope === "voice") this.voiceTick++;
        void link.refreshWorkspace();
      }
    }
  }

  /**
   * The server in view is loaded and streaming: restore its open conversation and start what belongs to the open server.
   * `warm`: the link only reopened its stream after the window was in the background and replayed the events it missed,
   * so the lists and the open transcript are already current. Reloading them anyway re-rendered every message and every
   * sidebar row for nothing (that was the "wriggle" on coming back to the window, worst on Windows).
   */
  private async attach(link: ServerLink, warm = false, reset = false): Promise<void> {
    if (link !== this.link) return;
    const token = ++this.attachToken;
    const api = link.api;
    // Launch is independent of extension settings. Claim it once, ahead of background reads;
    // neither a previous transcript nor the bounded settings handoff should delay POST /sessions.
    const launch = this.pendingChat;
    if (launch) {
      this.pendingChat = null;
      void this.startChat(undefined, launch);
    }
    // The server may have been updated while it was away: ask again what it supports.
    if (!warm && this.scheduledUnsupported[link.id]) {
      const { [link.id]: _old, ...rest } = this.scheduledUnsupported;
      this.scheduledUnsupported = rest;
    }
    if (warm && this.staleGroups.has(link.id)) void this.refreshGroups(link.id);
    // Restore (or refresh) the open conversation. A warm reconnect keeps what is on screen: the replayed events already
    // brought it up to date, and a reload would rebuild the whole transcript under the reader.
    // Capture the saved id once per openServer. A later reconnect must not replace a real blank draft.
    const creating = this.restoringPane && !!this.chatLaunch;
    const want = this.activeId ?? this.restoreTarget;
    const had = Object.keys(this.chats);
    // Restoring what was open is not the user opening something: the tree stays as they folded it.
    let restoring: Promise<void> | undefined;
    const jump = this.pendingJump;
    if (jump && this.shows(jump.id)) this.pendingJump = undefined;
    if (!launch && jump && this.pendingJump === jump) {
      void this.openUnlisted(link, jump).finally(() => {
        if (token === this.attachToken && this.link === link && !this.chatLaunch) this.restoreTarget = null;
      });
    } else if (!creating) {
      this.restoreTarget = null;
      if (!launch && want && this.shows(want)) {
        if (reset && this.activeId === want && this.chats[want]) restoring = this.recoverVisible(want);
        else if (!warm || !this.activeId || !this.chats[want]) restoring = this.openSession(want, !warm, false);
      } else if (!launch && !warm && this.activeId) this.newChat();
    }
    // Parked chats missed the stream. A status-only catch-up can miss an entire completed turn.
    for (const id of had) {
      const chat = this.chats[id];
      if (!chat) continue;
      if (this.visibleIds.includes(id)) {
        if (reset && id !== this.activeId) void this.recoverVisible(id);
        continue;
      }
      if (reset && !chat.held.length) continue;
      if (!chat.hasLocalInput && !this.isSending(id)) {
        // Nothing of the user's is in it: drop it, so opening it reads the turns it missed.
        if (!warm && id !== this.liveChatPeekId) {
          chat.dispose();
          const { [id]: _missed, ...rest } = this.chats;
          this.chats = rest;
        }
        continue;
      }
      if (!warm) void this.ensureChat(id, true);
      else if (chat.held.length) void chat.catchUp();
    }
    void this.refreshServerExtensions(undefined, { skipTools: !warm });
    void this.syncLocales(); // language packs: never blocks connecting, and a server without them just has none
    if (link.catalogReady) this.ensureDraftModel();
    await Promise.all([restoring, this.attachSettings(link, token, warm)]);
    if (link.id !== this.serverId || token !== this.attachToken) return;
    if (this.pendingTerminal !== null) {
      const dir = this.pendingTerminal;
      this.pendingTerminal = null;
      void this.openTerminal(dir);
    }
    // Warm panes already started catching up in catchUpChats(); a cold reconnect reloads them.
    if (!warm && !reset) for (const id of this.visibleIds) if (id !== this.activeId && had.includes(id)) void this.ensureChat(id, true);
    const retry = () => this.links[link.id] === link && link.online;
    this.schedules.ensure(link.id, api, { retry });
    this.goals.ensure(link.id, api, { retry });
    notifications.connect(api);
    if (!warm || serverUpdater.pending) void serverUpdater.check(api, link.id, false, serverUpdater.pending);
  }

  /** Finish a jump to a chat the lists do not hold (old, closed, or just created): read it, then open it or say why not. */
  private async openUnlisted(link: ServerLink, jump: { id: string }) {
    const { id } = jump;
    const result = isTerminalId(id) ? "gone" : await link.findSession(id);
    // Another attach finished it, or the user went elsewhere meanwhile.
    if (this.pendingJump !== jump || this.link !== link) return;
    this.pendingJump = undefined;
    if (result === "found") {
      if (link.sessionById.has(id)) await this.openSession(id);
      else await this.resume(id, link.id);
    } else this.jumpFailed(result, () => void this.openAnyOn(link.id, id));
  }

  private jumpFailed(why: "gone" | "unknown", retry: () => void) {
    if (why === "gone") this.toast(t("대화를 찾을 수 없습니다."), "error");
    else this.toast(t("대화를 열지 못했습니다"), "error", undefined, { label: t("다시 시도"), run: retry });
  }

  /**
   * Open the chat of a clicked OS notification. A push does not say which server sent it, and a click can come before
   * anything is connected, so without `serverId` every saved server is asked for the chat.
   */
  async openFromNotification(id: string, serverId?: string | null): Promise<void> {
    const request = this.noticeJump = Symbol();
    const from = this.serverId;
    const target = serverId ?? await this.locateSession(id);
    if (this.noticeJump !== request || (from && this.serverId !== from)) return;
    this.noticeJump = undefined;
    if (target === "gone" || target === "unknown") return this.jumpFailed(target, () => void this.openFromNotification(id));
    // Its lists are still being read and would replace what is opened now: open it once they are in (see attach).
    if (target === this.serverId && !this.links[target]?.loaded) {
      write(this.activeKey, id);
      this.openServer(target, true, { session: id });
    } else await this.openAnyOn(target, id);
  }

  /** The saved server that has session `id`; "gone" when all of them answered no, "unknown" when one could not be asked. */
  private async locateSession(id: string): Promise<string> {
    const links = Object.values(this.links);
    const known = links.find((l) => l.sessionById.has(id) || l.closedSessionById.has(id)) ?? (links.length === 1 ? links[0] : undefined);
    if (known) return known.id;
    return new Promise((resolve) => {
      void Promise.all(links.map(async (l) => {
        let result = await l.findSession(id);
        // A phone just woken by the tap may not have its network yet.
        if (result === "unknown" && !l.loaded && await l.waitForLoaded(10_000)) result = await l.findSession(id);
        if (result === "found") resolve(l.id);
        return result;
      })).then((all) => resolve(all.includes("unknown") ? "unknown" : "gone"));
    });
  }

  private ensureDraftModel() {
    const fallback = resolveDraftFallback(this.models, this.draft, this.serverDefault);
    if (fallback) {
      this.updateDraft(fallback);
      return;
    }
    const model = this.models.find((m) => m.provider === this.draft.provider && m.id === this.draft.model);
    const clampedThinking = clampThinkingLevel(this.draft.thinkingLevel, model);
    const clampedTier = this.draft.serviceTier !== undefined ? clampServiceTier(this.draft.serviceTier, model) : this.draft.serviceTier;
    const fix: Partial<Draft> = {};
    if (clampedThinking !== this.draft.thinkingLevel) fix.thinkingLevel = clampedThinking;
    if (clampedTier !== this.draft.serviceTier) fix.serviceTier = clampedTier;
    if (fix.thinkingLevel !== undefined || fix.serviceTier !== undefined) this.updateDraft(fix);
  }

  private startingTier(provider: string, id: string): ServiceTier | null {
    return startingTierOf(this.models, this.serverDefault, provider, id);
  }

  updateDraft(patch: Partial<Draft>) {
    this.draft = applyDraftPatch(this.draft, patch, this.models, this.serverDefault);
    write(K.draft, this.draft);
  }

  /* ---------- events ---------- */

  private readonly draftLoads = new Map<ServerLink, ChatState>();

  private invalidateBootstrap(link: ServerLink) {
    const chat = this.draftLoads.get(link);
    if (!chat) return;
    this.draftLoads.delete(link);
    chat.dispose();
  }

  private handle(e: PipayaEvent, silent = false) {
    const link = this.link;
    if (!link) return;
    const loading = this.draftLoads.get(link);
    if (loading && loading.id === e.sessionId) loading.apply(e);
    if (e.type === "session_budget" && e.sessionId && !e.data.paused && this.visibleIds.includes(e.sessionId)) {
      const { used, budget } = e.data;
      this.toast(t("캐시를 제외한 누적 토큰 사용량이 예산의 80%에 도달했습니다 ({used} / {budget}).", { used, budget }), "info", e.sessionId);
    }
    if (e.type === "run_model_switched" && e.sessionId && this.visibleIds.includes(e.sessionId)) {
      type Choice = { provider: string; model: string };
      const source = e.data as Choice & { target: Choice };
      const name = (c: Choice) => modelDisplayName(this.models, c.provider, c.model);
      const sameName = name(source) === name(source.target);
      const label = (c: Choice) => sameName ? `${providerDisplayName(this.providers, c.provider)} / ${name(c)}` : name(c);
      this.toast(t("{from} 응답 오류로 {to} 모델로 전환했습니다", { from: label(source), to: label(source.target) }), "info", e.sessionId);
    }
    if (e.type === "server_update_changed") {
      serverUpdater.onServerEvent(e.data as Parameters<typeof serverUpdater.onServerEvent>[0], link.api, () => this.notifyServerUpdated());
      return;
    }
    if ((e.type === "session_updated" || e.type === "session_created") && !(e.data as Session).closed) {
      this.closedHistory.remove(link.id, (e.data as Session).id);
    }
    handleOpenServerEvent(
      {
        activeId: this.activeId,
        readableId: () => this.readableId,
        quietPeers: this.serverPrefs.quietPeers,
        sessions: this.sessions,
        closedSessions: this.closedSessions,
        groups: this.groups,
        terminals: this.terminals,
        running: link.data.running,
        compacting: link.data.compacting,
        awaiting: link.data.awaiting,
        unread: link.data.unread,
        failed: link.data.failed,
        chats: this.chats,
        setSessions: (next) => { this.sessions = next; },
        setClosedSessions: (next) => { this.closedSessions = next; },
        setGroups: (next) => { this.groups = next; },
        setToolsInfo: (next) => { this.toolsInfo = next; },
        setWorkdirInfo: (next) => { this.workdirInfo = next; },
        neighbourOf: (id) => this.neighbourOf(id),
        forgetInGroups: (id) => this.forgetInGroups(id),
        leave: (next) => this.leave(next),
        dropFull: (id) => this.dropFull(id),
        dropTerminal: (id) => this.dropTerminal(id, true),
        onSessionClosed: (id) => { if (this.serverId) this.cleanupClosedSession(this.serverId, id, true); },
        onSessionDeleted: (id) => { if (this.serverId) this.cleanupDeletedSession(this.serverId, id, true); },
        onGroupDeleted: (id) => { if (this.serverId) this.cleanupDeletedGroup(this.serverId, id, true); },
        cue: (kind) => this.prefs.cue(kind),
        announce: (sid, kind) => this.announce(link, sid, kind),
        dismissNotice: (sid, tones) => this.feedback.dismissSessionNotices(sid, this.serverId ?? undefined, tones),
        bumpSkills: () => { this.skillsTick++; },
        bumpMcp: () => { this.mcpTick++; },
        bumpSchedules: () => { this.schedulesTick++; },
        bumpGoals: () => { this.goalsTick++; },
        isGoalActive: (sid) => this.goals.isFresh(this.serverId) && this.goals.of(this.serverId, sid)?.status === "active",
        bumpConfig: () => { this.configTick++; },
        bumpVoice: () => { this.voiceTick++; },
        refreshWorkspace: () => { void this.refreshWorkspace(); },
        refreshProviders: () => { void this.refreshProviders(); },
        refreshServerExtensions: () => { void this.refreshServerExtensions(); },
        refreshActivity: () => { void link.refreshActivity(); },
        syncLocales: () => { void this.syncLocales(); },
        onClientSettings: (data) => {
          void this.settingsSync?.onEvent(data);
        },
        flushHeld: (chat) => { void this.flushHeld(chat); },
      },
      e, silent,
    );
  }

  /**
   * UI language packs published on the server. Only packs that changed since the last sync are downloaded; a failed
   * download keeps the copy already held (or none), and a server from before language packs leaves the cache untouched.
   */
  async syncLocales(): Promise<void> {
    const api = this.api;
    if (!api) return;
    try {
      const packs = await fetchLocalePacks(api);
      if (api !== this.api) return; // switched servers meanwhile: these packs are not the open one's
      setRemotePacks(packs);
    } catch {
      /* offline: keep the cached packs */
    }
  }

  async refreshProviders() {
    const link = this.link;
    if (!link) return;
    const before = this.serverDefault;
    if (!(await link.refreshCatalog()) || link !== this.link) return;
    const now = this.serverDefault;
    // The default was changed (here or from another client): new chats follow it, model and strength together.
    if (shouldAdoptServerDefault(before, now, this.models)) {
      this.updateDraft(draftFromDefault(now));
    }
    if (!now && before && this.draft.provider === before.provider && this.draft.model === before.model) {
      this.updateDraft({ serviceTier: this.startingTier(before.provider, before.model) });
    }
    this.ensureDraftModel();
  }

  /* ---------- workspace / workdir ---------- */

  /** `/home/x/workspace/proj/a` -> `proj/a`; the root itself is ".". */
  relPath(cwd: string): string {
    return relPath(cwd, this.workspace?.root);
  }

  /** Absolute path the next new chat will start in (best effort until the server confirms). */
  get workdirAbs(): string {
    return workdirAbs(this.workdir, this.workspace?.root);
  }

  /** Save the server-wide default working directory (null restores the startup default). */
  async setDefaultWorkdir(path: string | null): Promise<boolean> {
    if (!this.api) return false;
    try {
      this.workdirInfo = await this.api.setDefaultWorkdir(path);
      await this.refreshWorkspace();
      this.toast(
        path
          ? t("기본 작업 폴더를 저장했습니다")
          : t("기본 작업 폴더를 처음 설정으로 되돌렸습니다"),
        "ok",
      );
      return true;
    } catch (e) {
      this.fail(e, t("저장하지 못했습니다"));
      return false;
    }
  }

  /** Where a conversation or terminal works now: independent of its sidebar home. */
  memberDir(id: string | null | undefined): string | undefined {
    const m = id ? (this.session(id) ?? this.terminal(id)) : undefined;
    return m ? workDir(m) : undefined;
  }

  setWorkdir(path: string) {
    this.workdir = path || ".";
    write(`${K.workdir}.${this.serverId}`, this.workdir);
  }

  /* ---------- settings that belong to the open server ---------- */

  private settingsSync: ServerSettingsSync | null = null;
  /** Per-server live sync for the shared `sidebar` key, so edits on inactive servers upload too and never get overwritten on switch. */
  private sidebarSyncs = new Map<string, ServerSettingsSync>();

  private sidebarSyncKey(serverId: string): string {
    return `pipaya.sidebar-sync.${serverId}`;
  }

  private onSidebarApplied(serverId: string, sync: ServerSettingsSync) {
    if (this.sidebarSyncs.get(serverId) !== sync) return;
    if (this.sidebar.consumeProjectNamesMigration(serverId)) {
      sync.changed("sidebar");
    }
    this.prunePinnedTabsOn(serverId);
  }

  private onSidebarPulled(serverId: string, sync: ServerSettingsSync, syncedKeys: ReadonlySet<string>, serverVersion?: string) {
    if (this.sidebarSyncs.get(serverId) !== sync) return;
    // Never mark legacy migration complete if `pull()` had to skip `"sidebar"` (e.g. concurrent failed SSE GET):
    // wait until `refetchKey` actually reads remote state and triggers `onSidebarApplied`.
    if (syncedKeys.has("sidebar")) {
      const migratedFromApply = this.sidebar.consumeProjectNamesMigration(serverId);
      const clearedLegacy =
        !!serverVersion &&
        (compareVersions(serverVersion, "0.10.10") ?? -1) >= 0 &&
        this.sidebar.clearLegacyNoProjectNames(serverId) &&
        this.sidebar.hasProjectNames(serverId);
      if (migratedFromApply || clearedLegacy) {
        sync.changed("sidebar");
      }
    }
    this.prunePinnedTabsOn(serverId);
  }

  private startSidebarSync(api: Api, serverId: string, serverVersion?: string) {
    this.sidebarSyncs.get(serverId)?.dispose();
    const key = this.sidebarSyncKey(serverId);
    seedSyncKey(localStorage, `pipaya.settings-sync.${serverId}`, key, "sidebar");
    const supportsProjectNames = !!serverVersion && (compareVersions(serverVersion, "0.10.10") ?? -1) >= 0;
    const sync = new ServerSettingsSync({
      api,
      origin: notifications.id,
      storage: localStorage,
      storageKey: key,
      onPulled: (syncedKeys) => this.onSidebarPulled(serverId, sync, syncedKeys, serverVersion),
      onApplied: (k) => {
        if (k === "sidebar") this.onSidebarApplied(serverId, sync);
      },
      adapters: {
        sidebar: {
          read: (includeEmpty) => this.sidebar.shared(serverId, includeEmpty),
          apply: (v) => this.sidebar.applyShared(serverId, v),
          deferPush: supportsProjectNames ? () => this.sidebar.isLegacyNoProjectNames(serverId) : undefined,
          beforeDirtyPush: supportsProjectNames
            ? (remoteValue, sentValue) => this.sidebar.mergeLegacyProjectNamesBeforePush(serverId, remoteValue, sentValue)
            : undefined,
          onRemoteMatched: supportsProjectNames
            ? (remoteValue, sentValue) => this.sidebar.confirmRemoteProjectNames(serverId, remoteValue, sentValue)
            : undefined,
          putExtra: supportsProjectNames
            ? () => (this.sidebar.wantsProjectNamesMerge(serverId) ? { mergeProjectNames: true } : undefined)
            : undefined,
          onPutSettled: supportsProjectNames ? () => this.sidebar.clearProjectNamesMerge(serverId) : undefined,
          fallback: (v, err) => this.sidebar.fallbackShared(serverId, v, err),
          onFallbackAccepted: () => this.sidebar.markLegacyNoProjectNames(serverId),
        },
      },
    });
    this.sidebarSyncs.set(serverId, sync);
    void sync.pull().catch(() => {});
  }

  private onSidebarEdit(serverId: string) {
    const sync = this.sidebarSyncs.get(serverId);
    if (sync) {
      sync.changed("sidebar");
      return;
    }
    // Server has no live sync engine yet (offline or still connecting): mark dirty in storage so the edit wins on next pull.
    const key = this.sidebarSyncKey(serverId);
    seedSyncKey(localStorage, `pipaya.settings-sync.${serverId}`, key, "sidebar");
    markSyncDirty(localStorage, key, "sidebar");
  }
  /** The server whose extension list is currently loaded */
  private openedFor: string | null = null;
  private openedBaseUrl: string | null = null;
  private openedWasClosed = false;
  /** When each transcript was last on screen, and which were on screen at the previous sync (see syncChats). */
  private chatUsed = new Map<string, number>();
  private lastVisible = new Set<string>();
  private hoverChat?: ChatState;
  /** Transcripts of servers not in view, kept from when they were last open (see openServer); dropped with their link. */
  private parkedChats: Record<string, Record<string, ChatState>> = {};

  /**
   * The server of these transcripts was set up again with another address or token: they go on through the new connection.
   * They stay the same objects (a send waiting on its answer pushes into the object it holds), and what waited behind a
   * compaction goes back to the input instead of out on its own: the new address may be a different server.
   */
  private rebindChats(chats: Record<string, ChatState>, api: Api): void {
    for (const chat of Object.values(chats)) {
      chat.rebind(api);
      chat.restoreHeld();
    }
  }

  /** A cold switch can discard cached history, but not an unsent message or returned draft. */
  private keepLocalInput(parked: Record<string, ChatState>): Record<string, ChatState> {
    const kept: Record<string, ChatState> = {};
    for (const [id, chat] of Object.entries(parked)) {
      if (chat.hasLocalInput || this.isSending(id)) kept[id] = chat;
      else chat.dispose();
    }
    return kept;
  }

  private dropParkedChats(id: string) {
    for (const chat of Object.values(this.parkedChats[id] ?? {})) chat.dispose();
    delete this.parkedChats[id];
  }
  /** The server `chats` belongs to. */
  private parkedFor: string | null = null;
  /** Live changes to the settings and pages of server extensions, per server (the settings window can show any of them). */
  readonly serverExtensionFeed = new ServerExtensionFeed();
  /** Editors of the client extensions of saved servers that are not the open one. */
  private readonly idleExtensions = new IdleExtensionStores({ openId: () => this.serverId, apiOf: (id) => this.links[id]?.api ?? null });
  /** Bumped whenever one of those editors changed, so what shows them reads again. */
  get extensionStoreTick() { return this.idleExtensions.tick; }
  extensionStoreOf(serverId: string | null | undefined): ServerExtensionStore | null { return this.idleExtensions.of(serverId); }
  attachExtensionStore(serverId: string): Promise<void> { return this.idleExtensions.attach(serverId); }
  /** The client extensions as one server sees them (the host's when it is open, the idle editor's otherwise). */
  clientExtensionsOf(serverId: string | null | undefined) { return this.idleExtensions.clientsOf(serverId); }
  listChanged() {
    this.settingsSync?.changed("extensions");
  }
  /** Lets the update hints read each server's own client extensions (never the open server's for another server). */
  private bindUpdateHints() {
    extensionUpdates.clientsOf = (id) => { void this.extensionStoreTick; return this.clientExtensionsOf(id).map((e) => ({ id: e.id, version: e.version })); };
  }
  statesChanged() {
    this.settingsSync?.changed("extensionStates");
  }

  private async attachSettings(link: ServerLink, token: number, warm: boolean) {
    // The editor of this server (if settings had it open) sends what it still holds before the host pulls the server's copy.
    // Bounded: an unreachable server must not hold up opening it.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([this.idleExtensions.settled, new Promise<void>((resolve) => { timer = setTimeout(resolve, 3000); })]);
    } finally { clearTimeout(timer); }
    if (link.id !== this.serverId || token !== this.attachToken) return;
    // A warm reconnect already has its settings sync running: flush any offline dirty edits (or retry initial pull if
    // it failed); if the initial stream failed before `startSettingsSync` ever ran, start it now.
    if (!warm || !this.settingsSync) this.startSettingsSync(link.api, link.id);
    else void this.settingsSync.reconnect().catch(() => {});
  }

  /** (Re)start syncing the open server's shared settings. Never throws: an unreachable server just keeps the local copy. */
  private startSettingsSync(api: Api, serverId: string) {
    this.settingsSync?.dispose();
    const sync = new ServerSettingsSync({
      api,
      origin: notifications.id,
      storage: localStorage,
      storageKey: `pipaya.settings-sync.${serverId}`,
      adapters: {
        ...this.serverPrefs.adapters(serverId),
        extensions: {
          read: () => extensions.packages(),
          apply: (v) => extensions.applyPackages(v),
        },
        extensionStates: {
          read: () => extensions.states(),
          apply: (v) => extensions.applyStates(v),
        },
      },
    });
    this.settingsSync = sync;
    void sync.pull().catch(() => {});
  }

  /**
   * Drop pinned tab ids for sessions/groups/terminals that are no longer open on `serverId` (e.g. closed while offline
   * or on another server). Only runs when the link has the complete active session list (`listed && sessionsComplete`).
   */
  private prunePinnedTabsOn(serverId: string) {
    const link = this.links[serverId];
    if (!link?.listed || !link.sessionsComplete || link.cached) return;
    const active = new Set<string>([
      ...link.data.sessions.map((s) => s.id),
      ...link.data.groups.map((g) => g.id),
      ...link.data.terminals.map((t) => t.id),
    ]);
    this.sidebar.prunePinnedTabs(serverId, active, true);
  }

  /** Pre-grouping working directories per server in raw `dirOrder` sequence (what `projectBlocks` and drag-drop slot logic read). */
  rawDirsByServer: Record<string, DirBlock[]> = $derived.by(() => {
    const out: Record<string, DirBlock[]> = {};
    for (const server of this.servers) {
      const link = this.links[server.id];
      const d = link?.data;
      if (!d) continue;
      const id = server.id;
      out[id] = sidebarDirs(d.sessions, d.groups, d.terminals, {
        dirOrder: this.sidebar.dirOrder[id],
        tabOrder: this.sidebar.tabOrder[id],
        groupDir: this.sidebar.groupDir[id],
        keep: this.sidebar.pinned[id],
        pinnedTabs: this.sidebar.pinnedTabs[id],
      });
    }
    return out;
  });

  /**
   * Every server's working directories and tabs in sidebar order, built once per change and shared by the sidebar, the
   * rail, the tab bar and the shortcuts. They each used to build their own copy (and the getters rebuilt it on every read),
   * dozens of sorts of the whole session list in the second after a send. A search narrows the list, so the sidebar
   * still builds its own while a query is typed.
   */
  blocksByServer: Record<string, SidebarBlock[]> = $derived.by(() => {
    const out: Record<string, SidebarBlock[]> = {};
    for (const [id, dirs] of Object.entries(this.rawDirsByServer)) {
      const link = this.links[id];
      if (!link) continue;
      const over = this.sidebar.overrides(id);
      out[id] = withEmptyProjects(sidebarTree(dirs, link.repos, over), over.projects ?? [], this.sidebar.dirOrder[id]);
    }
    return out;
  });

  /** What the sidebar's fold-all buttons act on: each server's reachability and blocks (including the scheduled section). */
  sidebarFoldServers(serverId?: string): SidebarFoldServer[] {
    return this.servers.filter((s) => serverId === undefined || s.id === serverId).map((s) => {
      const link = this.links[s.id];
      const base = this.blocksByServer[s.id] ?? [];
      const sched = this.scheduledDirByServer[s.id];
      return {
        serverId: s.id,
        reachable: !!link && !unreachable(connectionState(link.net)),
        blocks: sched ? [...base, { kind: "dir" as const, dir: sched }] : base,
      };
    });
  }

  /** Sidebar project label for search; includes known closed-only folders in manual projects. */
  projectNameOfFolder(serverId: string, path: string): string | undefined {
    const link = this.links[serverId];
    if (!link) return;
    const overrides = this.sidebar.overrides(serverId);
    const blocks = this.blocksByServer[serverId] ?? [];
    const block = blocks.find((b) => b.kind === "project" && b.dirs.some((d) => d.path === path));
    if (block?.kind === "project") {
      return projectLabel({ root: block.root, dirs: block.dirs, repos: link.repos, home: link.workspace?.home,
        customName: this.sidebar.projectName(serverId, block.root), manualName: overrides.projects?.find((p) => manualRoot(p.id) === block.root)?.name }).name;
    }
    const manual = overrides.projects?.find((p) => p.dirs.includes(path));
    if (manual) return manual.name;
    if (overrides.ungrouped?.includes(path)) return;
    const root = link.repos[path]?.root;
    if (root) return projectLabel({ root, dirs: [], repos: link.repos, home: link.workspace?.home, customName: this.sidebar.projectName(serverId, root) }).name;
  }

  /** `serverId`: only that server's card (its header's fold-all button); omitted: every server (the shortcuts). */
  sidebarFoldSummary(serverId?: string) {
    return sidebarFoldSummary(this.sidebarFoldServers(serverId), this.sidebar);
  }

  collapseAllSidebar(serverId?: string): boolean {
    return this.sidebar.collapseAll(collectSidebarFoldTargets(this.sidebarFoldServers(serverId)));
  }

  expandAllSidebar(serverId?: string): boolean {
    return this.sidebar.expandAll(collectSidebarFoldTargets(this.sidebarFoldServers(serverId)));
  }

  /**
   * Rows per top-level entry of a server's list as drawn now (its header, then the rows open under it), so a cold start's
   * skeleton has the height the list will have. Folders start folded, so most entries are a single row.
   */
  private sidebarShape(serverId: string): number[] {
    const rows = (d: DirBlock, inProject: boolean) => 1 + (this.sidebar.isDirFolded(dirKey(serverId, d.path), inProject) ? 0 : d.tabs.length);
    const folded = this.sidebar.folded;
    const base = (this.blocksByServer[serverId] ?? []).filter(b => !hiddenByFolder(b, serverId, folded)).map(b => {
      if (b.kind === "project") {
        if (folded.includes(projectKey(serverId, b.root))) return 1;
        return 1 + (b.inline ? b.dirs[0]!.tabs.length : b.dirs.reduce((k, d) => k + rows(d, true), 0));
      }
      if (b.descendants) return 1 + (folded.includes(branchKey(serverId, b.dir.path)) ? 0 : b.dir.tabs.length);
      return rows(b.dir, false);
    });
    const sched = this.scheduledDirByServer[serverId];
    return sched ? [...base, rows(sched, false)] : base;
  }

  /** Folder `path` of a server lists no tabs under its row: folded by hand, or never opened (outside a project they start folded). */
  dirFolded(serverId: string, path: string): boolean {
    const block = this.blocksByServer[serverId]?.find(b => b.kind === "dir" ? b.dir.path === path : b.dirs.some(d => d.path === path));
    if (block?.kind === "project" && block.inline) return this.sidebar.folded.includes(projectKey(serverId, block.root));
    if (block?.kind === "dir" && block.descendants) return this.sidebar.folded.includes(branchKey(serverId, path));
    return this.sidebar.isDirFolded(dirKey(serverId, path), block?.kind === "project");
  }

  /** The same folders in the order the sidebar draws them (a project's folders together), for everything that walks them. */
  dirsByServer: Record<string, DirBlock[]> = $derived.by(() => {
    const out: Record<string, DirBlock[]> = {};
    for (const [id, blocks] of Object.entries(this.blocksByServer)) out[id] = flattenBlocks(blocks);
    return out;
  });

  /** The inbox and the work-status palette share live membership, never cached marks from an offline server. */
  workChats = $derived.by(() => Object.values(this.links).flatMap(link =>
    link.online && !link.cached ? link.data.sessions.filter(s => !s.closed).map(session => ({ server: link.id, session })) : [],
  ));
  workSummary = $derived.by(() => activitySummary(this.workChats.map(({ server, session }) => activityOf(this.links[server]!.data, session.id, server))));

  /** Dedicated scheduled-task sessions per server, kept outside regular working-directory folders (null when none). */
  scheduledDirByServer: Record<string, DirBlock | null> = $derived.by(() => {
    const out: Record<string, DirBlock | null> = {};
    for (const server of this.servers) {
      const link = this.links[server.id];
      const d = link?.data;
      if (!d) continue;
      const id = server.id;
      out[id] = scheduledDir(d.sessions, {
        tabOrder: this.sidebar.tabOrder[id],
        pinnedTabs: this.sidebar.pinnedTabs[id],
      });
    }
    return out;
  });

  /** The open server's dedicated scheduled-sessions block, if any. */
  get scheduledDir(): DirBlock | null {
    return (this.serverId && this.scheduledDirByServer[this.serverId]) || null;
  }

  /** The open server's working directories and their tabs, in sidebar order. */
  get dirs(): DirBlock[] {
    return (this.serverId && this.dirsByServer[this.serverId]) || NO_DIRS;
  }

  /** Regular working directories plus the dedicated scheduled-sessions block (if any), for tab lookup and ordering. */
  get allDirs(): DirBlock[] {
    const s = this.scheduledDir;
    return s ? [...this.dirs, s] : this.dirs;
  }

  /** The tab the focused pane is in, and its directory (regular folder or dedicated scheduled block). */
  activeTab: { dir: DirBlock; tab: Tab } | null = $derived.by(() => tabOf(this.allDirs, this.activeId));

  /** The folder whose tabs the strip shows: the open tab's, else the folder a new chat would start in. */
  get tabDir(): DirBlock | null {
    return this.activeTab?.dir ?? this.dirs.find((d) => d.path === this.workdirAbs) ?? null;
  }

  /** The tab strip launches tools in the focused chat's working folder, not its sidebar home. */
  get tabWorkdir(): string {
    return this.current?.scheduled ? SCHEDULED_DIR : this.current?.activeDir || this.tabDir?.path || this.workdirAbs;
  }

  /** The pane last focused in each tab (by tab id), so switching back to a group lands where it was left. */
  private lastPane: Record<string, string> = {};

  /**
   * The tabs `from` (as listed in `before`) became `to`: put `to` where the first of them was, in that directory, and
   * remember the directory's order so it stays that way.
   */
  private replaceTabs(before: DirBlock[], from: string[], to: string[], serverId: string | null = this.serverId) {
    if (!serverId) return;
    for (const d of before) {
      const ids = d.tabs.map((x) => x.id);
      const at = ids.findIndex((x) => from.includes(x));
      if (at < 0) continue;
      const list = ids.filter((x) => !from.includes(x) && !to.includes(x));
      list.splice(Math.min(at, list.length), 0, ...to);
      this.sidebar.placeTabs(serverId, list);
      return;
    }
  }

  /** The tab last open in each folder (by `server\0path`), so a folder button lands where that folder was left. */
  private lastTabIn: Record<string, string> = {};

  /**
   * The project whose folders' tabs the strip shows together (its header was clicked in the sidebar), or null: the strip
   * shows the open folder's alone. Opening a folder (its row) or a tab outside the project goes back to one folder.
   */
  tabProject = $state<{ serverId: string; root: string } | null>(null);

  /** The folders of project `root` on server `serverId`, in sidebar order (null: no such project listed). */
  projectDirs(serverId: string, root: string): DirBlock[] | null {
    const b = this.blocksByServer[serverId]?.find((x) => x.kind === "project" && x.root === root);
    return b?.kind === "project" ? b.dirs : null;
  }

  /**
   * The folders whose tabs the strip lists, in order: every folder of the chosen project while the open tab is in one of
   * them, else the open folder alone.
   */
  get stripDirs(): DirBlock[] {
    const cur = this.tabDir;
    const p = this.tabProject;
    const dirs = p && p.serverId === this.serverId ? this.projectDirs(p.serverId, p.root) : null;
    if (dirs && (!cur || dirs.some((d) => d.path === cur.path))) return dirs;
    return cur ? [cur] : NO_DIRS;
  }

  /**
   * The project whose folders' tabs the bar lists, or null: the one picked in the sidebar while it holds the open folder,
   * and on a phone its Git or manual project even when none was picked. Plain folders never combine tabs by path.
   */
  get barProject(): { serverId: string; root: string } | null {
    const sid = this.serverId;
    if (!sid) return null;
    const picked = this.tabProject;
    const root = barProjectRoot(
      this.blocksByServer[sid] ?? NO_BLOCKS,
      this.tabDir?.path,
      picked && picked.serverId === sid ? picked.root : null,
      viewport.phone,
    );
    return root ? { serverId: sid, root } : null;
  }

  /** The folders whose tabs the bar lists: `barProject`'s, else the ones `stripDirs` lists (the same, on a wider screen). */
  get barDirs(): DirBlock[] {
    const p = this.barProject;
    return (p && this.projectDirs(p.serverId, p.root)) ?? this.stripDirs;
  }

  /**
   * Show a whole project in the strip: the tabs of all its folders together. Stays on the open tab when it is already in
   * the project, else returns to its last visited conversation (first non-empty folder as fallback).
   */
  openProject(serverId: string, root: string) {
    const own = this.projectDirs(serverId, root);
    const landing = own && projectLanding(own, serverId, this.recentChats);
    if (!own || !landing) return;
    if (this.graphOpen) this.graphOpen = false;
    this.tabProject = { serverId, root };
    if (serverId === this.serverId && this.activeTab && own.some((d) => d.path === this.activeTab!.dir.path)) return;
    if (landing.pane) this.openIn(serverId, { session: landing.pane });
    else this.showDir(serverId, landing.dir.path);
  }

  /** A sidebar row selects its own folder, even when its pane is already open. Tab-bar clicks keep the project. */
  openSidebarTab(serverId: string, pane: string, group?: string) {
    if (!group && this.focusSeparatePane(serverId, pane)) return;
    this.tabProject = null;
    if (group && serverId === this.serverId) this.openTab(group);
    else {
      const g = group && this.groupOf(pane, serverId);
      const target = g ? panesOf(this.splitLayout(g, serverId))[0] : pane;
      this.openIn(serverId, { session: target ?? pane });
    }
  }

  /** Show a folder: the tab last used in it, else its first one. `serverId` other than the open one switches server. */
  openDir(serverId: string, path: string) {
    this.tabProject = null;
    this.showDir(serverId, path);
  }

  /**
   * Land on a folder the way a click on its row does (the tab last used in it, else its first), but keep a project shown
   * in the strip when the folder is one of its own: the previous / next folder shortcuts walk within it.
   */
  showDir(serverId: string, path: string) {
    const ov = serverId === this.serverId ? null : this.links[serverId]?.data;
    const dir = isScheduledDir(path)
      ? (this.scheduledDirByServer[serverId] ?? null)
      : (ov ? (this.dirsByServer[serverId] ?? []) : this.dirs).find((d) => d.path === path);
    if (!dir) return;
    const last = dir.tabs.find((x) => x.id === this.lastTabIn[`${serverId}\u0000${path}`]);
    const tab = last ?? dir.tabs[0];
    if (!tab) return;
    if (!ov) return this.openTab(tab.id);
    const pane = tab.kind === "group" ? tabPanes(tab).find(id => !this.outsideSplit(serverId, id)) : tab.id;
    if (pane) void this.openIn(serverId, { session: pane });
  }

  /** Show tab `id` (a group, session or terminal id): a group focuses the pane last used in it. */
  openTab(id: string) {
    const g = this.groups.find((x) => x.id === id);
    if (!g) return void this.openSession(id);
    this.revealRow(id);
    const panes = panesOf(this.splitLayout(g)).filter((x) => this.shows(x));
    const last = this.lastPane[id];
    const to = last && panes.includes(last) ? last : panes[0];
    if (to) void this.openSession(to);
  }

  async refreshWorkspace() {
    await this.link?.refreshWorkspace();
  }

  /**
   * Move to another working directory (a path under the workspace root, created on first use).
   * An open chat keeps its own directory, so this leaves it and starts a fresh chat there.
   */
  changeWorkdir(raw: string): boolean {
    const norm = normalizeWorkdir(raw, { root: this.workspace?.root, home: this.workspace?.home });
    if (!norm.ok) {
      this.toast(
        norm.error === "home"
          ? t("홈 폴더를 알 수 없어 ~를 쓸 수 없습니다")
          : norm.error === "chars"
            ? t("경로에 사용할 수 없는 문자가 있습니다")
            : t("상대 경로에는 ..을 쓸 수 없습니다. 절대 경로(/로 시작)를 입력하세요"),
        "error",
      );
      return false;
    }
    const rel = norm.path;
    const cur = this.current;
    if (this.conversation || (cur && this.serverId && inWindow(this.serverId, cur.id))) {
      this.toast(t("메인 창에서 사용하세요"), "info");
      return false;
    }
    if (this.isSending()) {
      this.toast(t("이전 메시지를 보내는 중입니다. 잠시 후 다시 시도하세요"), "info");
      return false;
    }
    if (cur && this.relPath(workDir(cur)) === rel) {
      this.chatLaunch = undefined;
      this.setWorkdir(rel);
      return true;
    }
    const chat = this.chat;
    if (cur && !this.groupOf(cur.id) && chat?.ready && !chat.loadError && !chat.hasEarlier && !chat.items.length && !chat.workdirChanges.length && !chat.settingsChanges.length && !chat.running && !chat.compacting) {
      // Keep the old folder and its editor authoritative until the new session actually opens.
      void this.startChat(this.effectiveOf(cur.id), { cwd: rel, replaceEmpty: cur.id });
      return true;
    }
    this.setWorkdir(rel);
    const p = this.tabProject;
    const nextAbs = this.workdirAbs;
    if (p && p.serverId === this.serverId && nextAbs && !this.projectDirs(p.serverId, p.root)?.some((d) => d.path === nextAbs)) {
      this.tabProject = null;
    }
    if (this.activeId || this.restoringPane) this.newChat();
    else this.chatLaunch = undefined;
    return true;
  }

  /** Drop a closed session’s visible pin; local closes record it for restoration in closedHistory. */
  cleanupClosedSession(serverId: string, id: string, remote = false): boolean {
    if (!serverId || !id) return false;
    this.feedback.dismissSessionNotices(id, serverId);
    this.forgetNext(this.sendKey(serverId, id));
    this.sessionClosing.cancelTarget(serverId, id);
    const changed = this.sidebar.unpinTab(serverId, id, remote);
    forgetGraphPin(serverId, id);
    return changed;
  }

  /** Drop every persisted and in-memory trace of a permanently deleted session. */
  cleanupDeletedSession(serverId: string, id: string, remote = false): boolean {
    if (!serverId || !id) return false;
    saveSessionNote(serverId, id, "");
    this.forgetNext(this.sendKey(serverId, id));
    this.feedback.dismissSessionNotices(id, serverId);
    this.sessionClosing.cancelTarget(serverId, id);
    this.closedHistory.remove(serverId, id);
    const changed = this.sidebar.forgetTab(serverId, id, remote);
    forgetGraphPin(serverId, id);
    const draftId = draftStorageKey(serverId, id);
    forgetDraft(draftId);
    forgetMemoryDraft(draftId);
    forgetAttachments(draftId);
    forgetMessageScroll(id);
    notifications.forgetSession(id);
    if (this.serverId === serverId) {
      if (Object.hasOwn(this.chats, id)) {
        this.chats[id]?.dispose();
        const { [id]: _, ...rest } = this.chats;
        this.chats = rest;
      }
      this.chatUsed.delete(id);
      this.lastVisible.delete(id);
    }
    const parked = this.parkedChats[serverId];
    parked?.[id]?.dispose();
    if (parked) delete parked[id];
    if (this.previousId === id && this.previousServer === serverId) {
      this.previousId = null;
      this.previousServer = null;
    }
    return changed;
  }

  /** Drop every persisted and in-memory trace of a dissolved split group. */
  cleanupDeletedGroup(serverId: string, id: string, remote = false): boolean {
    if (!serverId || !id) return false;
    const changed = this.sidebar.forgetTab(serverId, id, remote);
    this.dropFull(id);
    delete this.lastPane[id];
    const key = `${serverId}\u0000${id}`;
    const queued = this.layoutSavePending.get(key);
    if (queued) for (const r of queued.resolvers) r(false);
    this.layoutSavePending.delete(key);
    this.layoutSaveBusy.delete(key);
    return changed;
  }

  /** Drop sidebar state of a closed terminal (terminals cannot be resumed). */
  cleanupClosedTerminal(serverId: string, id: string, remote = false): boolean {
    if (!serverId || !id) return false;
    this.sessionClosing.cancelTarget(serverId, id);
    return this.sidebar.forgetTab(serverId, id, remote);
  }

  /* ---------- close / resume ---------- */

  /**
   * Hide a session from the sidebar (stopping any run). Its history stays on the server; /resume reopens it.
   * A session still at work asks first (`sessionCloseConfirm`); `force` skips that, for a close the user did not ask for.
   * `serverId` defaults to the open server; passing another server's id acts on that server without switching to it.
   */
  async close(id: string, force = false, serverId?: string | null) {
    if (this.conversation) return this.toast(t("메인 창에서 사용하세요"), "info");
    const link = this.linkOf(serverId);
    if (!link) return;
    const sid = link.id;
    const decision = force || await this.sessionClosing.request(id, sid);
    if (!decision || this.links[sid] !== link) return;
    if (decision === true) {
      await this.closeOne(link, id, true);
      return;
    }

    // Check the full selection before starting, then recheck each row after network round trips.
    const stillSafe = (target: (typeof decision)[number], nested: Set<string>) => {
      if (target.id !== id && !nested.has(target.id)) return false;
      const count = this.schedules.isFresh(sid) ? this.schedules.of(sid, target.id).count : target.info?.scheduledCount ?? 0;
      return !newCloseRisk(target.info, this.closeHoldFor(target.id, sid, count));
    };
    const nested = () => new Set(nestedCloseIds(this.rawDirsByServer[sid] ?? [], id));
    const changed = () => this.toast(t("닫을 대화의 상태가 바뀌었습니다. 다시 확인하세요."), "info");
    const initial = nested();
    if (!link.sessionById.has(id) || !decision.every((target) => stillSafe(target, initial))) return changed();
    // Keep the host until every selected child has closed. Never permanently delete even a blank session with a draft.
    const [parent, ...children] = decision;
    for (const target of [...children, parent!]) {
      if (this.links[sid] !== link || !link.sessionById.has(id)) return;
      if (!stillSafe(target, nested())) return changed();
      if (!(await this.closeOne(link, target.id, false))) return;
    }
  }

  private async closeOne(link: ServerLink, id: string, deleteIfEmpty: boolean) {
    const sid = link.id;
    const next = this.serverId === sid ? this.neighbourOf(id) : undefined;
    // Snapshot shared sidebar membership before the HTTP call so if SSE cleans it silently first, the requester still syncs once.
    const hadPin = this.sidebar.isTabPinned(sid, id);
    const hadShared = this.sidebar.hasSharedTab(sid, id);
    const scheduled = this.scheduledDirByServer[sid];
    const dirs = this.dirsByServer[sid] ?? [];
    const placement = capturePlacement(scheduled ? [...dirs, scheduled] : dirs, id, (tabId) => this.sidebar.isTabPinned(sid, tabId));
    try {
      const closed = await link.api.closeSession(id, deleteIfEmpty);
      if (this.links[sid] !== link) return;
      this.forgetInGroupsOn(link, id);
      link.data.sessions = link.data.sessions.filter((x) => x.id !== id);
      link.data.closedSessions = closed
        ? [closed, ...link.data.closedSessions.filter((x) => x.id !== id)]
        : link.data.closedSessions.filter((x) => x.id !== id);
      if (closed && placement?.group) placement.closedAt = closed.updatedAt;
      if (closed) this.closedHistory.push({ server: sid, session: closed.id, placement, ...(hadPin ? { pinned: true } : {}) });
      else this.closedHistory.remove(sid, id);
      link.data.running[id] = false;
      delete link.data.compacting[id];
      link.data.awaiting[id] = 0;
      delete link.data.unread[id];
      delete link.data.failed[id];
      const changed = closed === undefined ? this.cleanupDeletedSession(sid, id) : this.cleanupClosedSession(sid, id);
      if (!changed && (closed === undefined ? hadShared : hadPin)) this.onSidebarEdit(sid);
      if (this.graphPeek?.server === sid && this.graphPeek?.session === id) this.ui.closePeek();
      if (this.ui.chatPeek?.server === sid && this.ui.chatPeek?.session === id) this.ui.closeChatPeek();
      if (this.graphFrom?.server === sid && this.graphFrom?.session === id) this.graphFrom = next ? { server: sid, session: next } : null;
      if (this.serverId === sid && this.activeId === id) {
        if (this.graphOpen) {
          this.activeId = null;
          try {
            localStorage.removeItem(this.activeKey);
          } catch {
            /* ignore */
          }
          this.resetNewChatDraft();
        } else {
          this.leave(next);
        }
      }
      void link.refreshWorkspace();
      return true;
    } catch (e) {
      this.probeIfNetwork(link, e);
      this.fail(e, t("닫지 못했습니다"));
    }
  }

  private neighbourOf(id: string): string | undefined {
    return findSessionNeighbour({
      id,
      group: this.groupOf(id),
      dirs: this.allDirs,
      lastPane: this.lastPane,
      shows: (x) => this.shows(x),
    });
  }

  private forgetInGroupsOn(link: ServerLink, id: string) {
    const next = stripSessionFromGroups(link.data.groups, id);
    if (next) link.data.groups = next;
  }

  private forgetInGroups(id: string) {
    if (this.link) this.forgetInGroupsOn(this.link, id);
  }

  private guardGroupLimit(group: Group | undefined, sessionId?: string): boolean {
    if (canAddToGroup(group, sessionId)) return true;
    this.toast(t("그룹에는 대화를 최대 {n}개까지 넣을 수 있습니다", { n: MAX_PANES }), "error");
    return false;
  }

  /** The focused session is gone: focus its neighbour (see `neighbourOf`) if there is one, else fall back to a blank chat. */
  private leave(next?: string) {
    if (this.graphOpen) {
      const gone = this.activeId;
      if (this.graphPeek?.server === this.serverId && this.graphPeek?.session === gone) this.graphPeek = null;
      if (this.graphFrom?.server === this.serverId && this.graphFrom?.session === gone) {
        this.graphFrom = next && this.serverId ? { server: this.serverId, session: next } : null;
      }
      this.activeId = null;
      try {
        localStorage.removeItem(this.activeKey);
      } catch {
        /* ignore */
      }
      this.resetNewChatDraft();
      return;
    }
    if (next && this.shows(next)) void this.openSession(next);
    else this.newChat();
  }

  /** Close the focused session (focus moves to a remaining pane of its group, see `close`). */
  async closeActive() {
    if (isTerminalId(this.activeId)) await this.closeTerminal(this.activeId);
    else if (this.activeId) await this.close(this.activeId);
  }

  /** A delayed restore still belongs in the sidebar, but newer navigation wins focus. */
  private pendingRestoreFocus?: symbol;
  private restoreFocusGuard() {
    const request = this.pendingRestoreFocus = Symbol();
    const server = this.serverId, active = this.activeId, launch = this.chatLaunch;
    return () => this.pendingRestoreFocus === request && this.serverId === server && this.activeId === active && this.chatLaunch === launch;
  }

  /** Reopen the most recently closed session (LIFO, across servers), focusing it without replacing a split pane. */
  reopenLastClosed(): Promise<boolean> {
    const current = this.restoreFocusGuard();
    const run = this.reopenQueue.then(() =>
      reopenLastClosedSession(this.closedHistory, {
        hasServer: (sid) => !!this.links[sid],
        isOpen: (sid, id) => !!this.links[sid]?.sessionById.has(id),
        reopen: async (entry) => {
          const link = this.links[entry.server];
          if (!link) throw new ApiError(404, "server_removed", "Server removed");
          const session = await link.api.patchSession(entry.session, { closed: false });
          return { link, session };
        },
        isNotFound: (err) => err instanceof ApiError && err.status === 404,
        onNotFound: (entry) => {
          const link = this.links[entry.server];
          if (link) link.data.closedSessions = link.data.closedSessions.filter((x) => x.id !== entry.session);
        },
        onReopened: async (entry, { link, session }) => {
          if (this.links[entry.server] !== link) return;
          await this.acceptRestored(link, session, entry);
          if (this.links[entry.server] === link && current() && link.sessionById.has(session.id)) this.focusRestored(link, session.id);
        },
        onError: (entry, err) => {
          const link = this.links[entry.server];
          if (link) this.probeIfNetwork(link, err);
          this.fail(err, t("다시 열지 못했습니다"));
        },
        onEmpty: () => {
          if (!current()) return;
          const sid = this.serverId;
          if (sid) this.openSessions(sid);
          else this.toast(t("다시 열 대화가 없습니다"), "info");
        },
      }).catch((err) => {
        this.fail(err, t("다시 열지 못했습니다"));
        return false;
      }),
    );
    this.reopenQueue = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  private restoreTabPlacement(serverId: string, tab: string, place: ClosedPlacement) {
    const dir = isScheduledDir(place.folder) ? this.scheduledDirByServer[serverId] : this.dirsByServer[serverId]?.find((d) => d.path === place.folder);
    if (!dir) return;
    const pinned = this.sidebar.isTabPinned(serverId, tab);
    const visible = dir.tabs.filter((x) => this.sidebar.isTabPinned(serverId, x.id) === pinned).map((x) => x.id);
    const order = restoredOrder(visible, tab, place);
    if (order) this.sidebar.placeTabs(serverId, order);
  }

  /** A create followed by a delete during the POST must not look like an unchanged missing group. */
  private pendingPaneRestores = new Set<{ link: ServerLink; id: string; changed: boolean }>();

  private async acceptRestored(link: ServerLink, session: Session, entry?: ClosedSessionEntry) {
    this.closedHistory.remove(link.id, session.id);
    link.data.closedSessions = link.data.closedSessions.filter((s) => s.id !== session.id);
    const idx = link.data.sessions.findIndex((s) => s.id === session.id);
    if (idx >= 0) link.data.sessions[idx] = session;
    else link.data.sessions.unshift(session);
    if (entry?.pinned && !this.sidebar.isTabPinned(link.id, session.id)) this.sidebar.toggleTabPinned(link.id, session.id);
    const place = entry?.placement;
    if (!place) return;
    if (!place.group) return this.restoreTabPlacement(link.id, session.id, place);
    if (place.closedAt === undefined) return;
    const groupId = place.group;
    const saving = () => this.layoutSaveBusy.has(`${link.id}\u0000${groupId}`);
    if (saving()) return;
    const before = link.data.groups.find((g) => g.id === groupId);
    // The chat was already reopened. A conflict, restart or older server must leave it usable as a lone tab.
    const pending = { link, id: groupId, changed: false };
    this.pendingPaneRestores.add(pending);
    const restored = await link.api.restoreGroupPane(groupId, session.id, place.closedAt)
      .catch(() => null).finally(() => this.pendingPaneRestores.delete(pending));
    if (!restored || this.links[link.id] !== link || saving() || !link.sessionById.has(session.id)) return;
    const index = link.data.groups.findIndex((g) => g.id === groupId);
    const current = link.data.groups[index];
    // Never replay a stale HTTP response over a newer SSE update or a local drag.
    if (!pending.changed && current === before) {
      if (index >= 0) link.data.groups[index] = restored;
      else link.data.groups.push(restored);
    } else if (!current || current.updatedAt !== restored.updatedAt || !layoutHas(current.layout, session.id)) return;
    if (!place.dissolved) return; // A surviving group retains any changes to its pin and order.
    this.sidebar.pin(link.id, [], [], { [groupId]: place.folder });
    if (place.groupPinned && !this.sidebar.isTabPinned(link.id, groupId)) this.sidebar.toggleTabPinned(link.id, groupId);
    this.restoreTabPlacement(link.id, groupId, place);
  }

  private focusRestored(link: ServerLink, id: string) {
    this.zoomId = null;
    this.graphOpen = false;
    this.ui.closePeek();
    if (link.id === this.serverId && this.net !== "idle") void this.openSession(id, true);
    else this.openIn(link.id, { session: id });
    void link.refreshWorkspace();
  }

  /** Restore to the sidebar, optionally focusing the chat without replacing any split pane. */
  async restoreClosed(serverId: string, id: string, focus = false): Promise<Session | undefined> {
    const link = this.links[serverId];
    if (!link) return;
    const current = focus ? this.restoreFocusGuard() : undefined;
    // Capture before PATCH: its SSE event can clear the undo entry before the response arrives.
    const entry = this.closedHistory.get(serverId, id);
    const session = await link.api.patchSession(id, { closed: false });
    if (this.links[serverId] !== link) return;
    await this.acceptRestored(link, session, entry);
    if (this.links[serverId] !== link) return;
    if (current?.() && link.sessionById.has(id)) this.focusRestored(link, id);
    return session;
  }

  /** Reopen a closed session and show it. */
  async resume(id: string, serverId = this.serverId): Promise<boolean> {
    if (!serverId) return false;
    if (this.conversation) return this.showInMain(serverId, id);
    try {
      return !!await this.restoreClosed(serverId, id, true);
    } catch (e) {
      const link = this.links[serverId];
      if (link) this.probeIfNetwork(link, e);
      this.fail(e, t("다시 열지 못했습니다"));
      return false;
    }
  }

  /** Open a session whether it is active or closed (closed ones are resumed first). */
  async openAny(id: string) {
    if (this.serverId) await this.openAnyOn(this.serverId, id);
  }

  /** Open an active or closed session on a specific server, resuming it first if closed. */
  async openAnyOn(serverId: string, id: string, closed?: boolean) {
    if (this.conversation) {
      await this.showInMain(serverId, id);
      return;
    }
    const link = this.links[serverId];
    if (!link) return;
    if (!link.sessionById.has(id) && (link.closedSessionById.has(id) || (closed ?? serverId === this.serverId))) {
      await this.resume(id, serverId);
      return;
    }
    if (serverId === this.serverId) await this.openSession(id);
    else this.openIn(serverId, { session: id });
  }

  async listClosed(): Promise<Session[]> {
    return this.api ? this.api.allSessions(true) : [];
  }

  /** Every session, active and closed (for /tree). */
  async listAll(): Promise<Session[]> {
    return this.api ? this.api.allSessions() : [];
  }

  /* ---------- navigation ---------- */

  newChat() {
    if (this.conversation) return this.toast(t("메인 창에서 사용하세요"), "info");
    this.restoreTarget = null;
    this.pendingRestoreFocus = undefined;
    this.pendingJump = undefined;
    this.noticeJump = undefined;
    this.chatLaunch = undefined;
    this.graphOpen = false;
    this.ui.closePeek();
    this.ui.closeChatPeek();
    this.rememberPrevious();
    this.activeId = null;
    try {
      localStorage.removeItem(this.activeKey);
    } catch {
      /* ignore */
    }
    this.sidebar.open = false;
    this.resetNewChatDraft();
  }

  private resetNewChatDraft() {
    // A new chat starts from the server default, not from a model picked in an earlier new chat.
    const d = this.serverDefault;
    if (d && this.models.some((m) => m.provider === d.provider && m.id === d.model && m.configured && m.available !== false))
      this.updateDraft(draftFromDefault(d));
    else {
      this.ensureDraftModel();
      this.updateDraft({ serviceTier: this.startingTier(this.draft.provider, this.draft.model) });
    }
  }

  private launchPrefs = $state<Record<string, LaunchPrefs>>({});

  launchPrefsOf(serverId: string): LaunchPrefs {
    return this.launchPrefs[serverId] ?? readLaunchPrefs(read(`${K.sessionLaunch}.${serverId}`, null));
  }

  setLaunchDefault(serverId: string, value: LaunchDefault) {
    if (this.links[serverId]) this.saveLaunchPrefs(serverId, { ...this.launchPrefsOf(serverId), default: value });
  }

  private saveLaunchPrefs(serverId: string, prefs: LaunchPrefs) {
    this.launchPrefs[serverId] = prefs;
    write(`${K.sessionLaunch}.${serverId}`, prefs);
  }

  private forgetLaunchPrefs(serverId: string) {
    delete this.launchPrefs[serverId];
    remove(`${K.sessionLaunch}.${serverId}`);
  }

  private preparingChat?: { key: string; retryAt: number; declined: boolean };

  private waitingForLaunch(link: ServerLink): boolean {
    return link.loadingLaunchProfiles && needsLaunchProfiles(this.launchPrefsOf(link.id), link.launchChoices, link.models, link.serverDefault, link.launchProfilesInvalidated);
  }

  /** A launch menu opened or typing began in a session-less draft. Never wait for this hint. */
  prepareChat(serverId: string | null, cwd: string, source: "chat" | "menu" | "draft" = "chat") {
    const link = serverId && this.links[serverId];
    if (!link || !link.online || !link.loaded || link.catalogStale) return;
    const draft = source === "draft";
    if (!draft && this.waitingForLaunch(link)) return;
    const choice = draft ? this.draft : resolveLaunch(this.launchPrefsOf(link.id), link.launchChoices, link.models, link.serverDefault, undefined, link.endpointDefaults);
    if (!choice?.model || !isAcpProvider(choice.provider)) return;
    // A menu click alone is speculative: the person may still choose Terminal.
    if (source === "menu" && !needsEarlyPrepare(choice.provider)) return;
    const { provider, model } = choice;
    const key = JSON.stringify([link.id, provider, model, cwd]);
    const last = this.preparingChat;
    const at = Date.now();
    if (last?.key === key && at < last.retryAt) return;
    const hint = { key, retryAt: at + 10_000, declined: false };
    this.preparingChat = hint;
    void link.api.prepareAcp(provider, model, cwd).then(({ warm }) => {
      // A previous standby may still be closing. Allow one earlier retry on input after
      // the spawn cooldown; sustained refusals (e.g. full pool) keep the normal backoff.
      if (!warm && this.preparingChat === hint) {
        hint.declined = true;
        if (last?.key !== key || !last.declined) hint.retryAt = at + 2_000;
      }
    }).catch(() => {}); // older servers simply start on create
  }

  /** Observe before POST and validate at installation, not when the HTTP response first arrives. */
  private async createChat(link: ServerLink, input: CreateSessionInput, launch: boolean) {
    const finish = link.watchCreation?.();
    try {
      const { bootstrap, ...session } = await link.api.createSession(input, launch, !!finish);
      const initial = finish && bootstrap?.chat && bootstrap.status && bootstrap.usage ? { ...bootstrap, ...session } : undefined;
      return { session, initial, finish };
    } catch (e) {
      finish?.();
      throw e;
    }
  }

  /** Start a fresh session in the requested folder, even if another empty session is already open. */
  async startChat(selection?: Draft, { cwd = this.workdir, replaceEmpty }: { cwd?: string; replaceEmpty?: string } = {}): Promise<void> {
    const link = this.link;
    if (!link) return this.newChat();
    const sid = link.id;
    const dir = this.relPath(cwd || ".");
    const key = JSON.stringify([dir, replaceEmpty, selection?.provider, selection?.model, selection?.thinkingLevel, selection?.serviceTier, selection?.accountPinned]);
    const task = this.beginLaunch(link, `chat:${key}`, t("새 대화를 만드는 중…"));
    if (!task) return;
    const { current, launch } = task;
    task.allowReclaim(true);
    try {
      this.preparingChat = undefined;
      if (link.catalogReady === false) {
        const verified = await link.waitForCatalog();
        if (!current()) return;
        if (!verified) return this.toast(t("목록을 불러오지 못했습니다"), "error");
      }
      if (!selection && this.waitingForLaunch(link)) {
        await link.waitForLaunchProfiles();
        if (!current()) return;
      }
      if (link.catalogReady === false) return;
      const d = selection ?? resolveLaunch(this.launchPrefsOf(sid), link.launchChoices, link.models, link.serverDefault, undefined, link.endpointDefaults);
      if (!d?.model) return replaceEmpty ? this.toastNoModel() : this.newChat();
      if (replaceEmpty) this.folderLaunch = { launch, source: replaceEmpty };
      const { session: s, initial, finish } = await this.createChat(link, {
        cwd: cwd && cwd !== "." ? cwd : undefined,
        provider: d.provider,
        model: d.model,
        thinkingLevel: selection ? normalizeThinking(selection.thinkingLevel) : d.thinkingLevel,
        serviceTier: d.serviceTier,
        ...(selection?.accountPinned ? { accountPinned: true } : {}),
      }, true);
      const bootstrap = finish?.(s.id) ? initial : undefined;
      task.allowReclaim(false);
      if (this.links[sid] !== link) return;
      if (!link.data.sessions.some((x) => x.id === s.id)) link.data.sessions.unshift(s);
      if (!current()) return;
      this.saveLaunchPrefs(sid, { ...this.launchPrefsOf(sid), recent: launchConnection(s) });
      if (!replaceEmpty) {
        this.ui.enteringChat = s.id;
        void tick().then(() => {
          if (this.ui.enteringChat === s.id) this.ui.enteringChat = null;
        });
      }
      await this.openSession(s.id, true, true, { created: true, bootstrap });
      if (replaceEmpty && this.link === link && this.activeId === s.id && this.chat?.ready && !this.chat.loadError) {
        // No transcript does not mean no user data. Keep a drafted tab in its original folder,
        // even if typing or an attachment arrived during the create request.
        const old = this.chatOf(replaceEmpty);
        if (old?.ready && !old.loadError && !old.hasEarlier && !old.items.length && !old.workdirChanges.length && !old.settingsChanges.length && !old.running && !old.compacting &&
          !this.isSending(replaceEmpty) && !this.groupOf(replaceEmpty) && !inWindow(sid, replaceEmpty) &&
          !this.closeHoldFor(replaceEmpty, sid, this.schedules.of(sid, replaceEmpty).count) &&
          !nestedCloseIds(this.rawDirsByServer[sid] ?? [], replaceEmpty).length &&
          !hasDraft(replaceEmpty, sid) && !freshDraft(draftStorageKey(sid, replaceEmpty)) && !freshDraft(replaceEmpty)) {
          await this.close(replaceEmpty, true, sid);
        }
      }
    } catch (e) {
      this.probeIfNetwork(link, e);
      this.fail(e, t("새 대화를 만들지 못했습니다"));
    } finally {
      task.finish();
      if (this.folderLaunch?.launch === launch) this.folderLaunch = undefined;
    }
  }

  /** `/new` and the shortcut use the same launch default, but keep the focused session's effective cwd. */
  async newChatInPane(): Promise<void> {
    this.pendingJump = undefined;
    this.noticeJump = undefined;
    this.pendingChat = null;
    const from = this.session(this.focusedSessionId);
    return this.startChat(undefined, { cwd: from ? workDir(from) : undefined });
  }

  /**
   * `/clear` (and its shortcut): start over in the focused pane only. The pane's session is swapped for a new one (same
   * tools, working directory/worktree, model settings, solo pin/tab position, and graph pin), in a group as well as
   * outside one, and the rest of the group stays as it is. The server keeps a title and handle the user chose and starts
   * automatic ones over. The old chat is closed (still on the server, reopened from the conversation list). Without an
   * open chat this is a plain `startChat`.
   */
  async clearChatInPane(): Promise<void> {
    if (this.conversation) return this.toast(t("메인 창에서 사용하세요"), "info");
    if (this.chatPeek) return this.toast(t("미리 보기를 닫고 대화를 연 뒤 다시 시도하세요"), "info");
    const link = this.link;
    const from = this.session(this.activeId);
    if (!link || !from) return this.startChat();
    const sid = link.id;
    const task = this.beginLaunch(link, `clear:${from.id}`, t("새 대화를 만드는 중…"));
    if (!task) return;
    try {
      const { input, activeDir } = buildClearedSessionInput(from);
      let made: Session;
      try {
        // Servers with tool overrides transfer the handle and preferences atomically. Never retry a
        // failed clear as a plain create: the server might already have moved the handle.
        made = from.toolOverrides === undefined ? await link.api.createSession(input) : await link.api.clearSession(from.id);
      } catch (e) {
        this.probeIfNetwork(link, e);
        return this.fail(e, t("새 대화를 만들지 못했습니다"));
      }
      if (this.links[sid] !== link) return;
      if (activeDir && from.toolOverrides === undefined) {
        try {
          made = await link.api.patchSession(made.id, { workDir: activeDir });
        } catch (e) {
          this.probeIfNetwork(link, e);
          this.fail(e, t("작업 폴더를 옮기지 못했습니다"), this.serverId === sid ? made.id : null);
        }
        if (this.links[sid] !== link) return;
      }
      // Re-read group membership after awaits in case the user grouped/ungrouped `from` while creating.
      const g = link.data.groups.find((x) => layoutHas(x.layout, from.id));
      const before = this.dirsByServer[sid] ?? [];
      const existing = link.data.sessions.findIndex((x) => x.id === made.id);
      if (existing >= 0) link.data.sessions[existing] = made;
      else link.data.sessions.unshift(made);
      // Carry over solo tab pin/order, graph pin, and lastTabIn BEFORE closing `from`, so the incoming
      // `session_updated (closed: true)` cleanup for `from.id` is a no-op and never unpins `made.id`.
      // If closing `from` later fails, `made` intentionally keeps the transferred pin/slot as the focused replacement.
      if (!g) {
        const dirTabs = made.cwd === from.cwd ? tabOf(before, from.id)?.dir.tabs.map((x) => x.id) : undefined;
        this.sidebar.replaceTab(sid, from.id, made.id, dirTabs);
      }
      transferGraphPin(sid, from.id, made.id);
      for (const [k, v] of Object.entries(this.lastTabIn)) {
        if (k.startsWith(`${sid}\u0000`) && v === from.id) this.lastTabIn[k] = made.id;
      }
      // Swap layout and focus in the same tick, and only then close the old session: the screen never passes through a
      // state where the focused session is gone or outside its group (that made the whole app flash).
      const saving = g ? this.saveLayout(g.id, replaceSession(g.layout, from.id, made.id), true, sid) : Promise.resolve();
      const opening = this.link === link && this.activeId === from.id
        ? this.openSession(made.id, false, true, { replacing: from.id }) : Promise.resolve();
      await Promise.all([saving, opening]);
      if (g) void this.refreshGroups(sid); // the server is the authority on who is in which group
      // The replaced session leaves the active list instead of dropping out of the group as a loose session.
      try {
        const closed = await link.api.patchSession(from.id, { closed: true });
        if (this.links[sid] !== link) return;
        link.data.sessions = link.data.sessions.filter((x) => x.id !== from.id);
        link.data.closedSessions = [closed, ...link.data.closedSessions.filter((x) => x.id !== closed.id)];
        this.closedHistory.push({ server: sid, session: closed.id });
        link.data.running[from.id] = false;
        delete link.data.compacting[from.id];
        link.data.awaiting[from.id] = 0;
        delete link.data.unread[from.id];
        delete link.data.failed[from.id];
      } catch (e) {
        this.probeIfNetwork(link, e);
        this.fail(e, t("닫지 못했습니다"), this.serverId === sid ? from.id : null);
      }
    } finally {
      task.finish();
    }
  }

  /**
   * Unfold the sidebar rows that hold `id`'s folder (its project and its server), so the folder whose tabs the tab bar now
   * shows is listed rather than hidden under a folded node. The folder itself stays as the user left it.
   */
  private revealRow(id: string): void {
    const sid = this.serverId;
    if (!sid) return;
    // the folder as the sidebar lists it (a group's is the one it was placed under), else the pane's own directory
    const path = tabOf(this.dirs, id)?.dir.path ?? this.memberDir(id);
    const block = path ? this.blocksByServer[sid]?.find(b => b.kind === "dir" ? b.dir.path === path : b.dirs.some(d => d.path === path)) : undefined;
    if (block?.kind === "dir" && block.section) this.sidebar.reveal(branchKey(sid, block.section));
    // when the tab bar shows the whole project, its folded header already stands for it (like a folded folder), so keep the fold as the user left it
    const bar = this.barProject;
    if (block?.kind === "project" && !(bar?.serverId === sid && bar.root === block.root)) {
      this.sidebar.reveal(projectKey(sid, block.root));
    }
    const tab = tabOf(this.dirs, id)?.tab;
    if (tab?.kind === "session" && tab.under) this.sidebar.reveal(nestKey(tab.under));
    this.sidebar.reveal(sid);
  }

  /**
   * Focus a session (showing its group if it has one). `reveal` false leaves the sidebar's folds alone (restoring what
   * was open on connect is not the user opening something).
   */
  async openSession(id: string, force = false, reveal = true, options?: { created?: boolean; replacing?: string; bootstrap?: SessionDetail }) {
    if (!this.api) return;
    if (this.conversation) {
      if (this.conversation.session !== id) await this.showInMain(this.conversation.server, id);
      return;
    }
    this.restoreTarget = null;
    const completed = this.unread[id] && activityOf(this, id) === "done";
    // /clear swaps the pane under the user. It is not another navigation: before closing the source,
    // rebase a later launch onto its replacement and leave a preview over the pane alone.
    const replacing = options?.replacing && options.replacing === this.activeId;
    if (replacing) {
      const pending = this.chatLaunch;
      if (pending && pending.server === this.serverId && pending.focus === this.activeId) pending.focus = id;
      if (this.chatPeek?.session === this.activeId && this.chatPeek.server === this.serverId) this.ui.closeChatPeek();
    } else {
      if (reveal) this.noticeJump = undefined;
      if (reveal || this.activeId !== id) {
        this.pendingJump = undefined;
        this.chatLaunch = undefined;
        this.pendingRestoreFocus = undefined;
      }
      this.ui.closeChatPeek();
    }
    // opening a chat leaves the graph, unless it is the one the graph's quick look shows
    if (this.graphPeek?.session !== id) this.graphOpen = false;
    if (reveal) this.recordChatVisit(id);
    // Navigation from a notification or a group tab must reveal its target before acknowledging it.
    if (!this.graphOpen && this.zoomId && this.zoomId !== id) this.zoomId = null;
    if (!force && this.activeId === id && (this.chats[id] || isTerminalId(id))) {
      // already open: only make sure its row can be seen (it may sit under a fold the user made since)
      if (reveal) {
        this.revealRow(id);
        if (workspaceViewer.activeFile) workspaceViewer.deactivateFile(); // a file covers the chat that was asked for
      }
      this.sidebar.open = false;
      this.markSeen();
      return;
    }
    if (this.activeId !== id) this.rememberPrevious();
    this.activeId = id;
    write(this.activeKey, id);
    const g = this.groupOf(id);
    if (g) this.lastPane[g.id] = id;
    const at = this.serverId ? tabOf(this.allDirs, id) : null;
    if (at && this.serverId) this.lastTabIn[`${this.serverId}\u0000${at.dir.path}`] = at.tab.id;
    // a tab outside the project shown in the strip: back to one folder's tabs
    const p = this.tabProject;
    if (at && p && (p.serverId !== this.serverId || !this.projectDirs(p.serverId, p.root)?.some((d) => d.path === at.dir.path))) this.tabProject = null;
    if (reveal) this.revealRow(id);
    const cwd = this.memberDir(id);
    if (cwd) this.setWorkdir(this.relPath(cwd));
    this.sidebar.open = false;
    this.markSeen();
    if (isTerminalId(id)) return;
    // POST /sessions already started this CLI. Do not compete for a socket with its transcript.
    if (options?.created && isAcpChat(this.session(id)) && this.serverId) this.acpWarmer.mark(`${this.serverId}\0${id}`);
    else this.warmChat(id);
    const loading = this.ensureChat(id, force, options?.created, options?.bootstrap);
    const chat = this.chats[id];
    if (completed && chat) chat.showLatestPrompt = true;
    await loading;
  }

  /** Asks the server for each CLI chat at most every 20s; keyed by server so two servers' ids never share a wait. */
  private acpWarmer = new AcpWarmer((key) => {
    const [sid, id] = key.split("\0") as [string, string];
    const link = this.links[sid];
    return link ? link.api.warmAcp(id) : Promise.resolve();
  });

  /**
   * A CLI chat was opened, or its composer focused or typed in: its agent CLI starts now (seconds), so the prompt does not
   * wait for it. Nothing for API chats, a chat that is busy, or one the server cannot serve as a chat.
   */
  warmChat(id: string | null | undefined) {
    const sid = this.serverId;
    const s = this.session(id);
    if (!sid || !s || s.closed || s.scheduled || !isAcpChat(s) || this.chats[s.id]?.running || this.nextConnection(s.id)) return;
    this.acpWarmer.poke(`${sid}\0${s.id}`);
  }

  /**
   * The pointer is on a conversation's row: start reading its transcript so the click finds it ready (or nearly) instead of
   * starting the request then. It joins the cached transcripts, so events keep it current, and is the first to go when the
   * cache is trimmed (it was never seen).
   */
  prefetchChat(serverId: string, id: string, phase: "read" | "prepare" = "read") {
    if (serverId !== this.serverId || isTerminalId(id)) return;
    const session = this.session(id);
    if (!session) return;
    if (phase === "prepare") {
      const link = this.link;
      if (!link?.online || !link.loaded || link.catalogStale || !isAcpChat(session) || !needsEarlyPrepare(session.provider) ||
          session.closed || session.scheduled || this.activeId === id || this.visibleIds.includes(id) || this.running[id] ||
          this.chats[id]?.running || this.chats[id]?.acp || this.isSending(null) || this.isSending(id) || this.nextConnection(id)) return;
      // A hover must never suppress a real open/warm request. Limit speculative traffic
      // across all rows, including chats already in the transcript cache.
      const now = Date.now();
      if (now < (this.resumeHintAfter ?? 0)) return;
      this.resumeHintAfter = now + 2_000;
      void link.api.prepareAcpResume(id).catch(() => {});
      return;
    }
    if (this.chats[id]) return;
    // The creation event can expose the draft's row before POST /sessions returns its id.
    // Don't let a speculative hover take ownership while a first send is preparing its transcript.
    if (this.isSending(null)) return;
    // A pointer can traverse the entire sidebar without changing visibleIds, so the
    // ordinary navigation eviction never runs. Keep one extra speculative slot.
    if (this.hoverChat) this.dropHover(this.hoverChat);
    const loading = this.ensureChat(id);
    const chat = this.chatOf(id);
    if (!chat) return;
    this.hoverChat = chat;
    void loading.then(() => {
      if (!chat.ready && this.hoverChat === chat) this.dropHover(chat);
    });
  }

  private resumeHintAfter?: number;

  private dropHover(chat: ChatState) {
    this.hoverChat = undefined;
    const id = chat.id;
    if (this.chats[id] !== chat || chat.hasLocalInput || this.isSending(id) || this.visibleIds.includes(id)) return;
    chat.dispose();
    const { [id]: _old, ...rest } = this.chats;
    this.chats = rest;
  }

  /** Keep the server's sidebar/tab activity aligned with what a session load or catch-up just read. */
  private syncChatStatus(chat: ChatState, kind: "load" | "catchUp") {
    // The link of now, not of when the chat was opened: it may have been rebuilt since (see rebindChats).
    const link = this.link;
    if (!link || this.chats[chat.id] !== chat) return;
    const active = Boolean(chat.running || chat.compacting);
    if (Boolean(link.data.running[chat.id]) !== active) link.data.running[chat.id] = active;
    if (!active) delete link.data.compacting[chat.id];
    if (kind === "load") {
      chatRecovered(chat);
      const awaiting = Object.values(chat.tools).filter((t) => t.state === "awaiting_input").length;
      if ((link.data.awaiting[chat.id] ?? 0) !== awaiting) link.data.awaiting[chat.id] = awaiting;
    }
    // If compaction finished while disconnected, flush messages held behind it now instead of stranding them.
    if (!chat.compacting && chat.held.length) void this.flushHeld(chat);
  }

  private chatState(id: string, api: Api): ChatState {
    return new ChatState(id, api, (chat, kind) => this.syncChatStatus(chat, kind));
  }

  private recoverVisible(id: string) {
    const chat = this.chats[id], link = this.link;
    if (!chat || !link) return;
    return recoverChat(chat, () => this.link === link && link.online && this.chats[id] === chat &&
      (this.visibleIds.includes(id) || !!chat.held.length), () => this.isSending(id));
  }

  /** Make sure a session's transcript is loaded. `fresh` reloads it from the server. */
  async ensureChat(id: string, fresh = false, created = false, bootstrap?: SessionDetail): Promise<void> {
    const api = this.api;
    const link = this.link;
    if (!api || !link) return;
    if (needsCliChatUpdate(this.session(id))) return;
    const recovery = this.recoverVisible(id);
    if (recovery) return recovery;
    if (this.chats[id] && !fresh) return;
    // Coming back to a conversation already on screen: reload it in place so the old transcript stays visible
    // (no skeleton) until the new one replaces it.
    const shown = this.chats[id];
    if (shown?.ready) {
      await shown.load();
      if (this.chats[id] !== shown) return;
      if (shown.notFound && !this.conversation) {
        // Not on this server, which may be the wrong address: what was not sent stays until the right one is set.
        if (!shown.hasLocalInput) {
          shown.dispose();
          const { [id]: _gone, ...rest } = this.chats;
          this.chats = rest;
        }
        if (this.activeId === id) this.newChat();
      }
      return;
    }
    shown?.dispose();
    const chat = this.chatState(id, api);
    this.chats = { ...this.chats, [id]: chat };
    await chat.load(created ? { firstPrompt: true, bootstrap: shown ? undefined : bootstrap } : { readingDepth: messageScroll.get(id)?.depth });
    if (this.chats[id] !== chat) return;
    if (chat.notFound && !this.conversation) {
      chat.dispose();
      const { [id]: _gone, ...rest } = this.chats;
      this.chats = rest;
      if (this.activeId === id) this.newChat();
    }
  }

  /**
   * Keep exactly the visible sessions' transcripts loaded (called whenever what is on screen changes).
   * Read state is independent of transcript lifetime: this also runs on a hidden window.
   */
  syncChats(ids: string[]) {
    const keep = new Set(ids);
    if (this.hoverChat && (keep.has(this.hoverChat.id) || this.chats[this.hoverChat.id] !== this.hoverChat)) this.hoverChat = undefined;
    // Recently seen transcripts stay in memory (events keep applying to them), so switching back is instant.
    const now = Date.now();
    for (const id of ids) this.chatUsed.set(id, now);
    const spare = Object.keys(this.chats)
      .filter((id) => !keep.has(id))
      .sort((a, b) => (this.chatUsed.get(b) ?? 0) - (this.chatUsed.get(a) ?? 0))
      .slice(0, KEEP_CHATS);
    const kept = new Set([...keep, ...spare]);
    for (const id of this.chatUsed.keys()) if (!kept.has(id)) this.chatUsed.delete(id);
    const stale = Object.keys(this.chats).filter((id) => !kept.has(id) && !this.chats[id]?.hasLocalInput && !this.isSending(id));
    // A cached transcript coming back on screen shows at once; while the event stream stayed online it only needs a
    // lightweight catchUp() (status/context/usage) instead of reloading up to 5000 messages on every tab switch.
    for (const id of ids) {
      // One read moments ago (a prefetch on hover) is current: events have kept it so since.
      const chat = this.chats[id];
      if (chat && !this.lastVisible.has(id) && this.recoverVisible(id)) continue;
      if (chat?.ready && !this.lastVisible.has(id) && !chat.fresh) {
        if (this.link?.online) void chat.catchUp();
        else void chat.load();
      }
    }
    this.lastVisible = keep;
    if (stale.length) {
      const next = { ...this.chats };
      for (const id of stale) {
        if (this.hoverChat === next[id]) this.hoverChat = undefined;
        next[id]?.dispose();
        delete next[id];
      }
      this.chats = next;
    }
    // A reconnect can reload every pane while the app is asleep. Loading is not a read.
    for (const id of ids) if (!this.chats[id]) void this.ensureChat(id);
  }

  /**
   * The user is looking at the window and touched it (came back to it, or clicked anywhere): what finished on the
   * focused session counts as read. Finishing while the window was hidden leaves the mark until now.
   * Other panes of the group are read by focusing them.
   */
  markSeen() {
    if (!notifications.looking) return;
    const id = this.readableId;
    if (!id) return;
    const notice = this.feedback.notices.some(n => n.sid === id && (!n.server || n.server === this.serverId));
    if (!this.unread[id] && !this.failed[id] && !notice) return;
    delete this.unread[id];
    delete this.failed[id];
    this.feedback.dismissSessionNotices(id, this.serverId ?? undefined);
    notifications.read(id);
  }

  /* ---------- commands ---------- */

  /** Put `text` into the composer of `paneId` at the caret (the composer consumes it once). */
  insertIntoComposer(paneId: string, text: string) {
    this.insertText = { paneId, text };
  }

  /** `sid`: the session the message is about, so it appears inside that session's pane (see SessionToasts). */
  toast(text: string, tone: Toast["tone"] = "info", sid?: string | null, action?: Toast["action"], icon?: Toast["icon"]) {
    this.feedback.toast(text, tone, sid, action, icon);
  }

  /** What the new-chat screen is set to: its folder, model and options. */
  newChatInput(): CreateSessionInput {
    const d = this.draft;
    return {
      cwd: this.workdir === "." ? undefined : this.workdir,
      provider: d.provider,
      model: d.model,
      thinkingLevel: normalizeThinking(d.thinkingLevel),
      serviceTier: d.serviceTier,
      ...(d.accountPinned ? { accountPinned: true } : {}),
    };
  }

  /** Report that no usable model is configured and offer a direct jump to model connections. */
  private toastNoModel() {
    this.toast(
      t("사용할 수 있는 모델이 없습니다. 모델 선택창에서 연결을 추가하세요."),
      "error",
      undefined,
      { label: t("연결 추가"), run: () => this.openSettings("api") },
    );
  }

  private fail(e: unknown, prefix?: string, sid?: string | null) {
    const reason = errorText(e);
    this.toast(prefix ? `${prefix}: ${reason}` : reason, "error", sid);
  }

  /** Toasts shown as a global strip: not about a session, or about one that is not on screen right now. */
  get globalToasts(): Toast[] {
    return this.feedback.global(this.shownIds);
  }
  /** Toasts shown inside the pane of session `id`. */
  toastsOf(id: string | null): Toast[] {
    return this.feedback.of(id, this.shownIds);
  }

  private canSendMarkedMedia(files: readonly UploadFile[], to: string | null): boolean {
    if (!files.some((file) => file.media) || supportsMarkedMedia(files, this.effectiveModelOf(to))) return true;
    this.toast(t("미디어 전달 조건이 바뀌었습니다. 첨부 표시를 확인하고 다시 보내세요."), "info", to);
    return false;
  }

  private canSendFromWindow(to: string | null): boolean {
    if (!to && this.restoringPane) return false;
    if (!this.conversation) return true;
    const chat = this.chatOf(to);
    if (this.serverId !== this.conversation.server || to !== this.conversation.session || !this.session(to) || !chat?.ready || chat.loadError) return false;
    if (chat.compacting) {
      this.toast(t("압축이 끝난 뒤 다시 보내세요"), "info", to);
      return false;
    }
    return true;
  }

  private runChanged(id: string): false {
    this.toast(t("진행 중인 작업이 바뀌어 보내지 않았습니다. 내용을 확인하고 다시 보내세요."), "error", id);
    return false;
  }

  /** `to`: the session to send to (a pane's own); omitted = the focused one. null starts a new chat. */
  async send(
    text: string,
    images: ImageBlock[] = [],
    to: string | null = this.activeId,
    files: UploadFile[] = [],
    clientRequestId?: string,
    reply?: { text: string; who?: string } | null,
    replyBody?: string,
    onRecalled?: () => void,
    verbatim = false,
    onCreated?: (session: string) => void,
    interactive = false,
  ): Promise<boolean> {
    const link = this.link;
    const api = link?.api;
    if (!api || !link || !this.canSendFromWindow(to)) return false;
    if (needsCliChatUpdate(this.session(to))) return void this.toast(t("이 CLI 대화를 채팅으로 열려면 연결된 서버를 업데이트하세요."), "info", to), false;
    clientRequestId ??= uid();
    if (this.folderLaunch && this.folderLaunch.launch === this.chatLaunch && this.folderLaunch.source === to)
      return void this.toast(t("입력 처리 중입니다. 잠시 후 다시 시도하세요."), "info", to), false;
    if (this.isSending(to)) return void this.toast(t("이전 메시지를 보내는 중입니다. 잠시 후 다시 시도하세요"), "error", to), false;
    text = promptInputText(text, verbatim);
    if (!text && !images.length && !files.length) return false;
    if (!this.canSendMarkedMedia(files, to)) return false;
    if (!text) text = files.length && !images.length ? t("(첨부한 파일을 봐 주세요)") : t("(첨부한 이미지를 봐 주세요)");
    const hasAttachments = images.length > 0 || files.length > 0;
    const estimatedTotal =
      images.reduce((n, img) => n + img.data.length, 0) +
      files.reduce((n, f) => n + f.data.length, 0);
    const tx = this.beginSend(link.id, to, hasAttachments, estimatedTotal);
    const sourceId = to;
    const pending = this.nextConnection(to);
    const expectedRunId = !pending && to ? this.chatOf(to)?.runId : undefined;
    let destination: string | undefined;
    let seeded = false;
    try {
      // Existing sessions may flush held input after a successful status read without making a model choice.
      // A new session or handoff must also wait for the first catalog, even with a saved model in the draft.
      if (link.catalogStale || ((!to || pending || !link.online) && link.catalogReady === false)) {
        const focus = this.activeId, cwd = this.workdir;
        const verified = await tx.verify(link);
        if (tx.abort.signal.aborted || this.link !== link || (!to && (focus !== this.activeId || cwd !== this.workdir))) return false;
        if (!verified) {
          this.toast(t("목록을 불러오지 못했습니다"), "error", to);
          return false;
        }
        if (pending?.requestId !== this.nextConnection(sourceId)?.requestId || !this.canSendMarkedMedia(files, to)) return false;
        if (!to) this.ensureDraftModel();
      }
      if (sourceId && pending) {
        const { session, kind } = pending.destination
          ? { session: await api.getSession(pending.destination), kind: "handedOff" }
          : await handoffOrSwitch(api, sourceId, { ...pending.choice, requestId: pending.requestId, snapshot: true });
        if (tx.abort.signal.aborted || this.link !== link || this.nextConnection(sourceId)?.requestId !== pending.requestId) return false;
        if (session.closed || !sameChoice(session, pending.choice)) throw new Error(t("변경하지 못했습니다"));
        const i = this.sessions.findIndex(s => s.id === session.id);
        if (i >= 0) this.sessions[i] = session; else this.sessions.unshift(session);
        to = session.id;
        if (kind === "handedOff") {
          destination = to;
          // Keep a failed upload retry on its original destination, even across reloads.
          this.nextConnections = updateChoice(this.nextConnections, this.sendKey(link.id, sourceId), { ...pending, destination: to }, pending.requestId);
          if (this.nextConnection(sourceId)?.requestId !== pending.requestId) return false;
          const cached = this.chatOf(to);
          await this.ensureChat(to, !!cached && !cached.ready);
          if (tx.abort.signal.aborted || this.link !== link) return false;
          // The storage event can arrive after the snapshot; check the latest cross-window choice as well.
          this.nextConnections = readChoices(this.nextConnections);
          if (this.nextConnection(sourceId)?.requestId !== pending.requestId) return false;
          if (!this.session(to) || !this.chatOf(to)?.ready) throw new Error(this.chatOf(to)?.loadError || t("불러오지 못했습니다"));
        }
      }
      if (!to) {
        const focus = this.activeId, cwd = this.workdir;
        const stillHere = () => this.activeId === focus && this.workdir === cwd;
        const d = this.draft;
        if (!d.model) {
          this.toastNoModel();
          return false;
        }
        this.preparingChat = undefined;
        const { session: s, initial, finish } = await this.createChat(link, this.newChatInput(), false);
        const bootstrap = finish?.(s.id) ? initial : undefined;
        if (tx.abort.signal.aborted) return false;
        // Switched servers while createSession was slow: do not attach the old server's session to the new server.
        if (this.api !== api || this.link !== link) return false;
        this.saveLaunchPrefs(link.id, { ...this.launchPrefsOf(link.id), recent: launchConnection(s) });
        if (!this.sessions.some((x) => x.id === s.id)) this.sessions.unshift(s);
        if (!stillHere() || !this.canSendMarkedMedia(files, s.id)) return false;
        if (needsCliChatUpdate(s)) { await this.openSession(s.id); return false; }
        // Load off-screen, but route live bootstrap events to this transcript during the snapshot.
        // Installing it in the public cache now would allow another send into a half-loaded chat.
        const fresh = this.chatState(s.id, api);
        this.draftLoads.set(link, fresh);
        try {
          await fresh.load({ firstPrompt: true, bootstrap });
          if (this.draftLoads.get(link) !== fresh || tx.abort.signal.aborted || this.link !== link || !this.session(s.id) || !stillHere() || this.chats[s.id] || this.isSending(s.id)) return false;
          if (!fresh.ready) throw new Error(fresh.loadError || t("불러오지 못했습니다"));
          this.chats = { ...this.chats, [s.id]: fresh };
          this.syncChatStatus(fresh, "load");
        } finally {
          if (this.draftLoads.get(link) === fresh) this.draftLoads.delete(link);
          if (this.chats[s.id] !== fresh) fresh.dispose();
        }
        if (!fresh.running && !fresh.compacting) {
          fresh.addOptimisticUser(text, images, files.map((f) => ({ path: "", name: f.name, size: f.size, mimeType: f.mimeType })), clientRequestId);
          seeded = true;
        }
        to = s.id;
        tx.migrate(to);
        onCreated?.(to);
        await this.openSession(to, false, true, { created: true });
        if (tx.abort.signal.aborted || this.link !== link || this.chats[to] !== fresh) return false;
      }
      const chat = this.chatOf(to);
      if (!chat || !this.canSendMarkedMedia(files, to)) return false;
      if (expectedRunId && chat.running && chat.runId !== expectedRunId) return this.runChanged(chat.id);
      if (expectedRunId && (chat.stopped || chat.stopping)) {
        this.toast(t("작업이 중지되어 보내지 않았습니다"), "error", chat.id);
        return false;
      }
      // A short-lived window cannot acknowledge a send by putting it in a memory-only queue.
      if (pending && !this.canSendFromWindow(sourceId)) return false;
      if (this.conversation && chat.compacting) {
        this.toast(t("압축이 끝난 뒤 다시 보내세요"), "info", sourceId);
        return false;
      }
      chat.clearSuggestions();

      // During a compaction the model context is being rewritten: wait in the queue and go out right after it.
      if (chat.compacting && !chat.running) {
        chat.held.push({ interactive, clientRequestId, text, images, files, at: Date.now(), ...(reply ? { reply, replyBody } : {}) });
        chat.requestBottom();
        return true;
      }

      const mode: SendMode = chat.running ? "follow_up" : "prompt";
      const ownPrompt: Outgoing = { text, images, files, clientRequestId, at: Date.now(), pending: true, ...(reply ? { reply, replyBody } : {}) };
      if (mode === "prompt") {
        if (!seeded) chat.addOptimisticUser(text, images, files.map((f) => ({ path: "", name: f.name, size: f.size, mimeType: f.mimeType })), clientRequestId);
        chat.activePrompt = ownPrompt;
      } else {
        ownPrompt.mode = mode;
        chat.mine.push(ownPrompt);
      }
      chat.requestBottom();
      try {
        await api.send(chat.id, text, mode, images.length ? images : undefined, files.length ? files : undefined, {
          ...(clientRequestId ? { clientRequestId } : {}), ...(interactive ? { interactive } : {}),
          ...(mode === "follow_up" && chat.runId ? { expectedRunId: chat.runId } : {}),
          signal: tx.abort.signal,
          ...(hasAttachments ? { onProgress: tx.onProgress } : {}),
        });
        ownPrompt.pending = false;
        // The composer still holds a prompt recalled before the ACK. Drop its retry key on re-send.
        if (ownPrompt.returned) {
          onRecalled?.();
          this.toast(t("중지해서 보내지 않은 메시지를 입력창에 돌려놓았습니다"), "info", chat.id);
          return false;
        }
      } catch (e) {
        ownPrompt.pending = false;
        if (mode === "prompt") {
          if (chat.activePrompt === ownPrompt) chat.activePrompt = null;
          chat.dropOptimisticUser(clientRequestId);
        } else {
          const i = chat.mine.indexOf(ownPrompt);
          if (i >= 0) chat.mine.splice(i, 1);
        }
        throw e;
      }
      if (sourceId && pending) {
        this.forgetNext(this.sendKey(link.id, sourceId), pending.requestId);
        if (destination && this.link === link && this.focusedSessionId === sourceId) {
          // POST succeeded. Navigation failure must never turn the accepted prompt into a resend.
          if (this.conversation) {
            this.continuedIn = destination;
            void this.showInMain(link.id, destination);
          } else await this.openSession(destination);
        }
      }
      return true;
    } catch (e) {
      if (tx.abort.signal.aborted && (e as Error)?.name === "AbortError") return false;
      if (to && e instanceof ApiError && e.data?.reason === "run_changed") return this.runChanged(to);
      this.probeIfNetwork(link, e);
      this.fail(e, t("보내지 못했습니다"), sourceId ?? to);
      return false;
    } finally {
      if (destination && this.conversation && this.link === link && destination !== sourceId) {
        this.chats[destination]?.dispose();
        const { [destination]: _sent, ...rest } = this.chats;
        this.chats = rest;
      }
      tx.dispose();
    }
  }

  /**
   * Send what was held during a compaction: the first starts the run, the rest queue behind it. What could not go out
   * (a failed send, a stop meanwhile) goes back to the input instead of being lost.
   */
  private async flushHeld(chat: ChatState): Promise<void> {
    if (chat.compacting || !chat.held.length || this.chatOf(chat.id) !== chat) return;
    const list = chat.held.splice(0);
    const api = this.api;
    for (const [i, h] of list.entries()) {
      // Never forward a parked batch through a different server, even if it has the same session id (or through a new
      // connection to the open one: its address may be another server now).
      if (this.chatOf(chat.id) !== chat || this.api !== api) return void chat.restored.push(...list.slice(i));
      const ok = i === 0
        ? await this.send(h.text, h.images, chat.id, h.files, h.clientRequestId, h.reply, h.replyBody, undefined, false, undefined, h.interactive)
        : await this.queue(h.text, h.images, chat.id, h.files, h.clientRequestId, h.reply, h.replyBody, undefined, false, h.interactive);
      if (!ok) return void chat.restored.push(...list.slice(i));
    }
  }

  /**
   * Send while a run is active. `steer` is delivered after the current tool calls finish and before the next
   * model call; `follow_up` waits until the whole run is done. If the run ended a moment ago the server answers
   * 409, in which case the text simply starts a new run.
   */
  private async during(
    mode: "steer" | "follow_up",
    text: string,
    images: ImageBlock[],
    failMsg: string,
    to: string | null,
    files: UploadFile[] = [],
    clientRequestId?: string,
    reply?: { text: string; who?: string } | null,
    replyBody?: string,
    onRecalled?: () => void,
    verbatim = false,
    interactive = false,
  ): Promise<boolean> {
    if (!this.canSendFromWindow(to)) return false;
    if (this.nextConnection(to)) return this.send(text, images, to, files, clientRequestId, reply, replyBody, onRecalled, verbatim, undefined, interactive);
    const chat = this.chatOf(to);
    const link = this.link;
    const api = link?.api;
    text = promptInputText(text, verbatim);
    if (!api || !link || !chat || (!text && !images.length && !files.length)) return false;
    if (this.isSending(to)) return void this.toast(t("이전 메시지를 보내는 중입니다. 잠시 후 다시 시도하세요"), "error", to), false;
    if (!text) text = files.length && !images.length ? t("(첨부한 파일을 봐 주세요)") : t("(첨부한 이미지를 봐 주세요)");
    const hasAttachments = images.length > 0 || files.length > 0;
    const estimatedTotal =
      images.reduce((n, img) => n + img.data.length, 0) +
      files.reduce((n, f) => n + f.data.length, 0);
    const tx = this.beginSend(link.id, chat.id, hasAttachments, estimatedTotal);
    // Never put unverified input in `mine`: only a message actually submitted can be returned by a stop.
    clientRequestId ??= uid();
    const own: Outgoing = { text, images, files, mode, clientRequestId, at: Date.now(), pending: true, ...(reply ? { reply, replyBody } : {}) };
    const expectedRunId = chat.runId;
    const replaced = () => !!expectedRunId && chat.running && chat.runId !== expectedRunId;
    const notSent = () => (this.toast(t("작업이 중지되어 보내지 않았습니다"), "error", chat.id), false);
    try {
      if (link.catalogStale) {
        const run = chat.runRevision;
        const verified = await tx.verify(link);
        if (tx.abort.signal.aborted || this.link !== link || this.chatOf(to) !== chat || this.nextConnection(to)) return false;
        if (replaced()) return this.runChanged(chat.id);
        // A normal finish still takes the existing 409 → prompt path. Never join a replacement run.
        if (chat.stopping || chat.stopped || (chat.runRevision !== run && (chat.running || chat.runRevision !== run + 1))) return notSent();
        if (!this.canSendFromWindow(to)) return false;
        if (!verified) {
          this.toast(t("목록을 불러오지 못했습니다"), "error", to);
          return false;
        }
      }
      if (!this.canSendMarkedMedia(files, to)) return false;
      chat.requestBottom();
      chat.mine.push(own);
      await api.send(chat.id, text, mode, images.length ? images : undefined, files.length ? files : undefined, {
        ...(clientRequestId ? { clientRequestId } : {}), ...(interactive ? { interactive } : {}),
        ...(expectedRunId ? { expectedRunId } : {}),
        signal: tx.abort.signal,
        ...(hasAttachments ? { onProgress: tx.onProgress } : {}),
      });
      own.pending = false;
      // Accepted, then dropped by a stop before this answer came back: the caller still holds it, so it stays there
      // and drops its idempotency retryKey so re-sending mints a fresh clientRequestId.
      if (own.returned) {
        onRecalled?.();
        return notSent();
      }
      return true;
    } catch (e) {
      own.pending = false;
      const i = chat.mine.indexOf(own);
      if (i >= 0) chat.mine.splice(i, 1);
      if (tx.abort.signal.aborted && (e as Error)?.name === "AbortError") return false;
      // The run was stopped: it takes nothing more, and starting a new run with this text is not what was asked.
      // The caller keeps the text (this returns false), to send again on purpose.
      if (e instanceof ApiError && e.data?.reason === "session_budget") return void this.toast(errorText(e), "error", chat.id), false;
      if (e instanceof ApiError && e.status === 409 && (e.data?.reason === "run_changed" || replaced())) return this.runChanged(chat.id);
      if (e instanceof ApiError && e.status === 409 && (e.data?.reason === "stopped" || chat.stopped)) return notSent();
      if (e instanceof ApiError && e.status === 409) {
        // The run ended a moment ago: start a new one. Release our sending slot first so `send` can take it.
        tx.dispose();
        for (let i = 0; i < 40 && this.isSending(to); i++) await new Promise((r) => setTimeout(r, 50));
        if (this.link !== link || this.chatOf(to) !== chat) return false;
        if (replaced()) return this.runChanged(chat.id);
        return this.send(text, images, to, files, clientRequestId, reply, replyBody, onRecalled, verbatim, undefined, interactive);
      }
      this.probeIfNetwork(link, e);
      this.fail(e, failMsg, chat.id);
      return false;
    } finally {
      tx.dispose();
    }
  }

  steer = (text: string, images: ImageBlock[] = [], to = this.activeId, files: UploadFile[] = [], clientRequestId?: string, reply?: { text: string; who?: string } | null, replyBody?: string, onRecalled?: () => void, verbatim = false, interactive = false) =>
    this.during("steer", text, images, t("끼워 넣지 못했습니다"), to, files, clientRequestId, reply, replyBody, onRecalled, verbatim, interactive);
  queue = (text: string, images: ImageBlock[] = [], to = this.activeId, files: UploadFile[] = [], clientRequestId?: string, reply?: { text: string; who?: string } | null, replyBody?: string, onRecalled?: () => void, verbatim = false, interactive = false) =>
    this.during("follow_up", text, images, t("대기열에 추가하지 못했습니다"), to, files, clientRequestId, reply, replyBody, onRecalled, verbatim, interactive);

  /** Open a file preview (null = closed) */
  filePreview = $state<{ sessionId: string; file: FileRef; draft?: UploadFile } | null>(null);
  openDraftFile(draft: UploadFile) {
    const { name, mimeType, size } = draft;
    this.filePreview = { sessionId: "", file: { path: "", name, mimeType, size }, draft };
  }
  openFile(sessionId: string, file: FileRef) {
    this.filePreview = { sessionId, file };
  }

  /** Bumped when the server (re)loads its extensions, so lists that come from them are read again. */
  serverExtensionsTick = $state(0);
  /** Commands and tools that extensions inside the server provide; refreshed when the server (re)loads them. */
  serverCommands = $state<{ name: string; description?: string; args?: string; extension: string }[]>([]);
  async refreshServerExtensions(serverId?: string, opts?: { skipTools?: boolean }) {
    // Another server's lists are read by whoever shows them; commands and tools belong to the open one.
    if (serverId && serverId !== this.serverId) { this.serverExtensionsTick++; return true; }
    const api = this.api;
    if (!api) return false;
    try {
      const [list, tools] = await Promise.all([api.serverExtensions(), opts?.skipTools ? Promise.resolve(null) : api.tools()]);
      if (api !== this.api || !Array.isArray(list?.commands) || (!opts?.skipTools && !Array.isArray(tools?.tools))) return false;
      this.serverCommands = list.commands;
      if (tools && this.link) this.link.tools = tools.tools;
      this.serverExtensionsTick++;
      return true;
    } catch { return false; }
  }

  /** Questions and settings approvals asked by extensions (`sdk.dialog`, configuration changes), one at a time. */
  readonly extensionRequests = new ExtensionRequests();

  /** Queue manager dialog: the session whose queued messages are listed. null = closed. */
  queueDialog = $state<string | null>(null);
  /** The message the queue dialog opens on (its detail view) instead of the list; the dialog takes it once and clears it. */
  queueItem = $state<QueuedItem | null>(null);
  openQueue(id: string | null = this.activeId, item: QueuedItem | null = null) {
    if (!id || !this.chatOf(id)?.waiting.length) return void this.toast(t("취소할 대기열이 없습니다"), "error", id);
    this.queueItem = item;
    this.queueDialog = id;
  }

  /** Remove one not-yet-delivered steer/queue message. The chat list updates from the `message_dequeued` event. */
  async cancelQueued(item: QueuedItem, id: string | null = this.queueDialog): Promise<boolean> {
    const chat = this.chatOf(id);
    if (!this.api || !chat) return false;
    const h = item.mode === "follow_up" && !item.deferred ? chat.held.findIndex(x => x.clientRequestId === item.clientRequestId && x.text === item.text) : -1;
    if (h >= 0) {
      const [held] = chat.held.splice(h, 1);
      chat.restored.push({ ...held!, byHand: true });
      return true;
    }
    // Taken now: the `message_dequeued` event may drop it from `mine` before the answer comes back.
    const own = chat.queuedDraft(item);
    if (own?.pending) return false;
    try {
      const r = await this.api.cancelQueued(chat.id, item.mode, item.text, item.deferred ? true : undefined, item.clientRequestId);
      if (!r.cancelled) {
        // Already delivered (or gone): drop the stale row so the list matches the server.
        const i = chat.queued.findIndex((x) => x.clientRequestId === item.clientRequestId && x.mode === item.mode && x.text === item.text && !!x.deferred === !!item.deferred);
        if (i >= 0) chat.queued.splice(i, 1);
        this.toast(t("이미 전달되어 취소할 수 없습니다"), "error", chat.id);
        return false;
      }
      if (own) {
        // Cancelled in time, and sent from here: back to the input with its pictures and files, to edit or re-send.
        chat.restored.push({ ...own, byHand: true });
      } else {
        // A peer's message has no local attachments. Return it only to the original composer, even after a switch.
        chat.restored.push({ text: queuedShown(item.text), images: [], files: [], byHand: true });
      }
      return true;
    } catch (e) {
      if ((e as { code?: string })?.code === "not_found") {
        // Session or route is gone on the server: the row can never be cancelled, so drop it.
        const i = chat.queued.findIndex((x) => x.clientRequestId === item.clientRequestId && x.mode === item.mode && x.text === item.text && !!x.deferred === !!item.deferred);
        if (i >= 0) chat.queued.splice(i, 1);
      }
      this.fail(e, t("대기열에서 빼지 못했습니다"), chat.id);
      return false;
    }
  }

  async abort(id: string | null = this.activeId) {
    const link = this.link;
    if (!link || !id) return;
    // Cancel only local verification, not a POST that might already have been accepted.
    this.sendingOf(id)?.cancelCatalogWait?.();
    // Messages held back for a compaction being stopped would otherwise go out the moment it ends.
    const chat = this.chatOf(id);
    if (chat) {
      chat.restoreHeld();
      chat.abortRequested = true;
      chat.stopping = chat.running;
    }
    try {
      return (await link.api.abort(id)).aborted;
    } catch (e) {
      if (chat) chat.stopping = false;
      this.probeIfNetwork(link, e);
      this.fail(e, undefined, this.serverId === link.id ? id : null);
    }
  }

  async compact(customInstructions?: string, id = this.activeId): Promise<boolean> {
    const chat = this.chatOf(id);
    const api = this.api;
    if (!chat || !api || this.net !== "online") {
      this.toast(t("서버에 연결하고 압축할 대화를 여세요"), "error", id);
      return false;
    }
    if (isAcpChat(this.session(id))) {
      if (!chat.acp?.commands.some(c => c.name === "compact") || this.isSending(id) || this.nextConnection(id)) {
        this.toast(t("진행 중인 작업이 끝난 뒤 압축하세요"), "error", id);
        return false;
      }
      const instructions = customInstructions?.trim();
      try {
        await api.queueCommand(chat.id, instructions ? `/compact ${instructions}` : "/compact", instructions, chat.runId, chat.running ? "follow_up" : "prompt");
        return true;
      } catch (e) {
        this.fail(e, undefined, id);
        return false;
      }
    }
    if (chat.compaction?.supported === false) {
      this.toast(t("이 서버 버전은 컨텍스트 압축을 지원하지 않습니다. 서버를 업데이트하세요"), "error", id, {
        label: t("서버 업데이트"),
        run: () => this.openSettings("info"),
      });
      return false;
    }
    // While it works, /compact waits in the queue like a follow-up: the server runs it when the run ends.
    if (chat.ready && !chat.loadError && chat.running && !chat.compacting) {
      const label = customInstructions?.trim() ? `/compact ${customInstructions.trim()}` : "/compact";
      try {
        await api.queueCommand(chat.id, label, customInstructions, chat.runId);
        return true;
      } catch (e) {
        if (e instanceof ApiError && e.data?.reason === "run_changed") return this.runChanged(chat.id);
        // The run ended a moment ago: nothing to wait for, compact right away.
        if (!(e instanceof ApiError && e.status === 409)) {
          this.fail(e, t("대기열에 추가하지 못했습니다"), chat.id);
          return false;
        }
      }
    }
    if (!chat.ready || chat.loadError || this.isSending(id) || chat.running || chat.compacting) {
      this.toast(t("진행 중인 작업이 끝난 뒤 압축하세요"), "error", id);
      return false;
    }
    try {
      // The progress and the result are shown inside that session's transcript (see ChatState.compact), not as a toast.
      await chat.compact(customInstructions);
      return true;
    } catch {
      return false;
    } finally {
      void this.flushHeld(chat);
    }
  }

  async retry(id = this.activeId) {
    const link = this.link;
    const chat = this.chatOf(id);
    if (!link || !chat || chat.compacting || chat.running || chat.retrying || this.isSending(chat.id)) return;
    const tx = this.beginSend(link.id, chat.id, false, 0);
    try {
      await link.api.retry(chat.id);
    } catch (e) {
      this.probeIfNetwork(link, e);
      this.fail(e, t("다시 시도하지 못했습니다"), this.serverId === link.id ? chat.id : null);
    } finally {
      tx.dispose();
    }
  }

  /**
   * Go on with an answer the output limit cut off. The model's context already holds the cut text (it stays in the
   * transcript), so a short prompt is enough: it picks up where the text stopped instead of starting over.
   */
  continueCut(id = this.activeId, reasoningOnly = false): Promise<boolean> {
    if (reasoningOnly) return this.send(t("앞선 요청에 대해 추론을 짧게 하고 답변부터 작성해 주세요."), [], id);
    return this.send(t("이어서 작성해 주세요. 앞부분은 다시 쓰지 말고 끊긴 곳부터 바로 시작해 주세요."), [], id);
  }

  async answerQuestion(toolCallId: string, answer: string | null | (string | null)[], id = this.activeId, requestedAt?: number) {
    const link = this.link;
    const chat = this.chatOf(id);
    if (!link || !chat) return false;
    try {
      await link.api.answer(chat.id, toolCallId, answer, requestedAt);
      return true;
    } catch (e) {
      this.probeIfNetwork(link, e);
      this.fail(e, t("답변을 보내지 못했습니다"), this.serverId === link.id ? chat.id : null);
      void chat.load();
      return false;
    }
  }

  /**
   * Move a conversation to another folder (`dir`; its own folder brings it home): its agent
   * works there from its next message, without changing its sidebar home.
   */
  async moveWorkdir(id: string, dir: string, serverId?: string | null): Promise<boolean> {
    const link = this.linkOf(serverId);
    const s = link?.sessionById.get(id);
    if (!link || !s) return false;
    const sid = link.id;
    const api = link.api;
    const from = workDir(s);
    if (dir === from) return true;
    try {
      const updated = await api.patchSession(id, { workDir: dir === s.cwd ? null : dir });
      if (this.links[sid] !== link) return false;
      const i = link.data.sessions.findIndex((x) => x.id === id);
      if (i >= 0) link.data.sessions[i] = updated;
      return true;
    } catch (e) {
      this.probeIfNetwork(link, e);
      this.fail(e, t("작업 폴더를 옮기지 못했습니다"), this.serverId === sid ? id : null);
      return false;
    }
  }

  async adoptWorkdir(serverId: string, id: string, cwd: string, activeDir: string | null, destination?: string): Promise<void> {
    const link = this.links[serverId];
    if (!link) return;
    try {
      const updated = await link.api.adoptWorkdir(id, { cwd, activeDir, destination });
      if (this.links[serverId] !== link) return;
      const i = link.data.sessions.findIndex((x) => x.id === id);
      if (i < 0) return;
      const current = link.data.sessions[i]!;
      if (current.cwd === cwd && (current.activeDir ?? null) === activeDir) {
        link.data.sessions[i] = updated;
        void link.refreshWorkspace();
      }
      this.revealMovedRow(serverId, id);
    } catch (e) {
      this.probeIfNetwork(link, e);
      this.fail(e, t("대화 홈을 변경하지 못했습니다"), this.serverId === serverId ? id : null);
    }
  }

  /** Whether conversation `id` is listed under another one now. */
  isNested(id: string | null, serverId?: string | null): boolean {
    const at = tabOf(this.dirsByServer[serverId ?? this.serverId ?? ""] ?? [], id);
    return at?.tab.kind === "session" && !!at.tab.under;
  }

  /** One-shot scroll request; moving an inactive row must not change the active chat. */
  movedRow = $state<{ server: string; id: string } | null>(null);

  private revealMovedRow(server: string, id: string): void {
    const folds = rowFolds(server, this.blocksByServer[server] ?? [], this.dirsByServer[server] ?? [], id);
    if (folds) {
      this.sidebar.expandAll(folds);
      this.movedRow = { server, id };
    }
  }

  /** List a conversation under another one (`host`), or in its own folder (null). */
  async setListedUnder(id: string, host: string | null, undo = true, serverId?: string | null): Promise<void> {
    const link = this.linkOf(serverId);
    const s = link?.sessionById.get(id);
    if (!link || !s) return;
    const from = s.listedUnder ?? null;
    try {
      const updated = await link.api.patchSession(id, { listedUnder: host });
      if (this.links[link.id] !== link) return;
      const i = link.data.sessions.findIndex((x) => x.id === id);
      if (i < 0) return;
      link.data.sessions[i] = updated;
      this.revealMovedRow(link.id, id);
      const title = sessionTitle(s.title);
      if (undo) this.toast(host ? t("‘{title}’ 대화를 하위에 묶었습니다", { title }) : t("‘{title}’ 대화를 작업 폴더로 옮겼습니다", { title }), "ok", null,
        { label: t("되돌리기"), run: () => void this.setListedUnder(id, from, false, link.id) });
    } catch (e) {
      this.probeIfNetwork(link, e);
      this.fail(e, t("대화 위치를 바꾸지 못했습니다"), this.serverId === link.id ? id : null);
    }
  }

  /** Servers confirmed not to support `Session.scheduled` (older servers that omit the field or refuse it with 400). */
  private scheduledUnsupported = $state<Record<string, boolean>>({});

  /** Whether server `serverId` supports dedicated scheduled sessions (optimistic until proven unsupported). */
  scheduledSupported(serverId: string | null | undefined): boolean {
    if (!serverId || !this.schedules.supported(serverId) || this.scheduledUnsupported[serverId]) return false;
    const sessions = this.links[serverId]?.data.sessions;
    if (sessions && sessions.length > 0 && sessions.every((s) => typeof s.scheduled !== "boolean")) return false;
    return true;
  }

  /** Record that a server does not support `Session.scheduled` so UI entry points stay hidden for it. */
  markScheduledUnsupported(serverId: string) {
    this.scheduledUnsupported = { ...this.scheduledUnsupported, [serverId]: true };
  }

  /** List a chat just made for a scheduled task before the server's event does, and notice a server too old to mark it as one. */
  addScheduledChat(serverId: string, chat: Session) {
    if (typeof chat.scheduled !== "boolean") {
      this.markScheduledUnsupported(serverId);
      this.toast(t("서버를 업데이트하면 예약 전용 대화를 사용할 수 있습니다"), "info");
    }
    const data = this.links[serverId]?.data;
    if (data && !data.sessions.some((x) => x.id === chat.id)) data.sessions.unshift(chat);
  }

  /**
   * Move a conversation between its regular working-directory folder and the dedicated scheduled-sessions section.
   * Keeps the session active (closed=false) so scheduled tasks keep firing while staying out of workspace folders.
   */
  async setSessionScheduled(id: string, scheduled: boolean, undo = true, serverId?: string | null): Promise<boolean> {
    const link = this.linkOf(serverId);
    const s = link?.sessionById.get(id);
    if (!link || !s) return false;
    const sid = link.id;
    if (Boolean(s.scheduled) === scheduled) return true;
    if (scheduled && !canScheduleSession(s)) {
      this.toast(t("이 CLI 대화를 예약하려면 연결된 서버를 업데이트하세요."), "info", sid === this.serverId ? id : null);
      return false;
    }
    try {
      const updated = await link.api.patchSession(id, { scheduled });
      if (this.links[sid] !== link) return false;
      if (typeof updated.scheduled !== "boolean") {
        this.markScheduledUnsupported(sid);
        this.toast(t("서버를 업데이트하면 예약 전용 대화를 사용할 수 있습니다"), "info");
        return false;
      }
      const i = link.data.sessions.findIndex((x) => x.id === id);
      if (i >= 0) link.data.sessions[i] = updated;
      if (sid === this.serverId && id === this.activeId) this.tabProject = null;
      this.toast(
        scheduled
          ? t("‘{title}’ 대화를 예약 목록으로 옮겼습니다", { title: sessionTitle(s.title) })
          : t("‘{title}’ 대화를 작업 폴더로 옮겼습니다", { title: sessionTitle(s.title) }),
        "ok",
        null,
        undo ? { label: t("되돌리기"), run: () => void this.setSessionScheduled(id, !scheduled, false, sid) } : undefined,
      );
      return true;
    } catch (e) {
      if (e instanceof ApiError && e.status === 400) {
        this.markScheduledUnsupported(sid);
        this.toast(t("서버를 업데이트하면 예약 전용 대화를 사용할 수 있습니다"), "info");
        return false;
      }
      this.probeIfNetwork(link, e);
      this.fail(e, t("대화 위치를 바꾸지 못했습니다"), this.serverId === sid ? id : null);
      return false;
    }
  }

  async rename(id: string, title: string, serverId?: string | null) {
    title = title.trim();
    const link = this.linkOf(serverId);
    if (!link || !title) return;
    const sid = link.id;
    try {
      const s = await link.api.patchSession(id, { title });
      if (this.links[sid] !== link) return;
      const i = link.data.sessions.findIndex((x) => x.id === id);
      if (i >= 0) link.data.sessions[i] = s;
    } catch (e) {
      this.probeIfNetwork(link, e);
      this.fail(e, t("이름을 바꾸지 못했습니다"), this.serverId === sid ? id : null);
    }
  }

  async remove(id: string, serverId?: string | null): Promise<boolean> {
    if (this.conversation) return false;
    const link = this.linkOf(serverId);
    if (!link) return false;
    const sid = link.id;
    const hadShared = this.sidebar.hasSharedTab(sid, id);
    try {
      const next = this.serverId === sid ? this.neighbourOf(id) : undefined;
      await link.api.deleteSession(id);
      if (this.links[sid] !== link) return false;
      this.forgetInGroupsOn(link, id);
      link.data.sessions = link.data.sessions.filter((x) => x.id !== id);
      link.data.closedSessions = link.data.closedSessions.filter((x) => x.id !== id);
      delete link.data.running[id];
      delete link.data.compacting[id];
      delete link.data.awaiting[id];
      delete link.data.unread[id];
      delete link.data.failed[id];
      if (!this.cleanupDeletedSession(sid, id) && hadShared) this.onSidebarEdit(sid);
      if (this.graphPeek?.server === sid && this.graphPeek?.session === id) this.ui.closePeek();
      if (this.ui.chatPeek?.server === sid && this.ui.chatPeek?.session === id) this.ui.closeChatPeek();
      if (this.graphFrom?.server === sid && this.graphFrom?.session === id) this.graphFrom = next ? { server: sid, session: next } : null;
      if (this.serverId === sid && this.activeId === id) this.leave(next);
      void link.refreshWorkspace();
      return true;
    } catch (e) {
      this.probeIfNetwork(link, e);
      this.fail(e, t("삭제하지 못했습니다"), this.serverId === sid ? id : null);
      return false;
    }
  }

  /* ---------- groups ---------- */

  /** Serialize layout PATCHes per group and coalesce rapid edits so the server always ends on the latest layout. */
  private layoutSaveBusy = new Set<string>();
  private layoutSavePending = new Map<string, { layout: Layout; resolvers: ((ok: boolean) => void)[] }>();

  /** Show a new layout at once, then save it; rapid persists are serialized so the server keeps the latest layout. */
  async saveLayout(id: string, layout: Layout, persist = true, serverId?: string | null): Promise<boolean> {
    const link = this.linkOf(serverId);
    if (!link) return false;
    const sid = link.id;
    const i = link.data.groups.findIndex((g) => g.id === id);
    if (i < 0) return false;
    link.data.groups[i] = { ...link.data.groups[i]!, layout };
    if (!persist) return true;
    const key = `${sid}\u0000${id}`;
    if (this.layoutSaveBusy.has(key)) {
      return new Promise<boolean>((resolve) => {
        const queued = this.layoutSavePending.get(key);
        if (queued) {
          queued.layout = layout;
          queued.resolvers.push(resolve);
        } else {
          this.layoutSavePending.set(key, { layout, resolvers: [resolve] });
        }
      });
    }
    this.layoutSaveBusy.add(key);
    let current = layout;
    let ok = true;
    let batchResolvers: ((v: boolean) => void)[] = [];
    try {
      while (true) {
        try {
          const g = await link.api.patchGroup(id, { layout: current });
          ok = true;
          if (this.links[sid] === link && !this.layoutSavePending.has(key)) {
            const j = link.data.groups.findIndex((x) => x.id === id);
            if (j >= 0) link.data.groups[j] = g;
          }
        } catch (e) {
          ok = false;
          if (!this.layoutSavePending.has(key)) {
            this.probeIfNetwork(link, e);
            this.fail(e, t("그룹을 저장하지 못했습니다"));
            void this.refreshGroups(sid);
          }
        }
        for (const r of batchResolvers) r(ok);
        batchResolvers = [];
        const next = this.layoutSavePending.get(key);
        if (!next || this.links[sid] !== link) {
          this.layoutSavePending.delete(key);
          if (next) for (const r of next.resolvers) r(false);
          break;
        }
        this.layoutSavePending.delete(key);
        current = next.layout;
        batchResolvers = next.resolvers;
      }
      return ok;
    } finally {
      this.layoutSaveBusy.delete(key);
    }
  }

  /** Arrange a split group's panes into the chosen preset layout. */
  async arrangeGroup(id: string, presetId: LayoutPresetId, serverId?: string | null): Promise<LayoutPreset | null> {
    const link = this.linkOf(serverId);
    if (!link) return null;
    const g = link.data.groups.find((x) => x.id === id);
    if (!g) return null;
    const preset = findPreset(g.layout, presetId);
    if (!preset) {
      this.toast(t("적용할 레이아웃이 없습니다"), "error");
      return null;
    }
    if (link.id === this.serverId) {
      if (this.zoomId && layoutHas(g.layout, this.zoomId)) this.zoomId = null;
      if (this.isFull(g.id)) this.toggleFull(g.id);
    }
    const saved = await this.saveLayout(g.id, preset.layout, true, serverId);
    if (saved) this.toast(t("{name} 레이아웃을 적용했습니다", { name: preset.label }));
    return saved ? preset : null;
  }

  /** Servers whose groups on screen may hold a layout that was never saved: read again on the next reconnect. */
  private staleGroups = new Set<string>();

  async refreshGroups(serverId?: string | null): Promise<void> {
    const link = this.linkOf(serverId);
    if (!link) return;
    const sid = link.id;
    try {
      const groups = await link.api.groups();
      if (this.links[sid] === link) link.data.groups = groups;
      this.staleGroups.delete(sid);
    } catch {
      this.staleGroups.add(sid); // the next reconnect retries
    }
  }

  /**
   * Drop session `id` on a side of the pane showing `target`. If `target` is in a group the layout changes there;
   * otherwise the two sessions become a new group on the spot. A session is in one group only, so dropping moves it.
   */
  async dropSession(id: string, target: string, zone: Zone, focus = true): Promise<void> {
    const link = this.link;
    if (!link || id === target) return;
    if (this.session(id)?.scheduled || this.session(target)?.scheduled) return;
    const g = this.groupOf(target);
    if (g) {
      if (!this.guardGroupLimit(g, id)) return;
      const next = place(g.layout, id, target, zone);
      if (next) await this.saveLayout(g.id, next);
    } else {
      await this.createGroup(pair(target, id, zone));
    }
    void this.refreshGroups(link.id); // the session may have left another group, which can have dissolved
    if (focus && this.link === link) void this.openSession(id);
  }

  /**
   * Split pane `target` with a brand-new conversation (same folder and model settings) on `zone`'s side and return its
   * id, or null when it could not be made. `focus: false` leaves the focus where it is (for programmatic callers).
   */
  async splitPane(target: string, zone: Zone, focus = true): Promise<string | null> {
    const api = this.api, link = this.link;
    const from = this.session(target) ?? this.terminal(target);
    if (!api || !from) return null;
    if ("scheduled" in from && from.scheduled) {
      this.toast(t("예약 전용 대화는 분할 그룹으로 묶을 수 없습니다"), "info");
      return null;
    }
    const g = this.groupOf(target);
    if (!this.guardGroupLimit(g)) return null;
    const base = this.session(target);
    const d = this.draft;
    if (!base && !d.model) {
      this.toastNoModel();
      return null;
    }
    try {
      const made = await api.createSession({
        cwd: workDir(from),
        provider: base?.provider ?? d.provider,
        model: base?.model ?? d.model,
        thinkingLevel: base?.thinkingLevel ?? normalizeThinking(d.thinkingLevel),
        serviceTier: base ? base.serviceTier : d.serviceTier,
      });
      if (!this.addMade(link, made)) return null;
      await this.dropSession(made.id, target, zone, focus);
      return made.id;
    } catch (e) {
      this.fail(e, t("새 대화를 만들지 못했습니다"));
      return null;
    }
  }

  /**
   * Split the focused pane: a brand-new conversation appears on `zone`'s side of it and the two are grouped
   * (or the group grows). The newcomer starts in the focused session's working directory and, being a new
   * chat, with the same model settings; it takes focus.
   */
  async splitActive(zone: Zone): Promise<void> {
    const link = this.link;
    if (!link) return;
    const task = this.beginLaunch(link, `split:${this.activeId ?? ""}`, t("새 대화를 만드는 중…"));
    if (!task) return;
    try {
      await this.splitFocused(link, zone, task.current);
    } finally {
      task.finish();
    }
  }

  private async splitFocused(link: ServerLink, zone: Zone, current: () => boolean) {
    const api = link.api;
    const term = this.terminal(this.activeId);
    if (term) return this.splitWithNewChat(term.id, term.cwd, zone, current);
    let from = this.session(this.activeId);
    // A new chat has no session yet: make one from the draft (the pending model settings and working directory)
    // so there is something to split. Both halves then start empty and ready for input.
    if (!from) {
      const d = this.draft;
      if (!d.model) return void this.toastNoModel();
      try {
        from = await api.createSession({
          cwd: this.workdir === "." ? undefined : this.workdir,
          provider: d.provider,
          model: d.model,
          thinkingLevel: normalizeThinking(d.thinkingLevel),
          serviceTier: d.serviceTier,
        });
      } catch (e) {
        return this.fail(e, t("새 대화를 만들지 못했습니다"));
      }
      if (!this.addMade(link, from) || !current()) return;
    }
    const g = this.groupOf(from.id);
    if (!this.guardGroupLimit(g)) return;
    let made: Session;
    try {
      made = await api.createSession({
        cwd: workDir(from),
        provider: from.provider,
        model: from.model,
        thinkingLevel: from.thinkingLevel,
        serviceTier: from.serviceTier,
      });
    } catch (e) {
      return this.fail(e, t("새 대화를 만들지 못했습니다"));
    }
    if (!this.addMade(link, made)) return;
    await this.dropSession(made.id, from.id, zone, false);
    if (current()) void this.openSession(made.id);
  }

  /**
   * Pull session `id` toward `other` in the sidebar: they join `other`'s group, or become a group of their own.
   * Groups are made this way, one drag at a time, rather than created empty and filled.
   */
  async groupWith(id: string, other: string): Promise<void> {
    const link = this.link;
    if (!link || id === other) return;
    if (this.session(id)?.scheduled || this.session(other)?.scheduled) return;
    const g = this.groupOf(other);
    if (g) {
      if (layoutHas(g.layout, id)) return;
      await this.addToGroup(id, g.id);
    } else {
      const made = await this.createGroup(pair(other, id, "right"));
      if (!made) return;
    }
    if (this.link === link) void this.openSession(id);
  }

  /* ---------- terminals ---------- */

  /**
   * Open a new terminal on the server (its own OS shell) and show it. `workdir`: "." / undefined for the default working
   * directory, else a path. `beside`: put it next to that pane (grouping them) instead of on its own.
   */
  async openTerminal(workdir?: string, beside?: { target: string; zone: Zone; focus?: boolean }): Promise<TerminalInfo | null> {
    const link = this.link;
    if (!link) return null;
    // The pane API can deliberately request multiple terminals, including unfocused ones.
    if (beside) return this.createTerminal(link, workdir, beside, () => this.link === link);
    return this.launchTerminal(link, workdir);
  }

  private async launchTerminal(link: ServerLink, cwd?: string, beside?: { target: string; zone: Zone }) {
    const key = beside ? `term-split:${beside.target}` : `term:${this.relPath(cwd || ".")}`;
    const task = this.beginLaunch(link, key, t("터미널을 여는 중…"));
    if (!task) return null;
    try {
      return await this.createTerminal(link, cwd, beside, task.current);
    } finally {
      task.finish();
    }
  }

  private async createTerminal(link: ServerLink, workdir: string | undefined, beside: { target: string; zone: Zone; focus?: boolean } | undefined, current: () => boolean): Promise<TerminalInfo | null> {
    const api = link.api;
    if (this.terminalSupport && !this.terminalSupport.enabled) {
      this.toast(t("이 서버는 터미널이 꺼져 있습니다 (PIPAYA_TERMINAL=0)"), "error");
      return null;
    }
    if (beside && !this.guardGroupLimit(this.groupOf(beside.target))) return null;
    let made: TerminalInfo;
    try {
      made = await api.createTerminal({ cwd: workdir && workdir !== "." ? workdir : undefined });
    } catch (e) {
      if (isUnsupportedRoute(e))
        this.toast(t("이 서버는 터미널을 지원하지 않습니다. 서버를 업데이트하세요"), "error", undefined, {
          label: t("서버 업데이트"),
          run: () => this.openSettings("info"),
        });
      else this.fail(e, t("터미널을 열지 못했습니다"));
      return null;
    }
    if (!link.data.terminals.some((x) => x.id === made.id)) link.data.terminals.push(made);
    if (this.link !== link) return made;
    if (beside) await this.dropSession(made.id, beside.target, beside.zone, false);
    if (beside?.focus !== false && current()) await this.openSession(made.id);
    return made;
  }

  /** A terminal beside the focused pane: below by default, or the given side: it starts where that pane works. */
  async splitTerminal(zone: Zone = "bottom"): Promise<void> {
    const id = this.activeId;
    const cwd = this.memberDir(id);
    if (!id || !cwd) return void (await this.openTerminal(this.workdir));
    if (this.link) await this.launchTerminal(this.link, cwd, { target: id, zone });
  }

  /** List a session just made on `link`. False when another server was opened meanwhile: its view must be left alone. */
  private addMade(link: ServerLink | null | undefined, made: Session): boolean {
    if (link && !link.data.sessions.some((x) => x.id === made.id)) link.data.sessions.unshift(made);
    return !!link && this.link === link;
  }

  private async splitWithNewChat(target: string, cwd: string, zone: Zone, current: () => boolean): Promise<void> {
    const api = this.api, link = this.link;
    const d = this.draft;
    if (!api) return;
    if (!d.model) return void this.toastNoModel();
    if (!this.guardGroupLimit(this.groupOf(target))) return;
    try {
      const made = await api.createSession({ cwd, provider: d.provider, model: d.model, thinkingLevel: normalizeThinking(d.thinkingLevel), serviceTier: d.serviceTier, ...(d.accountPinned ? { accountPinned: true } : {}) });
      if (!this.addMade(link, made)) return;
      await this.dropSession(made.id, target, zone, false);
      if (current()) void this.openSession(made.id);
    } catch (e) {
      this.fail(e, t("새 대화를 만들지 못했습니다"));
    }
  }

  async renameTerminal(id: string, title: string, serverId?: string | null): Promise<void> {
    title = title.trim();
    const link = this.linkOf(serverId);
    if (!link || !title) return;
    const sid = link.id;
    try {
      const x = await link.api.renameTerminal(id, title);
      if (this.links[sid] !== link) return;
      const i = link.data.terminals.findIndex((y) => y.id === id);
      if (i >= 0) link.data.terminals[i] = x;
    } catch (e) {
      this.probeIfNetwork(link, e);
      this.fail(e, t("이름을 바꾸지 못했습니다"), this.serverId === sid ? id : null);
    }
  }

  /** End the shell. A pinned terminal asks first (`sessionCloseConfirm`); `force` skips that. */
  async closeTerminal(id: string, serverId?: string | null, force = false): Promise<void> {
    const link = this.linkOf(serverId);
    if (!link) return;
    const sid = link.id;
    if (!force && !(await this.sessionClosing.request(id, sid))) return;
    if (this.links[sid] !== link) return;
    const hadShared = this.sidebar.hasSharedTab(sid, id);
    try {
      await link.api.closeTerminal(id);
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 404)) {
        this.probeIfNetwork(link, e);
        return this.fail(e, t("터미널을 닫지 못했습니다"), this.serverId === sid ? id : null);
      }
    }
    if (this.links[sid] !== link) return;
    if (!this.dropTerminalOn(link, id, false) && hadShared) this.onSidebarEdit(sid);
  }

  private dropTerminalOn(link: ServerLink, id: string, remote = false): boolean {
    const changed = this.cleanupClosedTerminal(link.id, id, remote);
    if (!link.data.terminals.some((x) => x.id === id)) return changed;
    const isOpen = this.serverId === link.id;
    const next = isOpen ? this.neighbourOf(id) : undefined;
    this.forgetInGroupsOn(link, id);
    link.data.terminals = link.data.terminals.filter((x) => x.id !== id);
    if (isOpen) {
      if (this.zoomId === id) this.zoomId = null;
      if (this.activeId === id) this.leave(next);
    }
    return changed;
  }

  /** The shell is gone (closed here, elsewhere, or it exited): forget it and move focus on. */
  dropTerminal(id: string, remote = false) {
    if (this.link) this.dropTerminalOn(this.link, id, remote);
  }

  async createGroup(layout: Layout, name?: string): Promise<Group | null> {
    const link = this.link;
    if (!link) return null;
    const sid = link.id;
    try {
      // the new group's tab takes the place of the tab the drop landed on (the pane split; `pair` puts it first or second)
      const before = this.dirs;
      const g = await link.api.createGroup({ layout, name: name || groupNameFor(panesOf(layout).map((id) => this.memberDir(id)), new Set(link.data.groups.map((g) => g.name))), ...(name ? {} : { autoName: true }) });
      if (this.links[sid] !== link) return null;
      if (!link.data.groups.some((x) => x.id === g.id)) link.data.groups.push(g);
      this.replaceTabs(before, panesOf(layout), [g.id], sid);
      // the server moved these sessions out of any group they were in
      await this.refreshGroups(sid);
      return g;
    } catch (e) {
      this.probeIfNetwork(link, e);
      this.fail(e, t("그룹을 만들지 못했습니다"));
      return null;
    }
  }

  /** Put a session into an existing group, beside everything else in it. */
  async addToGroup(id: string, groupId: string): Promise<void> {
    const link = this.link;
    if (!link) return;
    if (link.sessionById.get(id)?.scheduled) return;
    const sid = link.id;
    const g = link.data.groups.find((x) => x.id === groupId);
    if (!g || layoutHas(g.layout, id)) return;
    if (!this.guardGroupLimit(g, id)) return;
    await this.saveLayout(g.id, append(g.layout, id), true, sid);
    await this.refreshGroups(sid);
  }

  /** Take a session out of its group; a group left with a single session dissolves. */
  async leaveGroup(id: string, serverId?: string | null): Promise<void> {
    const link = this.linkOf(serverId);
    if (!link) return;
    const sid = link.id;
    const g = link.data.groups.find((x) => layoutHas(x.layout, id));
    if (!g) return;
    const next = layoutRemove(g.layout, id);
    if (worthKeeping(next)) await this.saveLayout(g.id, next, true, sid);
    else await this.deleteGroup(g.id, sid);
  }

  async renameGroup(id: string, name: string, serverId?: string | null): Promise<void> {
    name = name.trim();
    const link = this.linkOf(serverId);
    if (!link || !name) return;
    const sid = link.id;
    const i = link.data.groups.findIndex((g) => g.id === id);
    if (i < 0 || link.data.groups[i]!.name === name) return;
    const before = link.data.groups[i]!.name;
    link.data.groups[i] = { ...link.data.groups[i]!, name };
    try {
      const g = await link.api.patchGroup(id, { name });
      if (this.links[sid] !== link) return;
      const j = link.data.groups.findIndex((x) => x.id === id);
      if (j >= 0) link.data.groups[j] = g;
    } catch (e) {
      if (this.links[sid] === link) {
        const j = link.data.groups.findIndex((x) => x.id === id);
        if (j >= 0) link.data.groups[j] = { ...link.data.groups[j]!, name: before };
      }
      this.probeIfNetwork(link, e);
      this.fail(e, t("그룹 이름을 바꾸지 못했습니다"));
    }
  }

  /** Dissolve a group. Its sessions stay, as ordinary sessions. */
  async deleteGroup(id: string, serverId?: string | null): Promise<void> {
    const link = this.linkOf(serverId);
    if (!link) return;
    const sid = link.id;
    const g = link.data.groups.find((x) => x.id === id);
    const before = this.dirsByServer[sid] ?? NO_DIRS;
    const hadShared = this.sidebar.hasSharedTab(sid, id);
    try {
      await link.api.deleteGroup(id);
      if (this.links[sid] !== link) return;
      // what was in the group comes back as tabs of its own, where the group's tab was
      const showsOnLink = (x: string) => link.sessionById.has(x) || link.data.terminals.some((t) => t.id === x);
      if (g) this.replaceTabs(before, [id], panesOf(g.layout).filter(showsOnLink), sid);
      link.data.groups = link.data.groups.filter((x) => x.id !== id);
      if (!this.cleanupDeletedGroup(sid, id) && hadShared) this.onSidebarEdit(sid);
    } catch (e) {
      this.probeIfNetwork(link, e);
      this.fail(e, t("그룹을 해제하지 못했습니다"));
    }
  }

  /** All interactive forks ask first, including a rewrite of the very first message (no fork POST). */
  requestFork(id: string, seq?: number, rewrite?: string) {
    const link = this.link;
    if (!link || this.ui.forkConfirm || this.forkState(id, seq ?? 0)) return;
    const chat = this.chatOf(id);
    const tail = chat?.historyTail;
    const edits = chat?.historyEdits;
    const canDelete = !this.conversation && !(rewrite !== undefined && !seq) && tail !== undefined && tail >= 0 && this.canDeleteForkSource(id);
    // Pin the revision before showing the destructive option, not after the click.
    let snapshot: SessionDetail["forkSource"];
    let request = {
      rewrite: rewrite !== undefined,
      // Rewriting the first message only opens a local draft, not a persisted branch.
      canDelete: false,
      apply: (deleteSource = false) => {
        if (this.ui.forkConfirm !== request) return;
        this.ui.forkConfirm = null;
        if (this.link !== link || !this.session(id)) return;
        const removeSource = deleteSource && request.canDelete && tail !== undefined
          ? { snapshot, tail, unchanged: () => this.chatOf(id) === chat && chat?.historyTail === tail && chat?.historyEdits === edits && this.canDeleteForkSource(id) }
          : undefined;
        if (rewrite !== undefined && seq !== undefined) void this.branchEdit(id, seq, rewrite, removeSource);
        else void this.fork(id, seq, undefined, removeSource);
      },
    };
    this.ui.forkConfirm = request;
    // The non-destructive action is available immediately. Never offer deletion before pinning the source.
    if (canDelete) void link.api.getSession(id).then(detail => {
      if (this.ui.forkConfirm !== request || this.link !== link || !detail.forkSource || detail.forkSource.tail !== tail ||
          this.chatOf(id) !== chat || chat?.historyTail !== tail || chat?.historyEdits !== edits || !this.canDeleteForkSource(id)) return;
      snapshot = detail.forkSource;
      request = { ...request, canDelete: true };
      this.ui.forkConfirm = request;
    }, () => {});
  }

  private canDeleteForkSource(id: string) {
    const chat = this.chatOf(id);
    const s = this.session(id);
    const sid = this.serverId;
    return !!sid && !!s && !s.closed && !s.scheduled && !this.isSending(id) && !inWindow(sid, id) &&
      !chat?.running && !chat?.compacting && !chat?.hasLocalInput && !chat?.queued.length &&
      !hasDraft(id, sid) && !freshDraft(draftStorageKey(sid, id)) && !freshDraft(id);
  }

  /** Branch `id` into a new chat holding the history up to and including `atSeq`. */
  async fork(id: string, atSeq?: number, onOpened?: () => void, removal?: ForkRemoval): Promise<boolean> {
    const link = this.link;
    if (!link) return false;
    const sid = link.id;
    const task = this.beginLaunch(link, `fork:${id}`, t("분기 중…"), { id, seq: atSeq, edit: !!onOpened });
    if (!task) return false;
    try {
      // Never fall back to an unconditional DELETE, including on servers without the revision guard.
      const source = removal && removal.unchanged() ? removal.snapshot : undefined;
      if (removal && !task.current()) return false;
      const s = await link.api.forkSession(id, atSeq);
      if (this.links[sid] !== link) return false;
      if (!link.data.sessions.some((x) => x.id === s.id)) link.data.sessions.unshift(s);
      if (!task.current()) return true;
      if (this.conversation) return this.showInMain(sid, s.id);
      // saveLayout installs its layout synchronously. Open once in that same tick, not after a
      // round trip (and not twice via dropSession's focus followed by a forced transcript reload).
      const g = this.groupOf(id);
      const saving = g && !layoutHas(g.layout, s.id) && this.guardGroupLimit(g, s.id)
        ? this.dropSession(s.id, id, "right", false) : undefined;
      const opening = this.openSession(s.id, true);
      if (this.activeId === s.id) onOpened?.();
      await Promise.all([saving, opening]);
      if (this.link !== link || this.activeId !== s.id) return true;
      if (removal) {
        const through = atSeq ?? removal.tail;
        const branch = this.chatOf(s.id);
        if (source?.tail === removal.tail && s.parentId === id && s.id !== id && branch?.ready && !branch.loadError &&
          branch.historyTail === through && removal.unchanged()) {
          try {
            await link.api.deleteForkSource(id, s.id, through, source.revision);
            // The normal session_deleted event handles cleanup across all devices.
            if (this.link === link) this.toast(t("분기하고 원래 대화를 삭제했습니다"), "ok", s.id);
            return true;
          } catch (e) {
            this.probeIfNetwork(link, e);
            if (this.link !== link) return true;
            if (!(e instanceof ApiError) || !e.status || e.status >= 500 || e.status === 408) {
              this.toast(t("새 대화로 분기했지만 원래 대화의 삭제 여부를 확인하지 못했습니다"), "error", s.id);
              return true;
            }
          }
        }
        this.toast(t("새 대화로 분기했지만 원래 대화는 유지했습니다"), "info", s.id);
        return true;
      }
      this.toast(t("새 대화로 분기했습니다"), "ok", s.id, {
        label: t("원래 대화로"),
        run: () => void this.openAnyOn(sid, id),
      });
      return true;
    } catch (e) {
      this.probeIfNetwork(link, e);
      this.fail(e, t("분기하지 못했습니다"), this.serverId === sid ? id : null);
      return false;
    } finally {
      task.finish();
    }
  }

  /** Branch from just before the user message at `seq` and put its text back in the input to rewrite. */
  async branchEdit(id: string, seq: number, text: string, removal?: ForkRemoval) {
    if (this.conversation) return this.toast(t("메인 창에서 사용하세요"), "info");
    if (this.forkState(id, seq, true)) return;
    // Handed over as the branch opens: after a later await the user may be in another chat or on another server.
    const fill = () => { this.prefill = text; };
    if (seq > 0) await this.fork(id, seq - 1, fill, removal);
    else {
      this.newChat();
      fill();
    }
  }

  /** Open the file-checkpoint rewind dialog for user turn `turnSeq`. */
  openRewind(sessionId: string, turnSeq: number, userText: string): void {
    if (isAcpChat(this.session(sessionId))) return;
    const serverId = this.serverId;
    if (!serverId) return;
    this.ui.rewindDialog = { serverId, sessionId, turnSeq, userText };
  }

  closeRewind(): void {
    this.ui.rewindDialog = null;
  }

  /** Dry-run preview of files & external conflicts for rewinding before `turnSeq`. */
  async previewRewind(serverId: string, sessionId: string, turnSeq: number): Promise<RewindResult> {
    const link = this.links[serverId];
    if (!link) throw new Error(t("서버에 연결할 수 없습니다"));
    return link.api.rewindSession(sessionId, { turnSeq, dryRun: true });
  }

  /** Execute workspace file rewind (optionally truncating chat from `turnSeq` and prefilling its text). */
  async executeRewind(
    serverId: string,
    sessionId: string,
    turnSeq: number,
    mode: RewindMode,
    force: boolean,
    userText: string,
    expectedHistoryRevision?: number,
  ): Promise<RewindResult | null> {
    const link = this.links[serverId];
    if (!link) return null;
    try {
      const res = await link.api.rewindSession(sessionId, {
        turnSeq,
        mode,
        force,
        ...(expectedHistoryRevision !== undefined ? { expectedHistoryRevision } : {}),
      });
      if (this.links[serverId] !== link) return res;
      const chat = this.serverId === serverId ? this.chats[sessionId] : undefined;
      const toastSid = this.serverId === serverId ? sessionId : null;
      if (res.partial) {
        if (chat) {
          void chat.loadCheckpoints();
        }
        const done = res.restored.length + res.deleted.length;
        const failedCount = res.failed.length;
        const msg =
          done > 0
            ? t("파일 {done}개를 되돌렸으나 {failed}개는 실패했습니다. 실패한 항목은 보존되었습니다.", { done, failed: failedCount })
            : t("파일 {failed}개를 되돌리지 못했습니다. 체크포인트는 보존되었습니다.", { failed: failedCount });
        this.toast(withLeftAsIs(msg, res.skipped.length), "warn", toastSid);
      } else if (res.applied) {
        if (chat) {
          if (typeof res.truncatedFromSeq === "number") {
            chat.rollbackToSeq(res.truncatedFromSeq, res.rewindId);
            void chat.refreshContext();
          }
          void chat.loadCheckpoints();
        }
        if (mode === "files_and_chat" && typeof res.truncatedFromSeq === "number" && userText && this.serverId === serverId && this.activeId === sessionId) {
          this.prefill = userText;
        }
        const count = res.restored.length + res.deleted.length;
        const msg =
          mode === "files_and_chat"
            ? count > 0
              ? t("대화와 파일 {n}개를 되돌렸습니다", { n: count })
              : t("대화를 되돌렸습니다")
            : count > 0
              ? t("파일 {n}개를 되돌렸습니다", { n: count })
              : t("변경된 파일이 없습니다");
        // Files the server recorded without a snapshot stay as they are: the rewind could not carry them back.
        this.toast(withLeftAsIs(msg, res.skipped.length), res.skipped.length ? "warn" : "ok", toastSid);
      }
      return res;
    } catch (e) {
      this.probeIfNetwork(link, e);
      this.fail(e, t("파일을 되돌리지 못했습니다"), this.serverId === serverId ? sessionId : null);
      return null;
    }
  }

  /**
   * Change model/thinking. These belong to the open chat (the server stores them on the session); only a new
   * chat that has no session yet edits the draft. A change to one chat never leaks into another chat or into
   * what new chats start with.
   */
  async configure(patch: Partial<Draft>, id = this.activeId): Promise<boolean> {
    if (this.chatOf(id)?.compacting) {
      this.toast(t("압축이 끝난 뒤 모델 설정을 변경하세요"), "error", id);
      return false;
    }
    const s = this.session(id);
    if (!s || !this.api) return this.configureNow(patch, id);
    const queueKey = this.sendKey(this.serverId, s.id);
    return this.enqueueSessionConfig(queueKey, () => this.configureNow(patch, id));
  }

  private async configureNow(patch: Partial<Draft>, id: string | null): Promise<boolean> {
    if (this.chatOf(id)?.compacting) {
      this.toast(t("압축이 끝난 뒤 모델 설정을 변경하세요"), "error", id);
      return false;
    }
    const link = this.link;
    const cur = this.session(id);
    if (!cur || !link) {
      // A missing or disconnected session is not a new-chat draft.
      if (id !== null) return false;
      this.updateDraft(patch);
      // an agent CLI runs in its own terminal: picking one for a new chat opens it right away (there is no composer)
      if (this.api && (patch.provider !== undefined || patch.model !== undefined) && isAcpProvider(this.draft.provider) && this.draft.model) await this.startChat({ ...this.draft });
      return true;
    }
    // A conversation with messages is bound to its agent: another family continues automatically on the next message.
    const to = patch.provider !== undefined || patch.model !== undefined ? { provider: patch.provider ?? cur.provider, model: patch.model ?? cur.model } : null;
    const target = this.models.find((m) => m.provider === (to?.provider ?? cur.provider) && m.id === (to?.model ?? cur.model));
    const normalizedPatch = {
      ...patch,
      ...(patch.thinkingLevel !== undefined ? { thinkingLevel: clampThinkingLevel(patch.thinkingLevel, target) } : {}),
      ...(patch.serviceTier !== undefined ? { serviceTier: clampServiceTier(patch.serviceTier, target) } : {}),
    };
    if (to && !sameAgentFamily(cur, to, this.models) && (this.chatOf(cur.id)?.items.length ?? 0) > 0) {
      this.queueNextConnection(cur.id, normalizedPatch);
      return true;
    }
    try {
      const updated = await link.api.patchSession(cur.id, normalizedPatch);
      if (this.link !== link) return true;
      const i = this.sessions.findIndex((x) => x.id === cur.id);
      if (i >= 0)
        this.sessions[i] = {
          ...this.sessions[i]!,
          ...updated,
          updatedAt: this.sessions[i]!.updatedAt,
        };
      return true;
    } catch (e) {
      if (this.link !== link || !this.session(id)) return false;
      if (to && isAgentLocked(e)) {
        this.queueNextConnection(cur.id, normalizedPatch);
        return true;
      }
      this.fail(e, t("변경하지 못했습니다"), cur.id);
      return false;
    }
  }

  private queueNextConnection(id: string, patch: Partial<Draft>): void {
    const key = this.sendKey(this.serverId, id);
    const choice: Draft = { ...this.effectiveOf(id), ...patch };
    const target = this.models.find((m) => m.provider === choice.provider && m.id === choice.model);
    choice.thinkingLevel = clampThinkingLevel(choice.thinkingLevel, target);
    if (choice.serviceTier !== undefined) choice.serviceTier = clampServiceTier(choice.serviceTier, target);
    if (!choice.accountPinned || !isAcpProvider(choice.provider)) delete choice.accountPinned;
    this.nextConnections = updateChoice(this.nextConnections, key, { choice, requestId: uid() });
  }

  /* ---------- generic extension configuration capability ---------- */

  captureConfiguration(): Pick<ConfigurationDocument, "servers" | "preferences" | "keybindings"> {
    return {
      servers: this.servers.map(s => ({ name: s.name, baseUrl: s.baseUrl })),
      preferences: this.prefs.capture(),
      keybindings: this.prefs.changedBindings(),
    };
  }
  backupConfiguration() {
    return { servers: backupServers(this.servers), preferences: this.captureConfiguration().preferences, bindings: { ...this.prefs.bindings } };
  }
  applyConfiguration(document: ConfigurationDocument) {
    const checked = parseConfiguration(document);
    mergeServers(this.servers, checked.servers);
    this.saveServers();
    this.prefs.apply(checked.preferences);
    this.prefs.mergeBindings(checked.keybindings);
  }
  applyBackgroundConfiguration(document: ConfigurationDocument) {
    const checked = parseConfiguration(document);
    this.replaceServerList(replaceServers(this.servers, checked.servers));
    this.prefs.apply(checked.preferences);
  }
  /** A new server list from a document or a backup: save it, reconnect, and close the open server if it is gone. */
  private replaceServerList(servers: Server[]) {
    // The app's own server stays, first, whatever the document lists (documents carry no `local` flag).
    servers = pinLocal(servers, this.servers.find((s) => s.local));
    this.servers = servers;
    this.saveServers();
    this.syncLinks();
    if (this.serverId && !servers.some(s => s.id === this.serverId)) this.closeServer();
  }
  restoreConfiguration(value: unknown) {
    const parsed = parseAppBackup(value);
    this.replaceServerList(restoreServers(parsed.servers, this.servers));
    this.prefs.apply(parsed.preferences);
    // A backup taken before shortcuts were part of it has none: leave the current ones.
    if (parsed.bindings) this.prefs.replaceBindings(parsed.bindings);
  }

  /* ---------- client settings transfer (canary / cross-device) ---------- */

  exportClientTransfer(includeTokens: boolean): ClientTransferBundle {
    return buildClientTransfer({
      servers: this.servers,
      preferences: this.prefs.captureFull(),
      language: getLangPref(),
      keybindings: this.prefs.changedBindings(),
      includeTokens,
    });
  }

  applyClientTransfer(bundle: ClientTransferBundle, mode: "merge" | "overwrite"): { serversAdded: number; serversTotal: number } {
    saveTransferBackup({
      servers: this.servers,
      preferences: this.prefs.captureFull(),
      language: getLangPref(),
      bindings: { ...this.prefs.bindings },
    });
    let serversAdded = 0;
    if (mode === "overwrite") {
      const next = replaceTransferServers(this.servers, bundle.servers);
      serversAdded = bundle.servers.length;
      this.replaceServerList(next);
      this.prefs.replaceBindings(bundle.keybindings);
    } else {
      serversAdded = mergeTransferServers(this.servers, bundle.servers);
      this.saveServers();
      this.syncLinks();
      this.prefs.mergeBindings(bundle.keybindings);
    }
    this.prefs.applyFull(bundle.preferences);
    if (bundle.language) setLangPref(bundle.language);
    this.scheduleClientStateMirror();
    return { serversAdded, serversTotal: bundle.servers.length };
  }

  restoreClientTransferBackup(): boolean {
    const backup = readTransferBackup();
    if (!backup) return false;
    this.replaceServerList(restoreServers(backup.servers, this.servers));
    this.prefs.applyFull(backup.preferences);
    if (backup.language) setLangPref(backup.language);
    if (backup.bindings) this.prefs.replaceBindings(backup.bindings);
    this.scheduleClientStateMirror();
    return true;
  }
}

export const app = new AppStore();
// Mirror desktop client state once shortly after boot so a sibling canary can pick it up immediately.
if (typeof setTimeout === "function") setTimeout(() => app.scheduleClientStateMirror(), 2000);
setGoalActivity((id, server) => {
  const g = server ? app.goals.of(server, id) : app.goals.bySessionId(id, app.serverId);
  return g ? goalActivity(g.status) : null;
});

configureUiEnv({
  dark: () => app.prefs.resolvedDark,
  closeBinding: (action) => (app.prefs.recordingKey ? undefined : app.prefs.bindings[action]),
  nativeInputKeys: () => app.prefs.nativeInputKeys,
});
