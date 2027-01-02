/**
 * UI overlay, modal, graph view, cross-component event ticks, and one-shot composer handoff state.
 * Separated from domain server/session data in `AppStore` so transient UI visibility has one clear owner.
 */
import type { SettingsFocus } from "../settings-focus";
import type { SettingsSectionAlias, SettingsTabId } from "../settings-search";
import type { PaletteSpec } from "../store-model";
import type { AnnotationDraft, ImageEncoding } from "../images";

/** What a video player carries from one surface to another (inline <-> viewer) so playback continues seamlessly. */
export interface VideoPlaybackState {
  time: number;
  rate: number;
  volume: number;
  muted: boolean;
  playing: boolean;
}

export interface ViewerImage {
  src: string;
  mimeType: string;
  /** File name offered when saving (otherwise `image-N.ext`). */
  name?: string;
  /** Revalidate a working file while the viewer is open; message uploads are immutable. */
  fileSessionId?: string;
  loadFull?: (signal?: AbortSignal) => Promise<string>;
  /** A draft attachment can accept a replacement if its source is still current. */
  annotation?: AnnotationDraft;
  onEdit?: (source: string, image: ImageEncoding, annotation?: AnnotationDraft) => boolean;
  /** `"video"` slides play in the viewer's own player (default `"image"`). */
  kind?: "image" | "video";
  /** Go to the message this came from (offered by the media gallery). */
  onLocate?: () => void;
  /** Video: snapshot the inline player's state and pause it. */
  getVideoState?: () => VideoPlaybackState | null;
  /** Video: hand the viewer's final state back to the inline player (slide change / close). */
  syncVideoState?: (state: VideoPlaybackState) => void;
}

export interface ViewerState {
  images: ViewerImage[];
  index: number;
}

export type MediaFilter = "all" | "image" | "video";

/** Where in a transcript to go: a message, and the picture or video in it when known. */
export interface MessageTarget {
  seq: number;
  path?: string;
  image?: number;
  /** Chosen in the media gallery with this filter: offer the way back to it. */
  gallery?: MediaFilter;
  results?: boolean;
  line?: number;
  endLine?: number;
}

export type SettingsTargetTab = SettingsTabId | SettingsSectionAlias;

export interface RewindDialogTarget {
  serverId: string;
  sessionId: string;
  turnSeq: number;
  userText: string;
}

/** Custom folder-picking dialog (e.g. changing a hand-made project's main working folder). */
export interface DirPickerSpec {
  serverId: string;
  title?: string;
  initialPath?: string;
  confirmLabel?: string;
  resetLabel?: string;
  onpick: (path: string) => void;
  onreset?: () => void;
  /** Opened from a list ("another folder…"): Back returns to it. */
  onback?: () => void;
}

export class UiOverlayState {
  /** Add-server / edit-server dialog: `null` = closed, `"new"` = add, otherwise the id being edited. */
  serverForm = $state<string | "new" | null>(null);
  /** Turn file-rewind confirmation dialog target (`null` = closed). */
  rewindDialog = $state<RewindDialogTarget | null>(null);
  /** The tab overview (the folder's tabs as a grid of cards, behind the tab count button) is open. */
  tabOverview = $state(false);
  /** The server whose conversation list (close / delete) is open, or null. */
  sessionsDialog = $state<string | null>(null);
  /** Narrows the open conversation list to one folder (`cwd`). */
  sessionsFilter = $state<{ cwd?: string } | null>(null);
  /** Open the directory picker. */
  dirPicker = $state(false);
  forkConfirm = $state.raw<{ rewrite: boolean; canDelete: boolean; apply: (deleteSource?: boolean) => void } | null>(null);
  homeChange = $state.raw<{ title: string; cwd: string; activeDir: string; apply: () => void } | null>(null);
  /** Custom folder picker opened for a specific server/callback (`null` = closed). */
  customDirPicker = $state.raw<DirPickerSpec | null>(null);
  /** Images open in the full-screen viewer (null = closed). */
  viewer = $state<ViewerState | null>(null);
  /** Picker overlay opened by a slash command. */
  palette = $state.raw<PaletteSpec | null>(null);

  /** Cross-component reactive ticks (incremented to signal observers without tight coupling). */
  modelPickerTick = $state(0);
  queueSendTick = $state(0);
  toggleSendLockTick = $state(0);
  scheduleSendTick = $state(0);
  findTick = $state(0);
  configTick = $state(0);
  voiceTick = $state(0);
  skillsTick = $state(0);
  mcpTick = $state(0);
  schedulesTick = $state(0);
  goalsTick = $state(0);

  /** Only the first render of a newly created tab, never a restored or revisited chat. */
  enteringChat = $state<string | null>(null);

  /** One-shot composer handoffs. */
  prefill = $state<string | null>(null);
  insertText = $state<{ paneId: string; text: string } | null>(null);
  liveText = $state<{ paneId: string; text: string } | null>(null);
  replyTo = $state<{ text: string; who?: string } | null>(null);

  /** Feature & settings dialogs. */
  settingsOpen = $state(false);
  settingsTab = $state<SettingsTargetTab>("general");
  settingsServer = $state<string | "new" | null>(null);
  settingsDirect = false;
  /** Reopens the picker the settings were opened from; Back from the first page runs it. */
  settingsReturn: (() => void) | null = null;
  settingsFocus = $state<SettingsFocus | null>(null);
  /** Counts `openSettings` calls, so an open settings window follows a second request for the same place. */
  settingsSeq = $state(0);

  skillsDialog = $state<{ cwd: string; sessionId: string | null; skill?: string } | null>(null);
  mcpDialog = $state(false);
  sessionSettings = $state<{ serverId: string; id: string } | null>(null);
  resultsDialog = $state.raw<{ id: string; serverId: string; at?: MessageTarget } | null>(null);
  /** The conversation whose pictures and videos are listed; `at`: the one to come back to. */
  mediaDialog = $state.raw<{ serverId: string; id: string; at?: MessageTarget } | null>(null);
  /** One-shot: the message list showing this conversation takes it and scrolls there. */
  messageJump = $state.raw<(MessageTarget & { serverId: string; id: string; at: number }) | null>(null);
  goalDialog = $state<string | null>(null);
  schedulesDialog = $state(false);
  scheduleFor = $state<string | null>(null);
  scheduleCreate = $state<string | null>(null);
  scheduleEdit = $state<string | null>(null);
  subagentsDialog = $state<{ cwd: string } | null>(null);
  commandsDialog = $state<{ cwd: string } | null>(null);
  templatesDialog = $state<{ cwd: string } | null>(null);

  /** Graph view & quick-look peek state + modal back-navigation history. */
  graphOpen = $state(false);
  graphFrom = $state<{ server: string; session: string } | null>(null);
  graphPeek = $state<{ server: string; session: string } | null>(null);
  graphPeekHistory = $state<{ server: string; session: string }[]>([]);
  /** Chat quick-look modal: session (on the current or another server, open or closed) opened from a `@mention` chip. */
  chatPeek = $state<{ server: string; session: string } | null>(null);
  chatPeekHistory = $state<{ server: string; session: string }[]>([]);

  /** Read-only workspace file viewer side panel. */
  filesOpen = $state(false);

  openSessions(serverId: string, filter: { cwd?: string } | null = null) {
    this.sessionsFilter = filter;
    this.sessionsDialog = serverId;
  }

  openImage(images: ViewerImage[], index = 0) {
    if (!images.length) return;
    const clamped = Math.max(0, Math.min(index, images.length - 1));
    this.viewer = { images, index: clamped };
  }

  openGoal(id: string | null) {
    if (!id) return;
    this.goalDialog = id;
  }

  closePeek() {
    this.graphPeek = null;
    this.graphPeekHistory = [];
  }

  closeChatPeek() {
    this.chatPeek = null;
    this.chatPeekHistory = [];
  }

  /** Close modal overlays that would cover a chat navigated to directly from a notice or OS notification. */
  closeBlockingOverlays() {
    this.settingsOpen = false;
    this.sessionsDialog = null;
    this.sessionsFilter = null;
    this.skillsDialog = null;
    this.mcpDialog = false;
    this.tabOverview = false;
    this.schedulesDialog = false;
    this.scheduleFor = null;
    this.scheduleEdit = null;
    this.subagentsDialog = null;
    this.commandsDialog = null;
    this.templatesDialog = null;
    this.sessionSettings = null;
    this.mediaDialog = null;
    this.resultsDialog = null;
    this.goalDialog = null;
    this.dirPicker = false;
    this.customDirPicker = null;
    this.forkConfirm = null;
    this.homeChange = null;
    this.serverForm = null;
    this.rewindDialog = null;
    this.viewer = null;
    this.palette = null;
    this.closePeek();
    this.closeChatPeek();
  }

  openSettings(
    tab?: SettingsTargetTab,
    server: string | "new" | null = null,
    focus: SettingsFocus | null = null,
    onback?: () => void,
  ) {
    if (!this.settingsOpen) this.settingsReturn = onback ?? null; // a link inside the window keeps where it came from
    this.settingsFocus = focus;
    this.settingsDirect = tab !== undefined;
    this.settingsTab = tab ?? "general";
    this.settingsServer = server;
    this.settingsSeq++;
    this.settingsOpen = true;
  }

  openScheduleFor(sessionId: string) {
    this.scheduleFor = sessionId;
    this.openSettings("schedules");
  }

  openScheduleNew(targetServerId: string, openInSettings = false) {
    this.scheduleCreate = targetServerId;
    if (openInSettings) this.openSettings("schedules", targetServerId);
    else this.schedulesDialog = true;
  }

  openScheduleEdit(id: string) {
    this.scheduleEdit = id;
    this.openSettings("schedules");
  }
}
