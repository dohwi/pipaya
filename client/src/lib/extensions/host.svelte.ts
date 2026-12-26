import { HttpReader, httpOrigin, httpPath } from "./http";
import { compileHeaderPattern } from "./linear-regex";
import { addLocalPack, LocalizedError, msg, protectI18nKeys, removeLocalPacks, t } from "../i18n";
import { parseNotification, parseNotificationRule, type NotificationSpec, type NotificationResult, type NotificationRule, type NotificationStatus } from "../notification-contract";
import {
  ConfigurationManager, CONFIGURATION_GRANT, applyWithBackup, parseConfiguration, planConfiguration, publicSettings, restoreBackup,
  type ConfigurationDocument, type ConfigurationPlan,
} from "./configuration";
import { canonical, configurationFingerprint, sha256 } from "./fingerprint";
import { approve, canAutoApproveUpdate, hasApproved, IN_APP_PERMISSIONS, isApproved, readTrustUpdates, revokeApproval, seedApprovals, syncApprovedPerms, writeTrustUpdates } from "./approvals";
import { devicePaused, pauseKey, setDevicePaused } from "./device-choice";
import { JsonTransport } from "./transport";
import { NetClient } from "./net";
import { NAVBAR_LIMITS, NAVBAR_NODE_TYPES, navbarId, parseNavbarItem, type NavbarItem, type NavbarItemSpec } from "./navbar";
import { Api, normalizeUrl, type Connection } from "../api";
import { describeSettingErrors, LOGO_PARTS, OWNED_PAGE_NAMES, parsePackage, resolveSettings, type ExtensionPackage, type Permission, type SettingField, type UIPart, type UISlot } from "./schema";
import { adoptServerValue, PendingWrites, sharedSettings, splitSettings, WriteClock, keepUnowned, writableKeys, type StoredExtensionSettings } from "./settings-store";
import type { Component } from "svelte";
import { inlineAssets, prepareSheet } from "./style";
import { coveredPoints, onLogoMount, repaintLogos } from "../pipaya-logo";
import { ExtensionRuntime } from "./runtime";
import { PANEL_PLACEMENTS, parsePanelLayout, parsePanelSpec, parseView, validateUIEvent, type UIPanelPlacement, type UIPanelSpec, type UINode, type UIEvent, type UITone } from "./ui";

import type { ExtensionContext, ExtensionEvent, ServerExtensionEvent, ShortcutEvent, ShortcutUpReason, ToolRenderInput } from "./sdk";
import { ComponentHandlerSet, NEEDS_COMBO, appConflict, checkShortcutFree, normalizeCombo, parseComponentHandlers, parseShortcutSpec } from "./shortcuts";
import { THINKING_LEVELS } from "../types";
import type { PaneAdapter } from "./panes";
import { parseLayout } from "./layout-spec";
import { manifestName } from "./translations";
import type { WorkspaceAdapter } from "./workspace";
import { SETTINGS_TABS, WORKSPACE_DIALOGS } from "./workspace-spec";
import type { Edge } from "../layout";
import { clone, identify, localId, object, plain, string, within, withoutKeybindings } from "./host-values";
import { read as readStore, write as writeStore } from "../persist";
import { MAX_EXT_ACCOUNTS, parseExtensionLimits, type LimitAccount } from "../limit-strip";
import {
  EXT_STORAGE_KEYS,
  MAX_KEPT_ENTRIES,
  dropLegacyLocalSwitches,
  pruneKeptSettings,
  readBootingIds,
  readExtensionShortcuts,
  readKeptSettingsMap,
  readSafeModeFlag,
  writeBootingIds,
  writeKeptSettingsMap,
  writeSafeModeFlag,
} from "./storage";
export type { ExtensionContext } from "./sdk";
export interface HostAdapter {
  prefill(text: string): void;
  notify(text: string): void;
  systemNotifications?: {
    send(owner: string, spec: NotificationSpec): Promise<NotificationResult>;
    status(): Promise<NotificationStatus>;
    register(owner: string, id: string, rule: NotificationRule): Promise<void>;
    remove(owner: string, id: string): Promise<void>;
    revoke(owner: string): Promise<void>;
  };
  context(): ExtensionContext;
  /** Server-extension and session access for extensions that hold the `server` / `session` / `dialogs` permissions. */
  session?: {
    send(text: string, mode: "prompt" | "steer" | "follow_up"): Promise<void>;
    abort(): Promise<void>;
  };
  /** Orchestration of the panes (conversations and terminals) of the open group, for extensions with the `panes` permission. */
  panes?: PaneAdapter;
  /** The screen around the panes (sidebar, tabs, settings, built-in commands), for the `workspace` permission. */
  workspace?: WorkspaceAdapter;
  /** Modal questions. Resolve to null when the user dismisses them. */
  dialog?(request: ExtensionDialogRequest): Promise<unknown>;
  /** Close what a stopped extension still asks. */
  cancelDialogs?(owner: string): void;
  dark(): boolean;
  reservedCommands(): string[];
  /** Authenticated connection of the open server; settings sync is skipped (local only) without one. */
  connection?(): Connection | null;
  /** Open a link outside the app (`open-url`). */
  openUrl?(url: string): Promise<void>;
  /** Write text to the clipboard (`clipboard`); false when the platform refused. */
  copy?(text: string): Promise<boolean>;
  /** Id of the open server: the installed list is kept per server */
  serverId?(): string | null;
  /** This device's id, sent with a settings write so the event it causes can be recognised as its own */
  deviceId?(): string | null;
  /** The list of installed packages changed; it is shared with every client of this server */
  listChanged?(): void;
  /** Which server extensions are switched on changed; the server keeps it so every device follows */
  statesChanged?(): void;
  configuration?: {
    capture(): Pick<ConfigurationDocument, "servers" | "preferences" | "keybindings">;
    apply(document: ConfigurationDocument): void;
    applyBackground?(document: ConfigurationDocument): void;
    backup(): unknown;
    restore(value: unknown): void;
    confirm(message: string, owner?: string): Promise<boolean>;
  };
}
export interface InstalledExtension {
  package: ExtensionPackage;
  /** Pre-sharing local state. Never serialize this flag into extensionStates. */
  localResume?: boolean;
  enabled: boolean;
  state: "disabled" | "starting" | "active" | "error";
  error?: string;
  settings: Record<string, unknown>;
  /** False until the user explicitly saved the settings of a newly installed package that declares a schema. */
  configured: boolean;
}
/** A stored entry this version cannot read. Kept untouched so a newer version can still read it. */
export interface UnreadableExtension { raw: unknown; id?: string; name?: string; reason: string }
export interface ExtensionCommand { owner: string; name: string; desc: string; args?: string; run(arg: string): Promise<void> }
export interface ComposerAction { owner: string; id: string; label: string; run(): Promise<void> }
export interface StatusItem { owner: string; id: string; text: string }
export interface ExtensionShortcut {
  owner: string; id: string; label: string;
  /** The combo the extension gave: the default the user can change or clear. Null when it shipped without one. */
  defaultCombo: string | null;
  /** The combo that works right now: the user's change if there is one, else the default. Null = unbound. */
  combo: string | null;
  /** A hold also gets `up` events (key released, window blurred...), see `sdk.shortcuts.register`. */
  hold: boolean;
  /** `worker`: registered through `sdk.shortcuts`; `component`: through `shortcuts` of the `pipaya` kit. */
  source: "worker" | "component";
  /** Without an event this is a plain `down`. */
  run(event?: ShortcutEvent): Promise<void>;
  /** The handlers of a component shortcut (one per mounted instance). */
  handlers?: ComponentHandlerSet;
}
export interface SlotItem extends NavbarItemSpec { owner: string; id: string; slot: "header" | "footer" }
export interface MessageRenderer { owner: string; entryType: string; render(entry: EntryInput): Promise<UINode | null> }
export interface EntryInput { id: number; extension: string; type: string; data: unknown; createdAt: number }
export interface ComposerFilter { owner: string; run(text: string): Promise<string | { text: string } | { cancel: string } | null> }
/** A short label an extension puts on a session in the sidebar and the pane header. */
export interface SessionLabel { text: string; title?: string }
/** One `@` completion an extension offers in the composer; `insert` is what lands in the text and what is highlighted. */
export interface MentionItem { insert: string; desc: string; group: string; keywords: string; except: string }
/** How a user message carries a header line: the first line matches `match` and group 1 is the header text. */
export interface HeaderRule { owner: string; match: (line: string) => string | null }
export interface ToolRenderer { owner: string; toolName: string; render(input: ToolRenderInput): Promise<UINode | null> }
export type ExtensionDialogRequest = { owner: string; ownerName: string } & (
  | { kind: "confirm"; title: string; message?: string; confirmLabel?: string }
  | { kind: "select"; title: string; message?: string; options: { value: string; label: string; description?: string }[] }
  | { kind: "input"; title: string; message?: string; placeholder?: string; value?: string; multiline?: boolean }
);
export interface ExtensionPanel extends Omit<UIPanelSpec, "view"> {
  owner: string;
  view: UINode;
  /** "danger" paints the launcher badge red; set by the extension through ui.update(id, view, {tone}). */
  tone?: UITone;
  /**
   * Non-modal placements: shown (`side`, `floating`) or unfolded (`composer`, `sidebar`). Side docks and floating
   * windows start shown, folded sections start folded. The modal (`panel`) uses `activePanel`/`panelOpen` instead.
   */
  open: boolean;
  /** Bumped by `ui.place`, so a floating window the user dragged goes back to where the extension asked. */
  placed: number;
  revision: number;
  run(event: UIEvent): Promise<void>;
}
/** A component of a `ui-components` package mounted in an app slot. `data` is what the extension code last passed to `components.setData`. */
export interface MountedComponent { owner: string; slot: UISlot; order: number; key: string; component: Component<any> }
export interface ExtensionLog { owner: string; text: string; at: number }
const KEY = EXT_STORAGE_KEYS.list;
const CORRUPT = EXT_STORAGE_KEYS.corrupt;
/** Where the old device-only list lived (`pipaya.extensions.device.v1`); read once at start to fold it into the server's list. */
const LEGACY_DEVICE_KEY = EXT_STORAGE_KEYS.legacyDevice;
const MAX_ENTRIES = MAX_KEPT_ENTRIES;
/** Shortcut overrides the user made in Settings > Shortcuts: { "<extension id>:<shortcut id>": combo | "" } ("" = unbound). */
const SHORTCUT_KEYS = EXT_STORAGE_KEYS.shortcutKeys;
const NONE: MountedComponent[] = [];
const STORE = EXT_STORAGE_KEYS.storePrefix;
/** Unconfirmed writes, per server: { <id>: { at, dirty } }. */
const PENDING = EXT_STORAGE_KEYS.pending;
const SYNC_FETCH_MS = 3000;
const SYNC_PUT_MS = 10000;
export const SYNC_SAVE_FAILED = msg("서버에 저장하지 못해 이 브라우저에만 저장됨");
export const CONFIG_REQUIRED = msg("먼저 설정을 저장해야 켤 수 있습니다");
export const BOOT_INTERRUPTED = msg("시작이 끝나지 않아 껐습니다");
export const NEEDS_APPROVAL = msg("이 기기에서 아직 승인하지 않은 확장입니다. 권한을 확인한 뒤 직접 켜 주세요");
export const APPROVAL_HINT = msg("이 서버에서 켠 확장입니다. 권한을 확인한 뒤 이 기기에서 승인하세요.");
export const APPROVAL_UPDATE_HINT = msg("새 버전입니다. 변경 사항과 권한을 확인한 뒤 이 기기에서 다시 승인하세요.");
export const SYNC_LOAD_FAILED = msg("서버에서 설정을 불러오지 못해 이 브라우저에 저장된 설정을 사용합니다");

// Language packs must not disguise an approval, a shared switch or the destination of a secret.
protectI18nKeys([
  APPROVAL_HINT, APPROVAL_UPDATE_HINT, msg("이 기기에서 승인"), msg("이 서버에서 {name} 사용"),
  msg("이 기기에서 실행"), msg("서버 따르기"), msg("이 기기에서 중지"), msg("이 기기에서 중지됨"),
  msg("위 스위치는 같은 서버를 쓰는 모든 기기에 적용됩니다. 여기서 중지해도 다른 기기에는 영향이 없습니다."),
  msg("설정은 이 기기에만 저장됩니다."), msg("설정은 서버에 저장되어 같은 서버를 쓰는 기기와 공유됩니다."),
  msg("비밀 값도 서버에 저장됩니다."), msg("이 기기에만 저장: {fields}"),
]);

const readShortcuts = readExtensionShortcuts;

/** Per-extension caps (sdk.md and ui.md quote them). */
export const MAX_PANELS = 10;
export const MAX_STORAGE = 128_000;
export const MAX_COMPONENT_DATA = 256_000;

export class ExtensionHost {
  installed = $state<InstalledExtension[]>([]);
  commands = $state.raw<ExtensionCommand[]>([]);
  actions = $state.raw<ComposerAction[]>([]);
  statuses = $state<StatusItem[]>([]);
  navbar = $state.raw<NavbarItem[]>([]);
  shortcuts = $state.raw<ExtensionShortcut[]>([]);
  /** The user's own combos, by "<extension id>:<shortcut id>" ("" = unbound). Device-local, like the app's `pipaya.keys`. */
  private shortcutKeys = $state.raw<Record<string, string>>(readShortcuts());
  toolRenderers = $state.raw<ToolRenderer[]>([]);
  slots = $state.raw<SlotItem[]>([]);
  /** Trusted components (`ui-components`) of the active extensions, and the parts they replace. */
  mounted = $state.raw<MountedComponent[]>([]);
  private partOwners = $state.raw<Partial<Record<UIPart, string>>>({});
  private replacements = $state.raw<{ owner: string; part: UIPart; component: Component<any> }[]>([]);
  /** Every component of an active `ui-components` package by extension id and name (a settings field names one: `component`). */
  private componentSets = $state.raw<Record<string, Record<string, Component<any>>>>({});
  /** What each extension's code passed to `components.setData` (plain JSON, handed to its components as `data`). */
  componentData = $state.raw<Record<string, unknown>>({});
  private styleEls = new Map<string, HTMLStyleElement>();
  messageRenderers = $state.raw<MessageRenderer[]>([]);
  private composerFilters = new Map<string, ComposerFilter>();
  private labelSets = $state.raw<{ owner: string; labels: Record<string, SessionLabel> }[]>([]);
  /** Account readings each extension reported through `sdk.accountLimits.set` (the limit strip shows them beside the CLIs). */
  private limitSets = $state.raw<{ owner: string; accounts: LimitAccount[] }[]>([]);
  private mentionSets = $state.raw<{ owner: string; items: MentionItem[] }[]>([]);
  private headerRules = $state.raw<HeaderRule[]>([]);
  private serverSubscribed = new Set<string>();
  private sessionCalls = new Map<string, number[]>();
  private paneCalls = new Map<string, number[]>();
  private systemCalls = new Map<string, number[]>();
  private httpReader = new HttpReader();
  logs = $state<ExtensionLog[]>([]);
  panels = $state.raw<ExtensionPanel[]>([]);
  activePanel = $state<string | null>(null);
  panelOpen = $state(false);
  safeMode = $state(false);
  trustUpdates = $state<boolean>(readTrustUpdates());
  loadError = $state("");
  /** Stored entries this version cannot parse; written back unchanged by save(). */
  unreadable = $state<UnreadableExtension[]>([]);
  private adapter: HostAdapter | null = null;
  private runtimes = new Map<string, ExtensionRuntime>();
  private subscribed = new Set<string>();
  private pendingPanelOpens = new Map<string, string>();
  private themes = new Set<string>();
  private generations = new Map<string, number>();
  private initialized = false;
  private serverEpoch = 0;
  private booting = new Map<string, number>();
  /** Raw storage text of a corrupt list; backed up once before the first write over it. */
  private corruptRaw: string | null = null;
  /** The list as last reported to the server sync, so a change that leaves the packages alone does not trigger an upload. */
  private lastShared: string | null = null;
  private notificationTimes = new Map<string, number[]>();
  /** Non-blocking message shown while settings exist only in this browser. */
  syncNotice = $state("");
  /** Ids whose latest settings have not reached the server yet (retried on the next save). */
  private unsynced = new Set<string>();
  /** The time of a local edit and whether the server has it yet, per id. Survives a reload, so an offline edit still wins. */
  private pending!: PendingWrites;
  /** Per-id write times, so a second edit inside the same millisecond still counts as newer. */
  private clock = new WriteClock();
  /** Last settings payload read from the server, used to restore settings of a reinstalled id. */
  private remote: Record<string, unknown> = {};
  private puts = new Map<string, Promise<void>>();
  private configurations = new Map<string, ConfigurationManager>();
  private transport = new JsonTransport();
  private net = new NetClient();
  /** This extension's settings stay on this device only when its manifest says so; everything else lives on the server. */
  private keepsSettingsLocal(_id: string, pkg?: ExtensionPackage): boolean {
    return pkg?.manifest.settingsScope === "local";
  }
  /** Settings of this extension go to the server. */
  private sharesSettings(entry: InstalledExtension): boolean {
    return !this.keepsSettingsLocal(entry.package.manifest.id, entry.package);
  }
  /**
   * Earlier versions let the user keep an extension's settings on one device. The server owns them now: the old switches
   * are dropped, and the server's value (or, when it has none, what this device holds) is used from the next sync on.
   */
  private currentServerId(): string | null {
    return this.adapter?.serverId?.() ?? null;
  }
  /** Per-server key for `sdk.storage` so one server's extension cannot read or tamper with another server's stored state. */
  private storeKey(id: string): string {
    const srv = this.currentServerId();
    return srv ? `${STORE}${srv}:${id}` : `${STORE}${id}`;
  }
  /** Read `sdk.storage` for `id`, strictly scoped to the active server (`serverId`). */
  private readExtensionStoreRaw(id: string): string {
    return localStorage.getItem(this.storeKey(id)) ?? "{}";
  }
  /** Per-server key for `configuration-background` grant so authorizing on one server does not grant it on another. */
  private grantStorageKey(id: string): string {
    const srv = this.currentServerId();
    return srv ? `${CONFIGURATION_GRANT}${srv}:${id}` : `${CONFIGURATION_GRANT}${id}`;
  }
  private normalizeSettingOrigin(raw: unknown): string | null {
    if (typeof raw !== "string" || !raw.trim()) return null;
    try { return httpOrigin(raw); } catch { return raw.trim(); }
  }
  /** Fill declared defaults into persisted settings except `httpOrigin`, which must come from an explicit user save. */
  private applySafeDefaults(fields: readonly SettingField[], raw: unknown): Record<string, unknown> {
    const base = plain(raw);
    const result: Record<string, unknown> = base ? clone(base) : {};
    for (const field of fields) {
      if (field.key === "httpOrigin" || field.default === undefined) continue;
      const cur = Object.hasOwn(result, field.key) ? result[field.key] : undefined;
      if (cur === undefined || cur === null || (cur === "" && (field.type === "string" || field.type === "select"))) {
        result[field.key] = field.default;
      }
    }
    return result;
  }
  private dropLocalSwitches() {
    dropLegacyLocalSwitches(this.adapter?.serverId?.() ?? null);
  }
  /** Where this device's unconfirmed writes are kept (per server, like the settings themselves). */
  private pendingKey(): string {
    const id = this.adapter?.serverId?.() ?? null;
    return id ? `${PENDING}.${id}` : PENDING;
  }

  /** Storage key of the open server's list (the device-wide list when no server is open) */
  private listKey(): string {
    const id = this.adapter?.serverId?.() ?? null;
    return id ? `${KEY}.${id}` : KEY;
  }
  /** The open server's list as stored on this device. */
  private storedList(): string | null {
    return localStorage.getItem(this.listKey());
  }

  /** Parse the stored list into `installed` / `unreadable`. */
  private readList(text: string | null) {
    try {
      const raw: unknown = JSON.parse(text ?? "[]");
      if (!Array.isArray(raw) || raw.length > MAX_ENTRIES) throw new LocalizedError(t("잘못된 확장 목록"));
      for (const item of raw) {
        try {
          const entry = object(item);
          const pkg = parsePackage(entry.package);
          if (this.installed.some(e => e.package.manifest.id === pkg.manifest.id)) throw new LocalizedError(t("중복 확장 ID"));
          const id = pkg.manifest.id;
          const paused = this.devicePaused(id);
          if (typeof entry.serverEnabled === "boolean") this.wanted[id] = entry.serverEnabled;
          const localResume = typeof entry.serverEnabled !== "boolean" && (entry.localResume === true || (paused && entry.enabled === true));
          this.installed.push({ package: pkg, localResume: localResume || undefined, enabled: !paused && entry.serverEnabled !== false && entry.enabled === true, state: "disabled", configured: entry.configured !== false, settings: plain(entry.settings) ?? {} });
        } catch (e) { this.unreadable.push({ raw: item, ...identify(item), reason: e instanceof Error ? e.message : String(e) }); }
      }
    } catch (e) {
      this.loadError = t("확장 설정을 읽지 못했습니다: {error}", { error: e instanceof Error ? e.message : String(e) });
      this.corruptRaw = text;
    }
  }

  /**
   * The list used to have a device half (`pipaya.extensions.device.v1`): extensions that stayed on this device whichever
   * server was open. Every extension now belongs to the server, so those are folded into the open server's list once and
   * the old key is dropped. An entry this version cannot read is kept as unreadable, exactly as in the main list.
   */
  private migrateDeviceList() {
    let text: string | null = null;
    try { text = localStorage.getItem(LEGACY_DEVICE_KEY); } catch { return; }
    if (text === null) return;
    const before = this.installed.length;
    this.readList(text);
    try { localStorage.removeItem(LEGACY_DEVICE_KEY); } catch { /* the list is already read */ }
    if (this.installed.length !== before) { try { this.save(); } catch { /* ignore */ } }
  }

  /** Read the installed list and the recovery state. Called at launch and whenever the open server changes. */
  private partKey() {
    return `pipaya.uiProviders.${JSON.stringify(this.currentServerId())}`;
  }
  private loadList() {
    const saved = readStore<unknown>(this.partKey(), null);
    this.partOwners = saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
    let booting: string[] = [];
    try {
      this.safeMode = readSafeModeFlag();
      booting = this.bootingIds();
    } catch { /* treat as normal mode */ }
    this.readList(this.storedList());
    this.lastShared = JSON.stringify(this.packages() ?? null);
    this.migrateDeviceList();
    // Upgrading from a version without per-device approval: what was already switched on here keeps starting.
    const serverId = this.currentServerId();
    const running = this.installed.filter(e => e.enabled).map(e => e.package);
    // Only legacy lists predate approval. A synced idle list records server intent, never first-run consent.
    seedApprovals(running.filter(pkg => !Object.hasOwn(this.wanted, pkg.manifest.id) && !this.find(pkg.manifest.id).localResume), { serverId });
    syncApprovedPerms(running, { serverId });
    this.pending = new PendingWrites(localStorage, this.pendingKey());
    this.dropLocalSwitches();
    // Only the extensions whose start never finished are switched off; everything else starts normally.
    if (booting.length) {
      let changed = false;
      for (const e of this.installed) {
        if (!booting.includes(e.package.manifest.id)) continue;
        e.enabled = false; e.state = "disabled"; e.error = t(BOOT_INTERRUPTED); changed = true;
      }
      this.writeBooting([]);
      if (changed) { try { this.save(); } catch { /* ignore */ } }
    }
  }

  init(adapter: HostAdapter) {
    this.adapter = adapter;
    if (this.initialized) return;
    this.initialized = true;
    if (typeof window !== "undefined") window.addEventListener?.("storage", this.onDeviceChoice);
    if (typeof document !== "undefined") onLogoMount(() => this.checkLogoCover());
    this.loadList();
    void this.boot();
  }

  /** Read this server's settings, then start every extension that is switched on, one at a time. */
  private async boot() {
    if (!this.adapter) return;
    const epoch = this.serverEpoch;
    const connection = this.adapter.connection?.() ?? null;
    // An extension that is already running is left alone.
    const enabled = this.safeMode ? [] : this.installed.filter(e => e.enabled && e.state !== "active" && e.state !== "starting");
    if (!connection && !enabled.length) return;
    await (async () => {
      // The server is the source of truth for settings: read it before any extension starts.
      if (connection) await this.syncSettings(connection).catch(() => {});
      if (this.safeMode || this.serverEpoch !== epoch) return;
      // Start sequentially, so recovery and the UI remain responsive.
      for (const e of enabled) {
        if (this.safeMode || this.serverEpoch !== epoch || !e.enabled || e.state !== "disabled") continue;
        const id = e.package.manifest.id;
        const problem = this.configRequired(id) ? t(CONFIG_REQUIRED) : this.settingsProblem(id);
        if (problem) { e.enabled = false; e.state = "disabled"; e.error = problem; try { this.save(); } catch { /* ignore */ } continue; }
        // Switched on in the stored list, but not approved for auto-start here (e.g. came from the server or requires re-approval).
        const serverId = this.currentServerId();
        if (!isApproved(e.package, { serverId }) && !canAutoApproveUpdate(e.package, { serverId, trustInApp: this.trustUpdates })) { e.enabled = false; e.state = "disabled"; try { this.save(); } catch { /* ignore */ } continue; }
        await this.resume(id).catch(() => {});
      }
      if (this.serverEpoch !== epoch) return;
      // The server's on/off choices may have arrived before its settings did: follow them again now that both are here.
      if (this.receivedStates) this.followStates();
    })();
  }

  private bootingIds(): string[] {
    return readBootingIds();
  }
  private writeBooting(ids: string[]) {
    writeBootingIds(ids);
  }
  private markBooting(id: string) {
    const count = this.booting.get(id) ?? 0;
    this.booting.set(id, count + 1);
    const ids = this.bootingIds();
    if (!ids.includes(id)) this.writeBooting([...ids, id]);
  }
  private unmarkBooting(id: string) {
    const count = (this.booting.get(id) ?? 1) - 1;
    if (count > 0) { this.booting.set(id, count); return; }
    this.booting.delete(id);
    this.writeBooting(this.bootingIds().filter(other => other !== id));
  }

  /**
   * True when the server says this extension is on but its exact contents were never switched on on this device: it
   * waits for the user to turn it on here (which approves it) instead of starting by itself.
   */
  needsApproval(id: string): boolean {
    const entry = this.find(id);
    const serverId = this.currentServerId();
    return !this.devicePaused(id) && !entry.enabled && this.serverEnabled(id) && !isApproved(entry.package, { serverId }) && !canAutoApproveUpdate(entry.package, { serverId, trustInApp: this.trustUpdates });
  }
  approvalReason(id: string): "new" | "updated" | null {
    if (!this.needsApproval(id)) return null;
    return hasApproved(id, { serverId: this.currentServerId() }) ? "updated" : "new";
  }

  /** True while a newly installed package with a settings schema still waits for its first explicit save. */
  configRequired(id: string): boolean {
    const entry = this.find(id);
    return !!entry.package.manifest.settings && !entry.configured;
  }

  /** Reason the extension cannot be enabled because of its settings schema, or "" when it can. */
  settingsProblem(id: string): string {
    const fields = this.find(id).package.manifest.settings;
    if (!fields) return "";
    const { ok, errors } = resolveSettings(fields, this.find(id).settings);
    return ok ? "" : t("필수 설정을 확인하세요 — {detail}", { detail: describeSettingErrors(fields, errors) });
  }
  /** Settings as the extension sees them: schema-resolved when declared, otherwise the raw object. */
  effectiveSettings(id: string): Record<string, unknown> {
    const entry = this.find(id);
    const fields = entry.package.manifest.settings;
    if (!fields) return clone(entry.settings);
    return { ...resolveSettings(fields, entry.settings).values };
  }

  /** Read every extension's settings from the server (at start, and after a change another device made). */
  private async syncSettings(connection: Connection) {
    const epoch = this.serverEpoch;
    const api = new Api(connection);
    let remote: Record<string, StoredExtensionSettings>;
    try {
      const res = await within(SYNC_FETCH_MS, signal => api.extensionSettings(signal));
      if (!res || typeof res.settings !== "object" || !res.settings || Array.isArray(res.settings)) throw new LocalizedError(t("잘못된 응답"));
      remote = res.settings;
    } catch {
      if (this.serverEpoch === epoch) this.syncNotice = SYNC_LOAD_FAILED;
      return;
    }
    if (this.serverEpoch !== epoch) return;
    this.remote = {};
    for (const [id, stored] of Object.entries(remote)) if (stored && typeof stored === "object") this.remote[id] = clone(stored.value);
    let changed = false;
    for (const entry of this.installed) {
      const id = entry.package.manifest.id;
      if (!this.sharesSettings(entry)) continue;
      const stored = Object.hasOwn(remote, id) ? remote[id] : undefined;
      if (stored && stored.value && typeof stored.value === "object" && !Array.isArray(stored.value)) {
        if (this.adoptRemote(entry, stored)) changed = true;
      } else if (Object.keys(sharedSettings(entry.settings, entry.package.manifest.settings)).length) {
        void this.push(id); // the server has nothing for this id yet: give it this device's copy
      }
    }
    if (changed) { try { this.save(); } catch { /* cache only */ } }
    if (this.syncNotice === SYNC_LOAD_FAILED) this.syncNotice = "";
  }

  /**
   * Take the server's value for one extension unless this device holds a newer edit that has not been uploaded yet.
   * Returns whether anything changed.
   */
  private adoptRemote(entry: InstalledExtension, stored: StoredExtensionSettings): boolean {
    const id = entry.package.manifest.id;
    const pending = this.pending.get(id);
    if (pending?.dirty) {
      // An edit made here is still on its way: the server's copy is older, so keep ours and try again.
      if (pending.at > stored.updatedAt) { void this.push(id); return false; }
      // The server's value is newer (another device won): it replaces ours, and nothing is left to upload.
      this.pending.confirm(id, stored.updatedAt);
      this.unsynced.delete(id);
    }
    this.clock.see(id, stored.updatedAt);
    const { next, carried } = adoptServerValue(entry.package.manifest.settings, clone(stored.value), entry.settings);
    // a secret this device kept from an earlier version, which the server never got: it goes up once
    if (carried) { this.pending.mark(id, this.clock.next(id)); void this.push(id); }
    if (JSON.stringify(next) === JSON.stringify(entry.settings)) return false;
    entry.settings = next;
    // the server already holds this id's settings, so a fresh install is not gated on saving them again
    if (entry.package.manifest.settings && !entry.configured) entry.configured = true;
    return true;
  }

  /** Record that this device just changed an extension's settings: the edit is newer than anything the server holds. */
  private markEdited(id: string) {
    this.pending.mark(id, this.clock.next(id));
  }

  /** Best-effort PUT of the current settings; failures are surfaced via syncNotice and retried on the next save. */
  private push(id: string): Promise<void> {
    const epoch = this.serverEpoch;
    const connection = this.adapter?.connection?.() ?? null;
    if (!connection) return Promise.resolve();
    const run = async () => {
      if (this.serverEpoch !== epoch) return;
      const entry = this.installed.find(e => e.package.manifest.id === id);
      if (!entry || !this.sharesSettings(entry)) return;
      const at = this.pending.get(id)?.at ?? this.clock.next(id);
      const { shared } = splitSettings(entry.settings, entry.package.manifest.settings);
      try {
        const res = await within(SYNC_PUT_MS, signal => new Api(connection).saveExtensionSettings(id, clone(shared), at, this.adapter?.deviceId?.() ?? undefined, signal, writableKeys(entry.package.manifest.settings)));
        if (this.serverEpoch !== epoch) return;
        if (res && res.applied === false) {
          // Another device wrote a newer value while this one was offline: its value wins.
          this.pending.confirm(id, res.updatedAt);
          this.unsynced.delete(id);
          this.adoptRemote(entry, { value: res.value, updatedAt: res.updatedAt });
          try { this.save(); } catch { /* cache only */ }
        } else {
          this.pending.confirm(id, res?.updatedAt ?? at);
          this.remote[id] = clone(shared);
          this.unsynced.delete(id);
        }
        if (!this.unsynced.size && this.syncNotice === SYNC_SAVE_FAILED) this.syncNotice = "";
      } catch {
        if (this.serverEpoch === epoch) {
          this.unsynced.add(id); this.syncNotice = SYNC_SAVE_FAILED;
        }
      }
    };
    const next = (this.puts.get(id) ?? Promise.resolve()).then(run, run);
    this.puts.set(id, next);
    void next.finally(() => { if (this.puts.get(id) === next) this.puts.delete(id); });
    return next;
  }

  /**
   * `extension_settings_updated` from the event stream: another device saved or deleted this extension's settings.
   * Our own echo is skipped, and so is a change older than what this device already holds.
   */
  async onSettingsEvent(data: { id?: unknown; action?: unknown; updatedAt?: unknown; origin?: unknown }): Promise<void> {
    const id = typeof data.id === "string" ? data.id : "";
    const entry = this.installed.find(e => e.package.manifest.id === id);
    if (!entry || !this.sharesSettings(entry)) return;
    if (typeof data.origin === "string" && data.origin === (this.adapter?.deviceId?.() ?? undefined)) return;
    if (data.action === "deleted") {
      if (!Object.keys(sharedSettings(entry.settings, entry.package.manifest.settings)).length) return;
      const { local } = splitSettings(entry.settings, entry.package.manifest.settings);
      entry.settings = local;
      this.pending.forget(id); this.clock.forget(id);
      try { this.save(); } catch { /* cache only */ }
      return;
    }
    const epoch = this.serverEpoch;
    const connection = this.adapter?.connection?.() ?? null;
    if (!connection) return;
    // One id only: no need to refetch every extension's settings.
    try {
      const stored = await within(SYNC_FETCH_MS, signal => new Api(connection).extensionSetting(id, signal));
      if (this.serverEpoch !== epoch || !stored || typeof stored.value !== "object") return;
      const currentEntry = this.installed.find(e => e.package.manifest.id === id);
      if (!currentEntry || !this.sharesSettings(currentEntry)) return;
      if (typeof data.updatedAt === "number" && stored.updatedAt < data.updatedAt) return;
      if (this.adoptRemote(currentEntry, stored)) { try { this.save(); } catch { /* cache only */ } this.followStates(); }
    } catch { /* the next sync or save catches up */ }
  }

  private save() {
    if (this.corruptRaw !== null) {
      // Never lose the unreadable list: back it up once, before the first write over it.
      localStorage.setItem(CORRUPT, this.corruptRaw);
      this.corruptRaw = null;
    }
    localStorage.setItem(this.listKey(), JSON.stringify([
      ...this.installed.map(e => ({ package: e.package, enabled: e.enabled, serverEnabled: this.wanted[e.package.manifest.id], localResume: e.localResume, settings: e.settings, configured: e.configured })),
      ...this.unreadable.map(u => u.raw),
    ]));
    // Only a change to the list itself is worth telling the server about.
    const shared = JSON.stringify(this.packages() ?? null);
    if (shared === this.lastShared) return;
    this.lastShared = shared;
    if (!this.applyingRemote) this.adapter?.listChanged?.();
  }

  /* ---------- the list is per server ---------- */

  private applyingRemote = false;
  /** What the user chose per server extension (true = on). Shared with the server; a start that fails does not change it. */
  private wanted = $state<Record<string, boolean>>({});
  private receivedStates = false;
  private choiceRevision = $state(0);

  serverEnabled(id: string): boolean {
    const e = this.find(id);
    return this.wanted[id] ?? (!!e.localResume || e.enabled);
  }
  devicePaused(id: string): boolean {
    void this.choiceRevision;
    return devicePaused(localStorage, this.currentServerId(), id);
  }
  setDevicePaused(id: string, paused: boolean) {
    this.find(id);
    setDevicePaused(localStorage, this.currentServerId(), id, paused);
    this.applyDeviceChoice(id);
  }
  private onDeviceChoice = (event: StorageEvent) => {
    const entry = this.installed.find(e => event.key === pauseKey(this.currentServerId(), e.package.manifest.id));
    if (entry) this.applyDeviceChoice(entry.package.manifest.id);
  };
  private applyDeviceChoice(id: string) {
    this.choiceRevision++;
    const e = this.find(id);
    if (this.devicePaused(id)) {
      // Local teardown only: shared notification rules, packages, settings and approval survive.
      if (e.state === "active" && !Object.hasOwn(this.wanted, id)) e.localResume = true;
      if (e.enabled) this.stopLocal(id);
    } else if (e.localResume && !this.safeMode && !Object.hasOwn(this.wanted, id)) {
      // An old local switch is neither permission nor a new choice for other devices.
      void this.resume(id).catch(() => {});
    } else this.followStates(id);
  }

  /** On/off choices of this server's extensions, or undefined while none was ever made. */
  states(): Record<string, boolean> | undefined {
    const out: Record<string, boolean> = {};
    for (const e of this.installed) { const id = e.package.manifest.id; if (Object.hasOwn(this.wanted, id)) out[id] = this.wanted[id]!; }
    return Object.keys(out).length ? out : undefined;
  }
  private choose(id: string, on: boolean) {
    const e = this.installed.find(x => x.package.manifest.id === id);
    if (!e || this.wanted[id] === on) return;
    e.localResume = undefined;
    this.wanted[id] = on;
    try { this.save(); } catch { /* server intent cache only */ }
    if (!this.applyingRemote) this.adapter?.statesChanged?.();
  }
  /** Take the server's on/off choices: switch extensions on or off here to match. Failures stay on this device. */
  applyStates(value: unknown) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    this.receivedStates = true;
    this.wanted = {};
    for (const [id, on] of Object.entries(value)) if (typeof on === "boolean" && /^[a-z][a-z0-9.-]*$/.test(id)) this.wanted[id] = on;
    for (const e of this.installed) if (Object.hasOwn(this.wanted, e.package.manifest.id)) e.localResume = undefined;
    this.followStates();
    if (this.installed.length) { try { this.save(); } catch { /* server intent cache only */ } }
  }
  /** A shared switch is not permission to run code. Resuming one id must not retry any other extension. */
  private followStates(only?: string) {
    if (this.safeMode) return;
    this.applyingRemote = true;
    try {
      for (const e of [...this.installed]) {
        const id = e.package.manifest.id;
        if ((only && id !== only) || !Object.hasOwn(this.wanted, id) || this.devicePaused(id)) continue;
        if (this.wanted[id] && !e.enabled && e.state !== "starting") {
          if (!e.configured) { e.configured = true; try { this.save(); } catch { /* cache only */ } }
          const problem = this.settingsProblem(id);
          if (problem) { e.state = "disabled"; e.error = problem; continue; }
          // The server's "on" is not consent for code this device never ran: it waits for the user here (needsApproval).
          if (this.needsApproval(id)) continue;
          void this.resume(id).catch(() => {});
        } else if (!this.wanted[id] && e.enabled) this.disable(id);
      }
    } finally { this.applyingRemote = false; }
  }

  /** Installed packages in a stable order: what is shared with the other clients of this server. Activation and consent stay on the device. */
  packages(): unknown[] | undefined {
    if (localStorage.getItem(this.listKey()) === null && !this.installed.length) return undefined;
    return this.installed.map(e => clone(e.package)).sort((a, b) => (a.manifest.id < b.manifest.id ? -1 : 1));
  }

  /** Make this device's installed list match the server's: new packages arrive switched off, changed ones lose consent, removed ones go. */
  applyPackages(value: unknown) {
    if (!Array.isArray(value) || value.length > MAX_ENTRIES) return;
    const wanted = new Map<string, ExtensionPackage>();
    for (const item of value) { try { const pkg = parsePackage(item); wanted.set(pkg.manifest.id, pkg); } catch { /* a package this version cannot read stays out */ } }
    this.applyingRemote = true;
    try {
      for (const e of [...this.installed]) {
        const id = e.package.manifest.id;
        if (!wanted.has(id)) { try { this.remove(id, { keepSettings: true }); } catch { /* keep what is there */ } }
      }
      for (const [id, pkg] of wanted) {
        const old = this.installed.find(e => e.package.manifest.id === id);
        if (old && canonical(old.package) === canonical(pkg)) continue;
        try { this.install(pkg, { keepState: true }); } catch { /* over the limit: leave it out */ }
      }
    } finally { this.applyingRemote = false; }
    try { this.save(); } catch { /* cache only */ }
    this.followStates();
  }

  /** The open server changed: put that server's extensions in place of the previous one's. */
  async switchServer() {
    if (!this.initialized) return;
    this.serverEpoch++;
    this.puts.clear();
    this.booting.clear(); this.writeBooting([]);
    for (const e of this.installed) this.cleanup(e.package.manifest.id);
    this.installed = [];
    this.unreadable = [];
    this.remote = {}; this.wanted = {}; this.receivedStates = false; this.unsynced.clear(); this.clock = new WriteClock();
    this.pending = new PendingWrites(localStorage, this.pendingKey());
    this.dropLocalSwitches();
    this.loadError = ""; this.syncNotice = ""; this.corruptRaw = null; this.panelOpen = false; this.activePanel = null;
    this.loadList();
    this.applyThemes();
    await this.boot();
  }

  private keptMap(): Map<string, Record<string, unknown>> {
    return readKeptSettingsMap(localStorage, this.currentServerId());
  }
  private writeKept(map: Map<string, Record<string, unknown>>) {
    writeKeptSettingsMap(map, localStorage, this.currentServerId());
  }
  private keepLocal(id: string, settings: Record<string, unknown>) {
    const map = this.keptMap();
    map.delete(id); map.set(id, clone(settings));
    pruneKeptSettings(map, MAX_ENTRIES);
    this.writeKept(map);
  }
  private dropKept(id: string) {
    const map = this.keptMap();
    if (map.delete(id)) this.writeKept(map);
  }
  /** Delete the server copy (best effort), the local kept copy and the remote cache of an id. */
  private discardSettings(id: string, local = false) {
    this.dropKept(id); delete this.remote[id];
    const connection = this.adapter?.connection?.() ?? null;
    if (connection && !local) void within(SYNC_PUT_MS, signal => new Api(connection).deleteExtension(id, signal)).catch(() => {});
  }
  find(id: string) { const e = this.installed.find(e => e.package.manifest.id === id); if (!e) throw new LocalizedError(t("확장을 찾을 수 없습니다")); return e; }
  /**
   * True when `next` may replace the running same-id extension without asking for consent again:
   * the installed one is enabled, safe mode is off, and `next` requests no permission the installed version lacks.
   * Call this BEFORE `install`, which always drops activation.
   */
  canResume(next: ExtensionPackage): boolean {
    const old = this.installed.find(e => e.package.manifest.id === next.manifest.id);
    if (!old || old.state !== "active" || this.safeMode || this.devicePaused(next.manifest.id)) return false;
    if (!next.manifest.permissions.every(p => old.package.manifest.permissions.includes(p))) return false;
    if (!this.trustUpdates && next.manifest.permissions.some(p => IN_APP_PERMISSIONS.includes(p))) return false;
    return true;
  }
  install(input: unknown, opts?: { keepState?: boolean }) {
    const pkg = parsePackage(input);
    const id = pkg.manifest.id;
    const old = this.installed.find(e => e.package.manifest.id === id);
    // Every replacement stops the running instance. When `keepState` is set (an update that will resume or a remote sync),
    // `wanted[id]` is preserved so the server is not told to turn the extension off.
    const fields = pkg.manifest.settings;
    if (old) {
      if (this.devicePaused(id)) this.stopLocal(id);
      else if (opts?.keepState) this.stopEntry(id);
      else this.disable(id);
      old.package = pkg; old.error = undefined;
      if (fields) old.settings = this.applySafeDefaults(fields, old.settings);
    } else {
      const takeover = this.unreadable.findIndex(u => u.id === id);
      if (takeover < 0 && this.installed.length + this.unreadable.length >= MAX_ENTRIES) throw new LocalizedError(t("확장은 최대 50개까지 설치할 수 있습니다"));
      // A reinstalled id gets back what it had: the unreadable entry's own settings, else the server's, else the kept copy.
      const rawEntry = takeover >= 0 ? plain(this.unreadable[takeover]!.raw) : undefined;
      const stored = plain(rawEntry?.settings);
      const remote = !this.keepsSettingsLocal(id, pkg) && Object.hasOwn(this.remote, id) ? plain(this.remote[id]) : undefined;
      const kept = this.keptMap().get(id);
      const known = (stored && Object.keys(stored).length ? stored : undefined) ?? remote ?? kept;
      const fromLocalOnly = known !== undefined && known !== remote;
      const base: Record<string, unknown> = known ? clone(known) : {};
      const configured = !fields || (takeover >= 0 ? rawEntry?.configured !== false : known !== undefined);
      if (takeover >= 0) this.unreadable = this.unreadable.filter((_, i) => i !== takeover);
      this.installed.push({ package: pkg, enabled: false, state: "disabled", configured, settings: fields ? this.applySafeDefaults(fields, base) : base });
      this.dropKept(id);
      if (fromLocalOnly && Object.keys(base).length) void this.push(id); // the server does not have these yet
    }
    this.save();
    return id;
  }
  /**
   * Switch an extension on: the user's choice on this device, which also approves this exact package here (see
   * approvals.ts). Starts that happen by themselves (`boot`, `followStates`) go through `resume`, which needs that approval.
   */
  async enable(id: string) {
    if (this.safeMode) throw new LocalizedError(t("안전 모드를 먼저 해제하세요"));
    if (this.devicePaused(id)) {
      // The shared switch can still be edited. It grants no approval while this device is paused.
      this.checkSettings(id);
      this.choose(id, true);
      return;
    }
    const epoch = this.serverEpoch;
    const serverId = this.currentServerId();
    const pkg = this.find(id).package;
    const expectedDigest = canonical(pkg);
    await this.turnOn(id);
    if (this.serverEpoch !== epoch || this.currentServerId() !== serverId) return;
    const current = this.installed.find(e => e.package.manifest.id === id);
    if (!current || current.state !== "active" || this.devicePaused(id) || canonical(current.package) !== expectedDigest) return;
    this.choose(id, true);
    approve(pkg, { serverId });
  }
  /** Start what was switched on before, when this device approved these exact contents or allows this update. */
  private async resume(id: string) {
    const epoch = this.serverEpoch;
    const pkg = this.find(id).package;
    const expectedDigest = canonical(pkg);
    const serverId = this.currentServerId();
    const approved = isApproved(pkg, { serverId });
    if (!approved && !canAutoApproveUpdate(pkg, { serverId, trustInApp: this.trustUpdates })) throw new LocalizedError(t(NEEDS_APPROVAL));
    await this.turnOn(id);
    if (!approved && this.serverEpoch === epoch && this.currentServerId() === serverId) {
      const current = this.installed.find(e => e.package.manifest.id === id);
      if (current?.state === "active" && !this.devicePaused(id) && canonical(current.package) === expectedDigest) approve(pkg, { serverId });
    }
  }
  private checkSettings(id: string) {
    if (this.configRequired(id)) throw new LocalizedError(t(CONFIG_REQUIRED));
    const problem = this.settingsProblem(id);
    if (problem) throw new Error(problem);
  }
  private async turnOn(id: string) {
    if (!this.adapter) throw new LocalizedError(t("확장 호스트가 준비되지 않았습니다"));
    if (this.safeMode) throw new LocalizedError(t("안전 모드를 먼저 해제하세요"));
    const epoch = this.serverEpoch;
    this.checkSettings(id);
    // Only this id is marked while it starts; a page reload in the middle disables just this extension.
    this.markBooting(id);
    try { await this.start(id); } finally { if (this.serverEpoch === epoch) this.unmarkBooting(id); }
  }
  private async start(id: string) {
    if (this.safeMode || this.devicePaused(id)) throw new LocalizedError(t("꺼진 확장입니다"));
    const entry = this.find(id);
    this.cleanup(id);
    const generation = (this.generations.get(id) ?? 0) + 1;
    this.generations.set(id, generation);
    entry.enabled = true; entry.state = "starting"; entry.error = undefined;
    const pkg = entry.package;
    const current = () => this.generations.get(id) === generation && entry.enabled;
    try {
      this.installLocales(id, pkg);
      for (const c of pkg.commands ?? []) this.registerCommand(id, c.name, c.description, "[input]", async arg => { if (!current()) throw new LocalizedError(t("꺼진 확장입니다")); this.adapter!.prefill(c.template.split("{{args}}").join(arg)); });
      if (pkg.code) {
        const runtime: ExtensionRuntime = new ExtensionRuntime({
          request: (method, args) => { if (!current()) throw new LocalizedError(t("꺼진 확장입니다")); return this.request(id, method, args, runtime); },
          failed: error => { if (current()) this.failure(id, error); },
        });
        this.runtimes.set(id, runtime);
        await runtime.start(pkg);
      }
      if (!current()) return;
      await this.installUi(id, pkg, current);
      if (!current()) return;
      entry.state = "active";
      const openId = this.pendingPanelOpens.get(id);
      this.pendingPanelOpens.delete(id);
      if (openId && !this.panelOpen && this.panels.some(p => p.owner === id && p.id === openId)) {
        this.activePanel = `${id}:${openId}`; this.panelOpen = true;
      }
      this.applyThemes();
      // Full storage must not stop an extension that is running; only its state is not remembered.
      try { this.save(); } catch (e) { this.log(id, e instanceof Error ? e.message : String(e)); }
      this.log(id, t("켜짐"));
    } catch (e) {
      if (current()) this.failure(id, e instanceof Error ? e.message : String(e));
      throw e;
    }
  }
  /**
   * Styles and trusted components of a package. Both run in the app itself, so they only start for an enabled extension
   * (the user consented on this device) and never in safe mode. The compiler is loaded on demand.
   */
  private async installUi(id: string, pkg: ExtensionPackage, current: () => boolean) {
    if (pkg.styles && pkg.manifest.permissions.includes("ui-style") && typeof document !== "undefined") {
      const el = document.createElement("style");
      el.dataset.extension = id; el.textContent = inlineAssets(pkg.styles, pkg.assets);
      document.head.append(el); this.styleEls.set(id, el);
      // Raised above the app's rules and kept off the pipaya logo. An engine that cannot edit the rules gets no sheet at all:
      // unguarded, it could reach the logo.
      try { prepareSheet(el.sheet); } catch { el.remove(); this.styleEls.delete(id); this.log(id, t("이 브라우저에서는 확장 스타일을 적용할 수 없습니다")); }
      repaintLogos();
      this.checkLogoCover();
    }
    if (!pkg.components || !pkg.manifest.permissions.includes("ui-components")) return;
    const [{ loadComponents }, { kit }] = await Promise.all([import("./components"), import("./kit")]);
    if (!current()) return;
    const loaded = loadComponents(pkg, kit(id, () => this.componentData[id] ?? null, () => this.effectiveSettings(id), pkg.assets ?? {},
      (spec, handlers) => current() ? this.registerComponentShortcut(id, spec, handlers) : () => {}, (owner, sid) => this.currentShortcutCombo(owner, sid)));
    this.mounted = [...this.mounted, ...(pkg.mounts ?? []).map((m, i) => ({ owner: id, slot: m.slot, order: m.order ?? 0, key: `${id}:${i}`, component: loaded[m.component]! }))];
    this.replacements = [...this.replacements, ...Object.entries(pkg.replaces ?? {}).map(([part, name]) => ({ owner: id, part: part as UIPart, component: loaded[name]! }))];
    this.componentSets = { ...this.componentSets, [id]: loaded };
  }
  /** Components mounted in a slot, by order then install order. Only active extensions count; safe mode shows none. */
  mountsIn(slot: UISlot, owners?: readonly string[]): MountedComponent[] {
    const all = this.mountsBySlot.get(slot) ?? NONE;
    // The slots of an extension's own page are not open to everyone: only the extension(s) whose page it is.
    if (OWNED_PAGE_NAMES.has(slot)) return owners ? all.filter(m => owners.includes(m.owner)) : NONE;
    return all;
  }
  /**
   * A component of an active extension by name, for a settings field that names one (`component`). Only the extensions in
   * `owners` are asked (the one whose page it is), none in safe mode, none when the extension is off.
   */
  fieldComponent(owners: readonly string[], name: string): { owner: string; component: Component<any> } | undefined {
    for (const owner of owners) {
      const component = this.activeOwner(owner) && Object.hasOwn(this.componentSets[owner] ?? {}, name) ? this.componentSets[owner]![name] : undefined;
      if (component) return { owner, component };
    }
    return undefined;
  }
  /** Ids of the extensions that are running now (none in safe mode). Read by every slot, label and renderer lookup. */
  private activeIds = $derived(new Set(this.safeMode ? [] : this.installed.filter(e => e.state === "active").map(e => e.package.manifest.id)));
  /** Mounts grouped by slot and sorted once, instead of filtering the whole list for every message on screen. */
  private mountsBySlot = $derived.by(() => {
    const out = new Map<UISlot, MountedComponent[]>();
    for (const m of this.mounted) if (this.activeIds.has(m.owner)) { const list = out.get(m.slot); if (list) list.push(m); else out.set(m.slot, [m]); }
    for (const list of out.values()) list.sort((a, b) => a.order - b.order);
    return out;
  });
  /** Device-local choices never grant permission or enable an extension. A stopped provider falls back to the app. */
  partChoices(owner: string) {
    const parts = this.replacements.filter(r => r.owner === owner && this.activeOwner(owner) && !LOGO_PARTS.has(r.part) && !OWNED_PAGE_NAMES.has(r.part));
    return parts.map(({ part }) => ({
      part,
      candidates: this.replacements.filter(r => r.part === part && this.activeOwner(r.owner)).map(r => r.owner),
      selected: this.replacementFor(part)?.owner ?? "",
    }));
  }
  choosePart(part: UIPart, provider: string) {
    if (LOGO_PARTS.has(part) || OWNED_PAGE_NAMES.has(part) || !this.replacements.some(r => r.part === part && (!provider || r.owner === provider) && this.activeOwner(r.owner))) return;
    this.partOwners = { ...this.partOwners, [part]: provider };
    writeStore(this.partKey(), this.partOwners);
  }
  /** An unambiguous extension can replace a part; conflicts stay with the app until the user chooses. */
  replacementFor(part: UIPart, owners?: readonly string[]): { owner: string; component: Component<any> } | undefined {
    // The part that draws an extension's own settings is only for the extension whose page it is; nobody else can replace it.
    if (OWNED_PAGE_NAMES.has(part) && !owners) return undefined;
    // The logo is the app's own: nobody replaces it.
    if (LOGO_PARTS.has(part)) return undefined;
    const available = this.replacements.filter(r => r.part === part && (!owners || owners.includes(r.owner)) && this.activeOwner(r.owner));
    if (OWNED_PAGE_NAMES.has(part)) return available[0];
    const selected = this.partOwners[part];
    if (selected !== undefined) return available.find(r => r.owner === selected);
    return available.length === 1 ? available[0] : undefined;
  }
  private failure(id: string, error: string) {
    this.revokeNotifications(id);
    const entry = this.find(id);
    entry.enabled = false; entry.state = "error"; entry.error = error.slice(0, 500);
    this.cleanup(id); this.applyThemes();
    try { this.save(); } catch { /* still tear down on persistence failure */ }
    this.log(id, error); this.adapter?.notify(t("확장 중지: {name} · {error}", { name: manifestName(entry.package.manifest), error: error.slice(0, 120) }));
  }
  /**
   * Language packs of an extension: usable at once on this device, and published to the server so every other client
   * gets them too. Publishing is best effort (offline, or a server from before language packs) and never blocks start.
   */
  private installLocales(id: string, pkg: ExtensionPackage) {
    if (!pkg.locales?.length || !pkg.manifest.permissions.includes("locales")) return;
    for (const pack of pkg.locales) addLocalPack(id, pack);
    const connection = this.adapter?.connection?.() ?? null;
    if (!connection) return;
    const api = new Api(connection);
    for (const pack of pkg.locales) {
      void within(SYNC_PUT_MS, signal => api.saveLocale(pack.tag, { name: pack.name, messages: pack.messages, owner: id }, signal))
        .catch(() => this.log(id, t("언어팩 {tag}을(를) 서버에 올리지 못했습니다", { tag: pack.tag })));
    }
  }
  private cleanup(id: string) {
    removeLocalPacks(id);
    this.generations.set(id, (this.generations.get(id) ?? 0) + 1);
    this.runtimes.get(id)?.stop(); this.runtimes.delete(id);
    this.httpReader.cleanup(id);
    this.configurations.get(id)?.cleanup(); this.configurations.delete(id);
    this.transport.cleanup(id);
    this.net.cleanup(id);
    this.navbar = this.navbar.filter(item => item.owner !== id);
    this.pendingPanelOpens.delete(id);
    this.adapter?.cancelDialogs?.(id);
    this.subscribed.delete(id); this.notificationTimes.delete(id);
    this.serverSubscribed.delete(id); this.sessionCalls.delete(id); this.paneCalls.delete(id); this.systemCalls.delete(id);
    if (this.holding?.owner === id) {
      // A sandboxed extension is stopped above and cannot hear it; a component is still here and ends its hold.
      const held = this.holding; this.holding = null;
      if (held.source === "component") void held.run({ phase: "up", reason: "removed" }).catch(() => {});
    }
    this.shortcuts = this.shortcuts.filter(s => s.owner !== id);
    this.toolRenderers = this.toolRenderers.filter(r => r.owner !== id);
    this.slots = this.slots.filter(s => s.owner !== id);
    if (this.styleEls.has(id)) { this.styleEls.get(id)!.remove(); this.styleEls.delete(id); repaintLogos(); }
    this.mounted = this.mounted.filter(m => m.owner !== id);
    this.replacements = this.replacements.filter(r => r.owner !== id);
    if (Object.hasOwn(this.componentSets, id)) { const { [id]: _gone, ...rest } = this.componentSets; this.componentSets = rest; }
    if (Object.hasOwn(this.componentData, id)) { const { [id]: _drop, ...rest } = this.componentData; this.componentData = rest; }
    this.messageRenderers = this.messageRenderers.filter(r => r.owner !== id);
    this.composerFilters.delete(id);
    this.labelSets = this.labelSets.filter(x => x.owner !== id);
    this.limitSets = this.limitSets.filter(x => x.owner !== id);
    this.mentionSets = this.mentionSets.filter(x => x.owner !== id);
    this.headerRules = this.headerRules.filter(x => x.owner !== id);
    this.commands = this.commands.filter(c => c.owner !== id);
    this.actions = this.actions.filter(c => c.owner !== id);
    this.statuses = this.statuses.filter(c => c.owner !== id);
    this.panels = this.panels.filter(p => p.owner !== id);
    if (this.activePanel?.startsWith(id + ":")) { this.activePanel = null; this.panelOpen = false; }
  }
  private revokeNotifications(id: string) {
    if (!this.find(id).package.manifest.permissions.includes("system-notifications")) return;
    void this.adapter?.systemNotifications?.revoke(id).catch(() => this.adapter?.notify(t("서버 알림 규칙을 해제하지 못했습니다. 서버에 연결한 뒤 확장을 다시 끄세요.")));
  }
  private stopLocal(id: string) {
    const e = this.find(id); e.enabled = false; e.state = "disabled"; e.error = undefined;
    this.cleanup(id); this.applyThemes(); this.save();
  }
  private stopEntry(id: string) {
    this.revokeNotifications(id);
    this.stopLocal(id);
  }
  disable(id: string) {
    this.stopEntry(id);
    this.choose(id, false);
  }
  /** Removes the package, its private storage and stops it. `keepSettings` decides what happens to the settings. */
  remove(id: string, opts: { keepSettings: boolean }) {
    const dropShortcutKeys = () => {
      const prefix = `${id}:`;
      const rest = Object.fromEntries(Object.entries(this.shortcutKeys).filter(([k]) => !k.startsWith(prefix)));
      this.shortcutKeys = rest;
      writeStore(SHORTCUT_KEYS, rest);
    };
    const keep = opts?.keepSettings !== false;
    const removed = this.find(id);
    const settings = removed.settings;
    this.unpublishLocales(removed.package);
    this.disable(id); this.installed = this.installed.filter(e => e.package.manifest.id !== id);
    revokeApproval(id, { serverId: this.currentServerId() });
    if (Object.hasOwn(this.wanted, id)) { delete this.wanted[id]; if (!this.applyingRemote) this.adapter?.statesChanged?.(); }
    localStorage.removeItem(this.storeKey(id)); localStorage.removeItem(STORE + id);
    localStorage.removeItem(this.grantStorageKey(id)); localStorage.removeItem(CONFIGURATION_GRANT + id);
    this.save();
    if (keep) {
      // Offline fallback; an unsynced local value is newer than the cached server copy.
      if (this.unsynced.has(id)) delete this.remote[id];
      if (removed.configured) this.keepLocal(id, settings);
    } else { this.discardSettings(id, !this.sharesSettings(removed)); dropShortcutKeys(); }
    this.unsynced.delete(id); this.pending.forget(id); this.clock.forget(id);
  }
  /** Removing an extension takes down the language packs it published (only its own; best effort). */
  private unpublishLocales(pkg: ExtensionPackage) {
    const connection = this.adapter?.connection?.() ?? null;
    if (!connection || !pkg.locales?.length) return;
    const api = new Api(connection);
    for (const pack of pkg.locales) void within(SYNC_PUT_MS, signal => api.deleteLocale(pack.tag, pkg.manifest.id, signal)).catch(() => {});
  }
  /** Deletes a stored entry this version cannot read (see `unreadable`). */
  removeUnreadable(index: number, opts: { keepSettings: boolean }) {
    const item = this.unreadable[index];
    if (!item) throw new LocalizedError(t("확장을 찾을 수 없습니다"));
    const settings = plain(plain(item.raw)?.settings);
    this.unreadable = this.unreadable.filter((_, i) => i !== index);
    this.save();
    const id = item.id;
    if (!id || this.installed.some(e => e.package.manifest.id === id)) return;
    revokeApproval(id, { serverId: this.currentServerId() });
    try {
      localStorage.removeItem(this.storeKey(id)); localStorage.removeItem(STORE + id);
      localStorage.removeItem(this.grantStorageKey(id)); localStorage.removeItem(CONFIGURATION_GRANT + id);
    } catch { /* ignore */ }
    if (opts?.keepSettings !== false) { if (settings && Object.keys(settings).length) this.keepLocal(id, settings); }
    else this.discardSettings(id);
  }
  setTrustUpdates(on: boolean) {
    writeTrustUpdates(on);
    this.trustUpdates = on;
    if (on && !this.safeMode) this.followStates();
  }
  setSafeMode(on: boolean) {
    // Persist the recovery switch before doing anything else.
    writeSafeModeFlag(on); this.safeMode = on;
    for (const e of this.installed) {
      this.revokeNotifications(e.package.manifest.id);
      this.cleanup(e.package.manifest.id); e.state = "disabled"; e.enabled = false; e.localResume = undefined;
    }
    this.applyThemes(); this.save();
    // Leaving safe mode intentionally requires explicit reactivation, even after restart.
  }
  stop() {
    if (typeof window !== "undefined") window.removeEventListener?.("storage", this.onDeviceChoice);
    // A deliberate teardown (e.g. HMR) is not a crash: do not leave in-flight start markers behind.
    this.booting.clear(); this.writeBooting([]);
    for (const e of this.installed) this.cleanup(e.package.manifest.id);
  }
  /** Validates and stores settings locally at once, then mirrors them to the server (never rejects). */
  setSettings(id: string, input: unknown): Promise<void> {
    const settings = object(input);
    if (JSON.stringify(settings).length > 16000) throw new LocalizedError(t("설정은 최대 16KB입니다"));
    const entry = this.find(id);
    let next: Record<string, unknown> = clone(settings);
    const fields = entry.package.manifest.settings;
    if (fields) {
      const { values, errors, ok } = resolveSettings(fields, next);
      if (!ok) throw new LocalizedError(t("설정이 올바르지 않습니다 — {detail}", { detail: describeSettingErrors(fields, errors) }));
      next = keepUnowned(fields, entry.settings, { ...values });
    }
    entry.settings = next; entry.configured = true; this.save();
    // The time of this edit travels with the write, so a device that was offline cannot overwrite a newer value.
    this.pending.mark(id, this.clock.next(id));
    // A successful save also retries earlier saves that never reached the server.
    const pending = [id, ...[...this.unsynced].filter(other => other !== id && this.installed.some(e => e.package.manifest.id === other))];
    return Promise.all(pending.map(other => this.push(other))).then(() => {});
  }
  /**
   * An extension stylesheet must not lay anything over the pipaya logo (an element moved or a pseudo element placed on
   * top of it; the rest is kept out by `prepareSheet`). Compared with the same page without that sheet, so the app's own
   * layers (an open dialog, a menu) never count. Checked when a sheet starts and whenever a logo appears; an extension
   * that covers the logo is stopped like one that failed.
   */
  private checkLogoCover() {
    if (!this.styleEls.size || typeof document === "undefined") return;
    for (const [id, el] of [...this.styleEls]) {
      const sheet = el.sheet;
      if (!sheet) continue;
      const withSheet = coveredPoints();
      if (!withSheet.size) return; // nothing over any logo, with every sheet on
      sheet.disabled = true;
      const without = coveredPoints();
      sheet.disabled = false;
      if ([...withSheet].some(p => !without.has(p))) this.failure(id, t("pipaya 로고를 가리는 스타일이라 껐습니다"));
    }
  }
  applyThemes() {
    if (typeof document === "undefined") return;
    for (const key of this.themes) document.documentElement.style.removeProperty(key);
    this.themes.clear();
    if (this.safeMode) { repaintLogos(); return; }
    for (const e of this.installed) if (e.state === "active") {
      const tokens = this.adapter?.dark() ? e.package.theme?.dark : e.package.theme?.light;
      for (const [key, value] of Object.entries(tokens ?? {})) { document.documentElement.style.setProperty(key, value); this.themes.add(key); }
    }
    repaintLogos(); // the logo's colours follow what is behind it
  }
  log(owner: string, text: string) { this.logs = [...this.logs.slice(-99), { owner, text: text.slice(0, 1000), at: Date.now() }]; }
  private require(id: string, permission: Permission) {
    if (!this.find(id).package.manifest.permissions.includes(permission)) throw new LocalizedError(t("권한 없음: {permission}", { permission }));
  }
  private registerCommand(owner: string, name: string, desc: string, args: string | undefined, run: (arg: string) => Promise<void>) {
    name = localId(name);
    if (this.adapter!.reservedCommands().includes(name) || this.commands.some(c => c.name === name)) throw new LocalizedError(t("명령 이름 충돌: /{name}", { name }));
    if (this.commands.filter(c => c.owner === owner).length >= 20) throw new LocalizedError(t("명령은 확장당 최대 20개입니다"));
    this.commands = [...this.commands, { owner, name, desc, args, run }];
  }
  /** Show/hide a docked or floating panel, fold/unfold a composer or sidebar one (the user's buttons and `ui.open/close`). */
  setPanelOpen(owner: string, id: string, open: boolean) {
    const index = this.panels.findIndex(p => p.owner === owner && p.id === id && (p.placement ?? "panel") !== "panel");
    if (index < 0) throw new LocalizedError(t("패널을 찾을 수 없습니다"));
    if (this.panels[index]!.open === open) return;
    this.panels = this.panels.map((p, i) => i === index ? { ...p, open } : p);
  }
  openPanel(owner: string, id: string) {
    const panel = this.panels.find(p => p.owner === owner && p.id === id && (p.placement ?? "panel") === "panel");
    if (!panel || this.find(owner).state !== "active") throw new LocalizedError(t("활성 패널을 찾을 수 없습니다"));
    this.activePanel = `${owner}:${id}`; this.panelOpen = true;
  }
  closePanel() { this.panelOpen = false; }
  /** The four operations of a configuration transfer. `id` is the extension asking (left out of it); "" for the user. */
  private configIO(id: string): {
    serverId(): string | null; capture(): ConfigurationDocument; backup(): unknown; apply(document: ConfigurationDocument): void; restore(value: unknown): void;
  } {
    const adapter = this.adapter?.configuration;
    if (!adapter) throw new LocalizedError(t("이 클라이언트는 설정 내보내기를 지원하지 않습니다"));
    return {
      serverId: () => this.currentServerId(),
      capture: () => ({ schemaVersion: 1 as const, ...withoutKeybindings(adapter.capture(), id !== ""), extensions: this.installed.filter(e => e.package.manifest.id !== id).map(e => ({ package: clone(e.package), enabled: this.serverEnabled(e.package.manifest.id), settings: publicSettings(e.settings, e.package.manifest.settings ?? []) })) }),
      backup: () => ({ serverId: this.currentServerId(), app: adapter.backup(), entries: clone(this.installed.filter(e => e.package.manifest.id !== id).map(e => ({ package: e.package, enabled: e.enabled, settings: e.settings, configured: e.configured }))), unreadable: clone(this.unreadable) }),
      apply: document => {
        const newCount = document.extensions.filter(e => !this.installed.some(old => old.package.manifest.id === e.package.manifest.id) && !this.unreadable.some(old => old.id === e.package.manifest.id)).length;
        if (this.installed.length + this.unreadable.length + newCount > MAX_ENTRIES) throw new LocalizedError(t("확장 최대 50개 한도를 초과합니다"));
        for (const entry of document.extensions) {
          const target = this.install(entry.package);
          const installed = this.find(target);
          const prevOrigin = this.normalizeSettingOrigin(installed.settings.httpOrigin);
          // Preserve local secrets / schema-less values unless `httpOrigin` changed, in which case `httpToken` must be re-entered.
          const merged: Record<string, unknown> = { ...installed.settings, ...clone(entry.settings) };
          if (this.normalizeSettingOrigin(merged.httpOrigin) !== prevOrigin) delete merged.httpToken;
          installed.settings = merged;
          installed.configured = false;
          this.markEdited(target);
        }
        this.save(); adapter.apply(document);
        this.syncNotice = msg("가져온 설정을 서버에 저장했습니다");
      },
      restore: value => {
        const raw = object(value);
        if (Object.hasOwn(raw, "serverId") && raw.serverId !== this.currentServerId()) throw new LocalizedError(t("잘못된 로컬 백업"));
        if (!Array.isArray(raw.entries) || !Array.isArray(raw.unreadable)) throw new LocalizedError(t("잘못된 로컬 백업"));
        const entries = raw.entries.map(item => { const e = object(item); return { package: parsePackage(e.package), enabled: false, state: "disabled" as const, settings: clone(object(e.settings)), configured: e.configured !== false }; });
        const kept = this.installed.filter(e => e.package.manifest.id === id);
        if (entries.some(e => e.package.manifest.id === id) || entries.length + raw.unreadable.length + kept.length > MAX_ENTRIES) throw new LocalizedError(t("잘못된 로컬 백업"));
        for (const e of this.installed) if (e.package.manifest.id !== id) this.cleanup(e.package.manifest.id);
        this.installed = [...this.installed.filter(e => e.package.manifest.id === id), ...entries];
        this.unreadable = clone(raw.unreadable) as UnreadableExtension[];
        this.save(); this.applyThemes(); adapter.restore(raw.app);
      },
    };
  }
  private configuration(id: string): ConfigurationManager {
    const existing = this.configurations.get(id);
    if (existing) return existing;
    const adapter = this.adapter?.configuration;
    if (!adapter) throw new LocalizedError(t("이 클라이언트는 설정 내보내기를 지원하지 않습니다"));
    const approvalKey = () => this.grantKey(id);
    let approvedKey = "";
    const client = new ConfigurationManager({
      ...this.configIO(id),
      authorize: () => { if (approvedKey !== approvalKey()) throw new LocalizedError(t("설정이 변경되어 다시 승인이 필요합니다")); localStorage.setItem(this.grantStorageKey(id), approvedKey); },
      confirm: async message => {
        approvedKey = approvalKey();
        const approved = await adapter.confirm(`[${manifestName(this.find(id).package.manifest)}]\n${message}`, id);
        if (this.configurations.get(id) !== client || !this.find(id).enabled) return false;
        return approved;
      },
    });
    this.configurations.set(id, client); return client;
  }
  private grantKey(id: string): string { return sha256(canonical({ serverId: this.currentServerId(), package: this.find(id).package, settings: this.effectiveSettings(id) })); }
  private granted(id: string): boolean { return localStorage.getItem(this.grantStorageKey(id)) === this.grantKey(id); }
  private requireGrant(id: string) { this.require(id, "configuration-background"); if (!this.granted(id)) throw new LocalizedError(t("자동 설정 접근 승인이 필요합니다")); }
  /** Settings-only background apply; new code/activation always needs explicit consent. */
  private applyBackground(id: string, input: unknown, expected: unknown) {
    this.requireGrant(id);
    const document = parseConfiguration(input, id), io = this.configIO(id), before = parseConfiguration(io.capture(), id);
    if (typeof expected !== "string" || configurationFingerprint(before) !== expected) throw new LocalizedError(t("로컬 설정 충돌: 다시 읽으세요"));
    const packages = (doc: ConfigurationDocument) => canonical(doc.extensions.map(e => ({ package: e.package, enabled: e.enabled })).sort((a,b) => a.package.manifest.id.localeCompare(b.package.manifest.id)));
    if (packages(document) !== packages(before)) throw new LocalizedError(t("확장 코드·설치·활성 상태 변경은 수동 가져오기로 승인해야 합니다"));
    for (const entry of document.extensions) {
      const installed = this.find(entry.package.manifest.id);
      if (installed.settings.httpToken && this.normalizeSettingOrigin(entry.settings.httpOrigin) !== this.normalizeSettingOrigin(installed.settings.httpOrigin)) {
        throw new LocalizedError(t("인증 토큰이 설정된 확장의 httpOrigin 변경은 수동 가져오기로 승인해야 합니다"));
      }
    }
    applyWithBackup({ ...io, apply: doc => {
      for (const entry of doc.extensions) {
        const installed = this.find(entry.package.manifest.id);
        if (canonical(publicSettings(installed.settings, installed.package.manifest.settings ?? [])) !== canonical(entry.settings)) {
          const settings = { ...installed.settings };
          for (const key of Object.keys(publicSettings(settings, installed.package.manifest.settings ?? []))) delete settings[key];
          installed.settings = { ...settings, ...clone(entry.settings) }; this.markEdited(installed.package.manifest.id);
        }
      }
      this.save(); const app = this.adapter!.configuration!; (app.applyBackground ?? app.apply)(doc);
    } }, document);
    const applied = parseConfiguration(io.capture(), id), fingerprint = configurationFingerprint(applied);
    for (const e of applied.extensions) {
      const old = before.extensions.find(b => b.package.manifest.id === e.package.manifest.id)!;
      const target = e.package.manifest.id;
      if (this.find(target).state === "active" && canonical(old.settings) !== canonical(e.settings)) void this.start(target).catch(() => {});
    }
    return { document: applied, fingerprint };
  }
  /* ---------- settings transfer driven by the user (the same engine as the SDK, with no extension in between) ---------- */

  /** The settings as a document, limited to the parts the user ticked. */
  exportConfiguration(parts: { servers: boolean; preferences: boolean; keybindings?: boolean }): ConfigurationDocument {
    const doc = this.configIO("").capture();
    // Extensions belong to the server: a device that connects to it gets them from there, so they are left out of the file.
    const { keybindings, ...rest } = doc;
    return parseConfiguration({
      ...rest,
      servers: parts.servers ? doc.servers : [],
      extensions: [],
      preferences: parts.preferences ? doc.preferences : {},
      ...(parts.keybindings !== false && keybindings ? { keybindings } : {}),
    });
  }
  /** What importing `doc` would change, without changing anything. */
  planImport(doc: ConfigurationDocument): ConfigurationPlan {
    const app = this.adapter?.configuration?.capture();
    if (!app) throw new LocalizedError(t("이 클라이언트는 설정 가져오기를 지원하지 않습니다"));
    return planConfiguration(doc, {
      servers: app.servers.map(s => ({ name: s.name, baseUrl: normalizeUrl(s.baseUrl) })),
      extensions: this.installed.map(e => ({ id: e.package.manifest.id, name: e.package.manifest.name, version: e.package.manifest.version })),
      unreadable: this.unreadable,
      preferences: app.preferences,
      keybindings: app.keybindings,
    });
  }
  /** Back up, then apply. Extensions come in disabled; a failure puts everything back. */
  importConfiguration(doc: ConfigurationDocument) { applyWithBackup(this.configIO(""), parseConfiguration(doc)); }
  /** Back to the state saved before the last import. */
  restoreConfiguration() { restoreBackup(this.configIO("")); }

  private request(id: string, method: string, args: unknown[], runtime: ExtensionRuntime): unknown {
    const execute = (token: string, arg: unknown = ""): Promise<unknown> => runtime.execute(token, arg);
    switch (method) {
      case "configuration.authorize": {
        this.require(id, "configuration-background"); if (args.length) throw new LocalizedError(t("인자를 받지 않습니다"));
        return this.configuration(id).start("authorize", id);
      }
      case "configuration.revoke": {
        this.require(id, "configuration-background"); if (args.length) throw new LocalizedError(t("인자를 받지 않습니다"));
        localStorage.removeItem(this.grantStorageKey(id)); localStorage.removeItem(CONFIGURATION_GRANT + id);
        this.configurations.get(id)?.cleanup(); return;
      }
      case "configuration.access": {
        this.require(id, "configuration-background"); if (args.length) throw new LocalizedError(t("인자를 받지 않습니다")); return { authorized: this.granted(id) };
      }
      case "configuration.read": {
        this.requireGrant(id); if (args.length) throw new LocalizedError(t("인자를 받지 않습니다"));
        const document = parseConfiguration(this.configIO(id).capture(), id); return { document, fingerprint: configurationFingerprint(document) };
      }
      case "configuration.applyBackground": {
        this.requireGrant(id); if (args.length !== 2) throw new LocalizedError(t("document와 fingerprint가 필요합니다")); return this.applyBackground(id, args[0], args[1]);
      }
      case "configuration.export":
      case "configuration.apply":
      case "configuration.restore":
      case "configuration.status": {
        this.require(id, "configuration");
        if (args.length !== (method === "configuration.apply" ? 1 : 0)) throw new LocalizedError(t("잘못된 configuration 인자"));
        const manager = this.configuration(id);
        if (method === "configuration.status") return manager.status();
        return manager.start(method === "configuration.export" ? "export" : method === "configuration.apply" ? "apply" : "restore", id, args[0]);
      }
      case "http.requestJson": {
        this.require(id, "http-write");
        if (args.length !== 1) throw new LocalizedError(t("requestJson은 요청 객체 하나가 필요합니다"));
        const generation = this.generations.get(id);
        return this.transport.request(id, this.effectiveSettings(id), args[0], () => this.generations.get(id) === generation && this.find(id).enabled);
      }
      case "ui.registerPanel": {
        this.require(id, "ui"); const spec = parsePanelSpec(args[0]); const token = string(args[1], 40);
        if (this.panels.some(p => p.owner === id && p.id === spec.id)) throw new LocalizedError(t("중복 패널 ID"));
        if (this.panels.filter(p => p.owner === id).length >= MAX_PANELS) throw new LocalizedError(t("확장당 패널은 최대 {n}개입니다", { n: MAX_PANELS }));
        const generation = this.generations.get(id);
        const placement = spec.placement ?? "panel";
        const panel: ExtensionPanel = { ...spec, owner: id, revision: 0, open: placement === "side" || placement === "floating", placed: 0, run: async event => {
          const current = this.panels.find(p => p.owner === id && p.id === spec.id);
          if (this.generations.get(id) !== generation || !current || current.run !== panel.run || this.find(id).state !== "active") throw new LocalizedError(t("꺼진 패널입니다"));
          await runtime.execute(token, validateUIEvent(current.view, event));
        } };
        this.panels = [...this.panels, panel]; return;
      }
      case "ui.update": {
        this.require(id, "ui"); const panelId = localId(args[0]); const view = parseView(args[1]);
        const opts = args[2] === undefined ? {} : object(args[2]);
        if (opts.tone !== undefined && !["neutral", "info", "success", "warning", "danger"].includes(opts.tone as string)) throw new LocalizedError(t("잘못된 tone"));
        const tone = opts.tone as UITone | undefined;
        const index = this.panels.findIndex(p => p.owner === id && p.id === panelId);
        if (index < 0) throw new LocalizedError(t("패널을 찾을 수 없습니다"));
        this.panels = this.panels.map((p, i) => i === index ? { ...p, view, tone, revision: p.revision + 1 } : p); return;
      }
      case "ui.open": {
        this.require(id, "ui"); const panelId = localId(args[0]);
        const panel = this.panels.find(p => p.owner === id && p.id === panelId);
        if (!panel) throw new LocalizedError(t("패널을 찾을 수 없습니다"));
        if ((panel.placement ?? "panel") !== "panel") { this.setPanelOpen(id, panelId, true); return; }
        // Do not destroy another active panel's draft during asynchronous boot.
        if (this.find(id).state === "starting" && this.panelOpen) {
          this.pendingPanelOpens.set(id, panelId); return;
        }
        this.activePanel = `${id}:${panelId}`; this.panelOpen = true; return;
      }
      case "ui.close": {
        this.require(id, "ui"); const panelId = localId(args[0]);
        const panel = this.panels.find(p => p.owner === id && p.id === panelId);
        if (!panel) throw new LocalizedError(t("패널을 찾을 수 없습니다"));
        if ((panel.placement ?? "panel") !== "panel") { this.setPanelOpen(id, panelId, false); return; }
        if (this.pendingPanelOpens.get(id) === panelId) this.pendingPanelOpens.delete(id);
        if (this.activePanel === `${id}:${panelId}`) this.panelOpen = false; return;
      }
      case "ui.place": {
        this.require(id, "ui"); const panelId = localId(args[0]); const o = object(args[1]);
        for (const key of Object.keys(o)) if (!["placement", "size", "position"].includes(key)) throw new LocalizedError(t("알 수 없는 설정: {key}", { key }));
        const index = this.panels.findIndex(p => p.owner === id && p.id === panelId);
        if (index < 0) throw new LocalizedError(t("패널을 찾을 수 없습니다"));
        const current = this.panels[index]!;
        const placement = (o.placement === undefined ? current.placement ?? "panel" : o.placement) as UIPanelPlacement;
        if (!(PANEL_PLACEMENTS as readonly unknown[]).includes(placement)) throw new LocalizedError(t("위치는 {list} 중 하나여야 합니다", { list: PANEL_PLACEMENTS.join(", ") }));
        // A new placement starts from a clean size/position unless the call gives them; otherwise unspecified ones are kept.
        const moved = placement !== (current.placement ?? "panel");
        let layout: ReturnType<typeof parsePanelLayout>;
        try {
          layout = parsePanelLayout({ size: o.size ?? (moved ? undefined : current.size), position: o.position ?? (moved ? undefined : current.position) }, placement, "place");
        } catch (e) { throw new LocalizedError(e instanceof Error ? e.message : String(e)); }
        if (moved && this.activePanel === `${id}:${panelId}`) { this.panelOpen = false; this.activePanel = null; }
        const { size: _s, position: _p, ...rest } = current;
        this.panels = this.panels.map((p, i) => i === index ? { ...rest, placement, ...layout, open: moved ? placement === "side" || placement === "floating" : p.open, placed: p.placed + 1 } : p);
        return;
      }
      case "ui.remove": {
        this.require(id, "ui"); const panelId = localId(args[0]);
        this.panels = this.panels.filter(p => p.owner !== id || p.id !== panelId);
        if (this.pendingPanelOpens.get(id) === panelId) this.pendingPanelOpens.delete(id);
        if (this.activePanel === `${id}:${panelId}`) { this.activePanel = null; this.panelOpen = false; } return;
      }
      case "commands.register": {
        this.require(id, "commands"); const s = object(args[0]); const token = string(args[1], 40);
        this.registerCommand(id, localId(s.name), string(s.description, 200), s.args === undefined ? undefined : string(s.args, 80), arg => execute(token, arg).then(() => {})); return;
      }
      case "composer.registerAction": {
        this.require(id, "composer"); const s = object(args[0]); const token = string(args[1], 40); const actionId = localId(s.id);
        if (this.actions.filter(a => a.owner === id).length >= 10 || this.actions.some(a => a.owner === id && a.id === actionId)) throw new LocalizedError(t("입력창 액션 제한 또는 중복 ID"));
        this.actions = [...this.actions, { owner: id, id: actionId, label: string(s.label, 40), run: () => execute(token).then(() => {}) }]; return;
      }
      case "composer.setText": this.require(id, "composer"); this.adapter!.prefill(string(args[0], 16000)); return;
      case "navbar.set": {
        this.require(id, "navbar");
        if (args.length !== 2) throw new LocalizedError(t("navbar.set은 ID와 spec 두 인자가 필요합니다"));
        const itemId = navbarId(args[0]); const spec = parseNavbarItem(args[1]);
        const mine = this.navbar.filter(item => item.owner === id);
        if (!mine.some(item => item.id === itemId) && mine.length >= NAVBAR_LIMITS.items) throw new LocalizedError(t("navbar 항목은 확장당 최대 {n}개입니다", { n: NAVBAR_LIMITS.items }));
        const next: NavbarItem = { owner: id, id: itemId, ...spec };
        this.navbar = mine.some(item => item.id === itemId)
          ? this.navbar.map(item => item.owner === id && item.id === itemId ? next : item)
          : [...this.navbar, next];
        return;
      }
      case "navbar.remove": {
        this.require(id, "navbar");
        if (args.length !== 1) throw new LocalizedError(t("navbar.remove는 ID 한 개가 필요합니다"));
        const itemId = navbarId(args[0]);
        this.navbar = this.navbar.filter(item => item.owner !== id || item.id !== itemId); return;
      }
      case "net.fetch": {
        this.require(id, "network");
        if (args.length !== 1) throw new LocalizedError(t("net.fetch는 요청 객체 하나가 필요합니다"));
        const generation = this.generations.get(id);
        const local = this.find(id).package.manifest.permissions.includes("network-local");
        return this.net.request(id, args[0], () => this.generations.get(id) === generation && this.find(id).enabled, local);
      }
      case "serverApi.request": {
        this.require(id, "server-api");
        const connection = this.adapter?.connection?.() ?? null;
        if (!connection) throw new LocalizedError(t("서버에 연결해 주세요"));
        const verb = args[0], path = args[1];
        if (typeof verb !== "string" || !["GET", "POST", "PUT", "PATCH", "DELETE"].includes(verb)) throw new LocalizedError(t("지원하지 않는 HTTP 메서드"));
        // A path of this server only: validated via `httpPath` (blocks scheme, host, fragment, backslash, `%2f`/`%5c`, and any dot-segment).
        let cleanPath: string;
        try { cleanPath = httpPath(path); } catch { throw new LocalizedError(t("올바르지 않은 요청 경로입니다")); }
        const body = args[2] === null || args[2] === undefined ? undefined : args[2];
        if ((verb === "GET" || verb === "DELETE") && body !== undefined) throw new LocalizedError(t("GET·DELETE 요청에는 본문을 보낼 수 없습니다"));
        const generation = this.generations.get(id);
        return within(30000, async signal => {
          let result: { status: number; body: unknown };
          try { result = await new Api(connection).extensionRequest(id, verb, cleanPath, body, signal); }
          catch (e) { throw e instanceof LocalizedError ? e : new LocalizedError(t("서버에 연결할 수 없습니다")); }
          if (this.generations.get(id) !== generation) throw new LocalizedError(t("꺼진 확장입니다"));
          return result;
        });
      }
      case "system.openUrl": {
        this.require(id, "open-url");
        const url = string(args[0], 4096);
        let parsed: URL;
        try { parsed = new URL(url); } catch { throw new LocalizedError(t("올바르지 않은 URL입니다")); }
        if (!["http:", "https:", "mailto:"].includes(parsed.protocol)) throw new LocalizedError(t("http(s)·mailto 주소만 열 수 있습니다"));
        const open = this.adapter?.openUrl;
        if (!open) throw new LocalizedError(t("이 클라이언트는 링크 열기를 지원하지 않습니다"));
        this.limitSystem(id);
        return open(parsed.href);
      }
      case "system.copy": {
        this.require(id, "clipboard");
        if (typeof args[0] !== "string" || args[0].length > 100_000) throw new LocalizedError(t("복사할 텍스트는 최대 100,000자입니다"));
        const copy = this.adapter?.copy;
        if (!copy) throw new LocalizedError(t("이 클라이언트는 클립보드를 지원하지 않습니다"));
        this.limitSystem(id);
        return copy(args[0]).then(ok => { if (!ok) throw new LocalizedError(t("클립보드에 복사하지 못했습니다")); });
      }
      case "http.getJson": {
        this.require(id, "http");
        if (args.length !== 1) throw new LocalizedError(t("http.getJson은 경로 한 개가 필요합니다"));
        const generation = this.generations.get(id);
        return this.httpReader.getJson(id, this.effectiveSettings(id).httpOrigin, args[0],
          () => this.generations.get(id) === generation && this.find(id).enabled);
      }
      case "status.set": {
        this.require(id, "status"); const itemId = localId(args[0]); const text = string(args[1], 120);
        const existing = this.statuses.find(s => s.owner === id && s.id === itemId);
        if (existing) existing.text = text;
        else { if (this.statuses.filter(s => s.owner === id).length >= 10) throw new LocalizedError(t("상태 항목은 최대 10개입니다")); this.statuses.push({ owner: id, id: itemId, text }); } return;
      }
      case "status.remove": this.require(id, "status"); this.statuses = this.statuses.filter(s => s.owner !== id || s.id !== localId(args[0])); return;
      case "context.get": {
        this.require(id, "context");
        const c = this.adapter!.context();
        return { sessionId: c.sessionId, model: c.model, provider: c.provider, running: c.running, online: c.online, language: typeof c.language === "string" ? c.language : "" };
      }
      case "events.subscribe": this.require(id, "events"); this.subscribed.add(id); return;
      case "server.subscribe": this.require(id, "server"); this.serverSubscribed.add(id); return;
      case "server.call": {
        this.require(id, "server");
        const connection = this.adapter?.connection?.() ?? null;
        if (!connection) throw new LocalizedError(t("서버에 연결해 주세요"));
        const extension = string(args[0], 80), method = string(args[1], 80);
        if (!/^[A-Za-z0-9_./-]+$/.test(extension) || !/^[A-Za-z0-9_-]+$/.test(method)) throw new LocalizedError(t("잘못된 확장 이름"));
        const sessionId = args[3] === null || args[3] === undefined ? null : string(args[3], 80);
        const generation = this.generations.get(id);
        return within(15000, async signal => {
          const result = await new Api(connection).callServerExtension(extension, method, args[2] ?? null, sessionId, signal, id);
          if (this.generations.get(id) !== generation) throw new LocalizedError(t("꺼진 확장입니다"));
          return result;
        });
      }
      case "server.entries": {
        this.require(id, "server");
        const connection = this.adapter?.connection?.() ?? null;
        if (!connection) throw new LocalizedError(t("서버에 연결해 주세요"));
        const o = args[0] === undefined ? {} : object(args[0]);
        const sessionId = typeof o.sessionId === "string" ? o.sessionId : this.adapter!.context().sessionId;
        if (!sessionId) throw new LocalizedError(t("열려 있는 대화가 없습니다"));
        return within(15000, signal => new Api(connection).serverExtensionEntries(sessionId, typeof o.extension === "string" ? o.extension : undefined, typeof o.type === "string" ? o.type : undefined, signal));
      }
      case "server.list": {
        this.require(id, "server");
        const connection = this.adapter?.connection?.() ?? null;
        if (!connection) throw new LocalizedError(t("서버에 연결해 주세요"));
        return within(15000, signal => new Api(connection).serverExtensions(signal));
      }
      case "shortcuts.register": {
        this.require(id, "shortcuts");
        const token = string(args[1], 40); const spec = parseShortcutSpec(args[0]);
        checkShortcutFree(this.shortcuts, id, spec, x => this.shortcutCombo({ owner: x.owner, id: x.id, defaultCombo: x.defaultCombo ?? null }));
        const entry: ExtensionShortcut = { owner: id, id: spec.id, label: spec.label, defaultCombo: spec.combo, combo: null, hold: spec.hold, source: "worker", run: (event = { phase: "down" }) => execute(token, event).then(() => {}) };
        entry.combo = this.shortcutCombo(entry);
        this.shortcuts = [...this.shortcuts, entry]; return;
      }
      case "shortcuts.current": {
        this.require(id, "shortcuts");
        // "" = no combo right now (cleared, or never set); null = the extension has no such shortcut
        return this.currentShortcutCombo(id, localId(args[0]));
      }
      case "shortcuts.remove": {
        this.require(id, "shortcuts");
        const shortcutId = localId(args[0]);
        const gone = this.shortcuts.find(x => x.owner === id && x.id === shortcutId && x.source === "worker");
        // A hold that is down gets its `up` while the extension can still hear it.
        if (gone && this.holding === gone) void this.releaseShortcut("removed").catch(() => {});
        this.shortcuts = this.shortcuts.filter(x => x !== gone); return;
      }
      case "dialog.confirm":
      case "dialog.select":
      case "dialog.input": {
        this.require(id, "dialogs");
        const ask = this.adapter?.dialog;
        if (!ask) throw new LocalizedError(t("이 클라이언트는 대화상자를 지원하지 않습니다"));
        const s = object(args[0]); const kind = method.slice("dialog.".length) as "confirm" | "select" | "input";
        const base = { owner: id, ownerName: manifestName(this.find(id).package.manifest), title: string(s.title, 120), ...(s.message === undefined ? {} : { message: string(s.message, 2000) }) };
        let request: ExtensionDialogRequest;
        if (kind === "confirm") request = { ...base, kind, ...(s.confirmLabel === undefined ? {} : { confirmLabel: string(s.confirmLabel, 40) }) };
        else if (kind === "select") {
          if (!Array.isArray(s.options) || !s.options.length || s.options.length > 50) throw new LocalizedError(t("선택지는 1~50개여야 합니다"));
          request = { ...base, kind, options: s.options.map(o => { const x = object(o); return { value: string(x.value, 200), label: string(x.label, 120), ...(x.description === undefined ? {} : { description: string(x.description, 300) }) }; }) };
        } else request = { ...base, kind, ...(s.placeholder === undefined ? {} : { placeholder: string(s.placeholder, 120) }), ...(s.value === undefined ? {} : { value: string(s.value, 4000) }), multiline: s.multiline === true };
        const generation = this.generations.get(id);
        return ask(request).then(v => this.generations.get(id) === generation ? v : (kind === "confirm" ? false : null));
      }
      case "session.send": {
        this.require(id, "session");
        const adapter = this.adapter?.session;
        if (!adapter) throw new LocalizedError(t("이 클라이언트는 대화 제어를 지원하지 않습니다"));
        const mode = args[1] === "steer" || args[1] === "follow_up" ? args[1] : "prompt";
        this.limitSession(id);
        return adapter.send(string(args[0], 16000), mode);
      }
      case "session.abort": {
        this.require(id, "session");
        const adapter = this.adapter?.session;
        if (!adapter) throw new LocalizedError(t("이 클라이언트는 대화 제어를 지원하지 않습니다"));
        this.limitSession(id);
        return adapter.abort();
      }
      case "panes.list": case "panes.group": case "panes.read": case "panes.focus": case "panes.send": case "panes.abort": case "panes.split":
      case "panes.models": case "panes.configure": case "panes.compact": case "panes.move": case "panes.swap": case "panes.resize": case "panes.leave": case "panes.close": case "panes.zoom":
      case "panes.groups": case "panes.openGroup": case "panes.createGroup": case "panes.setLayout": case "panes.renameGroup": case "panes.deleteGroup": case "panes.full": {
        this.require(id, "panes");
        const panes = this.adapter?.panes;
        if (!panes) throw new LocalizedError(t("이 클라이언트는 패널 제어를 지원하지 않습니다"));
        const pid = (v: unknown) => string(v, 80, "pane id");
        const edge = (v: unknown): Edge => { if (v === "left" || v === "right" || v === "top" || v === "bottom") return v; throw new LocalizedError(t("방향은 left, right, top, bottom 중 하나여야 합니다")); };
        const generation = this.generations.get(id);
        const alive = <T,>(v: T): T => { if (this.generations.get(id) !== generation) throw new LocalizedError(t("꺼진 확장입니다")); return v; };
        const gid = (v: unknown) => string(v, 80, "group id");
        if (method === "panes.list") {
          const o = args[0] === undefined || args[0] === null ? {} : object(args[0]);
          return clone(panes.list(o.all === true));
        }
        if (method === "panes.groups") return clone(panes.groups());
        if (method === "panes.models") return clone(panes.models());
        if (method === "panes.group") return clone(panes.group());
        if (method === "panes.read") {
          const o = args[1] === undefined || args[1] === null ? {} : object(args[1]);
          const limit = o.limit === undefined ? 20 : Number(o.limit);
          if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new LocalizedError(t("limit은 1~100이어야 합니다"));
          return panes.read(pid(args[0]), limit).then(alive).then(clone);
        }
        this.limitPanes(id);
        switch (method) {
          case "panes.focus": return panes.focus(pid(args[0])).then(() => {});
          case "panes.send": {
            const mode = args[2] === undefined || args[2] === null ? "prompt" : args[2];
            if (mode !== "prompt" && mode !== "steer" && mode !== "follow_up") throw new LocalizedError(t("잘못된 전송 방식"));
            return panes.send(pid(args[0]), string(args[1], 16000), mode).then(() => {});
          }
          case "panes.configure": {
            const o = object(args[1]); const out: Record<string, string> = {};
            for (const key of Object.keys(o)) if (!["title", "provider", "model", "thinkingLevel"].includes(key)) throw new LocalizedError(t("알 수 없는 설정: {key}", { key }));
            if (o.title !== undefined) out.title = string(o.title, 200);
            if (o.provider !== undefined) out.provider = string(o.provider, 80);
            if (o.model !== undefined) out.model = string(o.model, 200);
            if (o.thinkingLevel !== undefined) { if (!(THINKING_LEVELS as readonly string[]).includes(o.thinkingLevel as string)) throw new LocalizedError(t("잘못된 추론 강도")); out.thinkingLevel = o.thinkingLevel as string; }
            if (!Object.keys(out).length) throw new LocalizedError(t("바꿀 설정이 없습니다"));
            return panes.configure(pid(args[0]), out).then(() => {});
          }
          case "panes.compact": return panes.compact(pid(args[0]), args[1] === undefined || args[1] === null ? undefined : string(args[1], 4000)).then(() => {});
          case "panes.abort": return panes.abort(pid(args[0])).then(() => {});
          case "panes.split": {
            const o = args[2] === undefined || args[2] === null ? {} : object(args[2]);
            if (o.kind !== undefined && o.kind !== "session" && o.kind !== "terminal") throw new LocalizedError(t("kind는 session 또는 terminal이어야 합니다"));
            return panes.split(pid(args[0]), edge(args[1]), o.kind === "terminal" ? "terminal" : "session", o.focus === true).then(alive).then(newId => ({ id: newId }));
          }
          case "panes.move": return panes.move(pid(args[0]), pid(args[1]), edge(args[2])).then(() => {});
          case "panes.swap": return panes.swap(pid(args[0]), pid(args[1])).then(() => {});
          case "panes.resize": {
            const ratio = Number(args[1]);
            if (!Number.isFinite(ratio) || ratio < 0.1 || ratio > 0.9) throw new LocalizedError(t("비율은 0.1~0.9여야 합니다"));
            return panes.resize(pid(args[0]), ratio).then(() => {});
          }
          case "panes.leave": return panes.leave(pid(args[0])).then(() => {});
          case "panes.close": return panes.close(pid(args[0])).then(() => {});
          case "panes.openGroup": return panes.openGroup(gid(args[0])).then(() => {});
          case "panes.createGroup": {
            const layout = parseLayout(args[0]);
            const name = args[1] === undefined || args[1] === null ? undefined : string(args[1], 100);
            return panes.createGroup(layout, name).then(alive).then(newId => ({ id: newId }));
          }
          case "panes.setLayout": return panes.setLayout(gid(args[0]), parseLayout(args[1])).then(() => {});
          case "panes.renameGroup": return panes.renameGroup(gid(args[0]), string(args[1], 100)).then(() => {});
          case "panes.deleteGroup": return panes.deleteGroup(gid(args[0])).then(() => {});
          case "panes.full": {
            if (typeof args[1] !== "boolean") throw new LocalizedError(t("on은 true 또는 false여야 합니다"));
            return panes.setFull(gid(args[0]), args[1]).then(() => {});
          }
          default: return panes.zoom(args[0] === null || args[0] === undefined ? null : pid(args[0])).then(() => {});
        }
      }
      case "workspace.state": case "workspace.sidebar": case "workspace.openTab": case "workspace.moveTab": case "workspace.openSettings":
      case "workspace.closeSettings": case "workspace.open": case "workspace.runCommand": case "workspace.commands": {
        this.require(id, "workspace");
        const ws = this.adapter?.workspace;
        if (!ws) throw new LocalizedError(t("이 클라이언트는 화면 제어를 지원하지 않습니다"));
        if (method === "workspace.state") return clone(ws.state());
        if (method === "workspace.commands") return [...ws.commands()];
        this.limitPanes(id);
        switch (method) {
          case "workspace.sidebar": {
            const o = object(args[0]);
            for (const key of Object.keys(o)) if (!["open", "collapsed", "width"].includes(key)) throw new LocalizedError(t("알 수 없는 설정: {key}", { key }));
            for (const key of ["open", "collapsed"] as const) if (o[key] !== undefined && typeof o[key] !== "boolean") throw new LocalizedError(t("{key}는 true 또는 false여야 합니다", { key }));
            if (o.width !== undefined && (typeof o.width !== "number" || !Number.isFinite(o.width))) throw new LocalizedError(t("width는 숫자여야 합니다"));
            ws.sidebar({ ...(o.open === undefined ? {} : { open: o.open as boolean }), ...(o.collapsed === undefined ? {} : { collapsed: o.collapsed as boolean }), ...(o.width === undefined ? {} : { width: o.width as number }) });
            return;
          }
          case "workspace.openTab": return ws.openTab(string(args[0], 80, "tab id")).then(() => {});
          case "workspace.moveTab": {
            const edge = args[2] === undefined || args[2] === null ? "before" : args[2];
            if (edge !== "before" && edge !== "after") throw new LocalizedError(t("위치는 before 또는 after여야 합니다"));
            ws.moveTab(string(args[0], 80, "tab id"), string(args[1], 80, "tab id"), edge === "after"); return;
          }
          case "workspace.openSettings": {
            const tab = args[0] === undefined || args[0] === null ? "general" : args[0];
            if (!(SETTINGS_TABS as readonly unknown[]).includes(tab)) throw new LocalizedError(t("설정 탭은 {list} 중 하나여야 합니다", { list: SETTINGS_TABS.join(", ") }));
            ws.openSettings(tab as (typeof SETTINGS_TABS)[number]); return;
          }
          case "workspace.closeSettings": ws.closeSettings(); return;
          case "workspace.open": {
            if (!(WORKSPACE_DIALOGS as readonly unknown[]).includes(args[0])) throw new LocalizedError(t("열 수 있는 화면은 {list}입니다", { list: WORKSPACE_DIALOGS.join(", ") }));
            ws.open(args[0] as (typeof WORKSPACE_DIALOGS)[number]); return;
          }
          default: {
            const name = localId(args[0]);
            const arg = args[1] === undefined || args[1] === null ? "" : typeof args[1] === "string" && args[1].length <= 4000 ? args[1] : (() => { throw new LocalizedError(t("잘못된 {label}", { label: "arg" })); })();
            return ws.runCommand(name, arg).then(() => {});
          }
        }
      }
      case "tools.registerRenderer": {
        this.require(id, "tools"); const toolName = string(args[0], 64); const token = string(args[1], 40);
        if (!/^[A-Za-z0-9_-]+$/.test(toolName)) throw new LocalizedError(t("잘못된 도구 이름"));
        if (this.toolRenderers.filter(r => r.owner === id).length >= 20) throw new LocalizedError(t("렌더러는 확장당 최대 20개입니다"));
        const generation = this.generations.get(id);
        this.toolRenderers = [...this.toolRenderers.filter(r => !(r.owner === id && r.toolName === toolName)), { owner: id, toolName, render: async input => {
          if (this.generations.get(id) !== generation || this.find(id).state !== "active") return null;
          const value = await runtime.execute(token, input);
          return value === null || value === undefined ? null : parseView(value, { maxNodes: 80, maxDepth: 5, maxBytes: 24 * 1024 });
        } }]; return;
      }
      case "messages.registerRenderer": {
        this.require(id, "messages"); const entryType = string(args[0], 64); const token = string(args[1], 40);
        if (!/^[A-Za-z0-9_-]+$/.test(entryType)) throw new LocalizedError(t("잘못된 기록 종류"));
        if (this.messageRenderers.filter(r => r.owner === id).length >= 20) throw new LocalizedError(t("렌더러는 확장당 최대 20개입니다"));
        const generation = this.generations.get(id);
        this.messageRenderers = [...this.messageRenderers.filter(r => !(r.owner === id && r.entryType === entryType)), { owner: id, entryType, render: async entry => {
          if (this.generations.get(id) !== generation || this.find(id).state !== "active") return null;
          const value = await runtime.execute(token, entry);
          return value === null || value === undefined ? null : parseView(value, { maxNodes: 80, maxDepth: 5, maxBytes: 24 * 1024, allowed: NAVBAR_NODE_TYPES });
        } }]; return;
      }
      case "messages.removeRenderer": this.require(id, "messages"); this.messageRenderers = this.messageRenderers.filter(r => r.owner !== id || r.entryType !== string(args[0], 64)); return;
      case "slots.set": {
        this.require(id, "slots");
        if (args.length !== 3) throw new LocalizedError(t("slots.set은 위치, ID, spec 세 인자가 필요합니다"));
        const slot = args[0] === "header" || args[0] === "footer" ? args[0] : null;
        if (!slot) throw new LocalizedError(t("슬롯은 header 또는 footer입니다"));
        const itemId = navbarId(args[1]); const spec = parseNavbarItem(args[2]);
        const mine = this.slots.filter(s => s.owner === id);
        const exists = mine.some(s => s.slot === slot && s.id === itemId);
        if (!exists && mine.length >= 2) throw new LocalizedError(t("슬롯 항목은 확장당 최대 2개입니다"));
        const next: SlotItem = { owner: id, id: itemId, slot, ...spec };
        this.slots = exists ? this.slots.map(s => s.owner === id && s.slot === slot && s.id === itemId ? next : s) : [...this.slots, next]; return;
      }
      case "slots.remove": {
        this.require(id, "slots");
        const slot = args[0], itemId = navbarId(args[1]);
        this.slots = this.slots.filter(s => s.owner !== id || s.slot !== slot || s.id !== itemId); return;
      }
      case "components.setData": {
        this.require(id, "ui-components");
        if (args.length !== 1) throw new LocalizedError(t("components.setData는 값 하나가 필요합니다"));
        const json = JSON.stringify(args[0] ?? null);
        if (json.length > MAX_COMPONENT_DATA) throw new LocalizedError(t("컴포넌트 데이터는 최대 256KB입니다"));
        this.componentData = { ...this.componentData, [id]: JSON.parse(json) }; return;
      }
      case "composerFilter.set": {
        this.require(id, "composer-filter"); const token = string(args[1], 40);
        const generation = this.generations.get(id);
        this.composerFilters.set(id, { owner: id, run: async text => {
          if (this.generations.get(id) !== generation || this.find(id).state !== "active") return null;
          const value = await Promise.race([runtime.execute(token, text), new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), 2000))]);
          if (typeof value === "string") return value.slice(0, 64000);
          if (value && typeof value === "object") {
            const o = value as Record<string, unknown>;
            if (typeof o.text === "string") return { text: o.text.slice(0, 64000) };
            if (typeof o.cancel === "string") return { cancel: o.cancel.slice(0, 300) };
          }
          return null;
        } }); return;
      }
      case "sessionLabels.set": {
        this.require(id, "session-labels");
        const raw = args[0];
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new LocalizedError(t("라벨은 객체여야 합니다"));
        const entries = Object.entries(raw as Record<string, unknown>);
        if (entries.length > 1000) throw new LocalizedError(t("라벨은 최대 1000개입니다"));
        const labels: Record<string, SessionLabel> = Object.create(null);
        for (const [sid, v] of entries) {
          if (!v || typeof v !== "object") continue;
          const o = v as Record<string, unknown>;
          if (typeof o.text !== "string" || !o.text.trim()) continue;
          labels[sid.slice(0, 80)] = { text: o.text.slice(0, 40), ...(typeof o.title === "string" ? { title: o.title.slice(0, 200) } : {}) };
        }
        this.labelSets = [...this.labelSets.filter(x => x.owner !== id), { owner: id, labels }]; return;
      }
      case "accountLimits.set": {
        this.require(id, "account-limits");
        if (args.length !== 1) throw new LocalizedError(t("accountLimits.set은 계정 배열 인자 하나가 필요합니다"));
        let accounts: LimitAccount[];
        try { accounts = parseExtensionLimits(id, args[0]); }
        catch { throw new LocalizedError(t("계정 배열은 최대 {n}개여야 합니다", { n: MAX_EXT_ACCOUNTS })); }
        this.limitSets = [...this.limitSets.filter(x => x.owner !== id), { owner: id, accounts }]; return;
      }
      case "accountLimits.clear": {
        this.require(id, "account-limits");
        this.limitSets = this.limitSets.filter(x => x.owner !== id); return;
      }
      case "mentions.set": {
        this.require(id, "composer-mentions");
        if (!Array.isArray(args[0])) throw new LocalizedError(t("멘션 목록은 배열이어야 합니다"));
        if (args[0].length > 500) throw new LocalizedError(t("멘션은 최대 500개입니다"));
        const items: MentionItem[] = [];
        for (const v of args[0] as unknown[]) {
          if (!v || typeof v !== "object") continue;
          const o = v as Record<string, unknown>;
          if (typeof o.insert !== "string" || !/^@[^\s@]{1,60}$/.test(o.insert)) continue;
          const str = (x: unknown, max: number) => (typeof x === "string" ? x.slice(0, max) : "");
          items.push({ insert: o.insert, desc: str(o.desc, 200), group: str(o.group, 20), keywords: str(o.keywords, 200), except: str(o.except, 80) });
        }
        this.mentionSets = [...this.mentionSets.filter(x => x.owner !== id), { owner: id, items }]; return;
      }
      case "messages.setHeader": {
        this.require(id, "messages");
        const source = string(args[0], 200);
        let match: (line: string) => string | null;
        try { match = compileHeaderPattern(source); } catch { throw new LocalizedError(t("잘못된 패턴")); }
        this.headerRules = [...this.headerRules.filter(x => x.owner !== id), { owner: id, match }]; return;
      }
      case "messages.clearHeader": this.require(id, "messages"); this.headerRules = this.headerRules.filter(x => x.owner !== id); return;
      case "composerFilter.clear": this.require(id, "composer-filter"); this.composerFilters.delete(id); return;
      case "tools.removeRenderer": this.require(id, "tools"); this.toolRenderers = this.toolRenderers.filter(r => r.owner !== id || r.toolName !== string(args[0], 64)); return;
      case "notifications.send":
      case "notifications.status":
      case "notifications.register":
      case "notifications.remove": {
        this.require(id, "system-notifications");
        const adapter = this.adapter?.systemNotifications;
        if (!adapter) throw new LocalizedError(t("이 클라이언트는 시스템 알림을 지원하지 않습니다"));
        const count = method === "notifications.status" ? 0 : method === "notifications.register" ? 2 : 1;
        if (args.length !== count) throw new LocalizedError(t("잘못된 알림 인자"));
        if (method === "notifications.status") return adapter.status();
        if (method === "notifications.remove") return adapter.remove(id, localId(args[0]));
        if (method === "notifications.register") return adapter.register(id, localId(args[0]), parseNotificationRule(args[1]));
        const spec = parseNotification(args[0]);
        return adapter.send(id, { ...spec, title: `[${manifestName(this.find(id).package.manifest)}] ${spec.title}` });
      }
      case "notifications.show": {
        this.require(id, "notifications"); const text = string(args[0], 300);
        const recent = (this.notificationTimes.get(id) ?? []).filter(at => Date.now() - at < 10000);
        if (recent.length >= 5) throw new LocalizedError(t("확장 알림은 10초에 최대 5개입니다"));
        this.notificationTimes.set(id, [...recent, Date.now()]);
        this.adapter!.notify(`[${manifestName(this.find(id).package.manifest)}] ${text}`); return;
      }
      case "settings.get": return this.effectiveSettings(id);
      case "storage.get": {
        this.require(id, "storage"); const key = string(args[0], 80);
        const data = object(JSON.parse(this.readExtensionStoreRaw(id)));
        return Object.hasOwn(data, key) ? data[key] : null;
      }
      case "storage.set": {
        this.require(id, "storage"); const key = string(args[0], 80);
        if (["__proto__", "constructor", "prototype"].includes(key)) throw new LocalizedError(t("사용할 수 없는 저장소 키"));
        const targetKey = this.storeKey(id);
        const data = object(JSON.parse(this.readExtensionStoreRaw(id)));
        data[key] = args[1] ?? null; const json = JSON.stringify(data);
        if (json.length > MAX_STORAGE) throw new LocalizedError(t("확장 저장소는 최대 128KB입니다"));
        try { localStorage.setItem(targetKey, json); } catch { throw new LocalizedError(t("브라우저 저장 공간이 부족합니다")); }
        return;
      }
      case "log": this.log(id, string(args[0], 1000)); return;
      default: throw new LocalizedError(t("지원하지 않는 SDK 메서드: {method}", { method }));
    }
  }
  /** Opening tabs and writing the clipboard reach outside the app: 5 per 10 seconds per extension, so one cannot flood them. */
  private limitSystem(id: string) {
    const recent = (this.systemCalls.get(id) ?? []).filter(at => Date.now() - at < 10000);
    if (recent.length >= 5) throw new LocalizedError(t("링크 열기·복사는 10초에 최대 5번입니다"));
    this.systemCalls.set(id, [...recent, Date.now()]);
  }
  private limitSession(id: string) {
    const recent = (this.sessionCalls.get(id) ?? []).filter(at => Date.now() - at < 10000);
    if (recent.length >= 5) throw new LocalizedError(t("대화 제어는 10초에 최대 5번입니다"));
    this.sessionCalls.set(id, [...recent, Date.now()]);
  }
  /** Pane control moves real UI and starts real work: 30 changes per 10 seconds per extension. */
  private limitPanes(id: string) {
    const recent = (this.paneCalls.get(id) ?? []).filter(at => Date.now() - at < 10000);
    if (recent.length >= 30) throw new LocalizedError(t("패널 제어는 10초에 최대 30번입니다"));
    this.paneCalls.set(id, [...recent, Date.now()]);
  }
  /** Hands an event from a server extension to every extension that subscribed with `sdk.server.on`. */
  emitServer(event: ServerExtensionEvent) {
    if (this.safeMode) return;
    for (const id of this.serverSubscribed) this.runtimes.get(id)?.serverEvent(event);
  }
  /** The combo a shortcut works with right now: the user's own if there is one, else the extension's default. */
  shortcutCombo(s: { owner: string; id: string; defaultCombo: string | null }): string | null {
    /* public: the key handler reads the working combo of a hold (the user may change it while the key is down) */
    const own = this.shortcutKeys[`${s.owner}:${s.id}`];
    return own === undefined ? s.defaultCombo : own || null;
  }
  /** The shortcut that works on this key combo, if any. Only active extensions count. */
  shortcutFor(combo: string): ExtensionShortcut | undefined {
    if (this.safeMode) return undefined;
    return this.shortcuts.find(s => this.shortcutCombo(s) === combo && this.activeOwner(s.owner));
  }
  /** The shortcuts of the active extensions for the shortcut settings: the combo that works right now and whether the user changed it. */
  shortcutList(): (ExtensionShortcut & { ownerName: string; override: boolean })[] {
    if (this.safeMode) return [];
    return this.shortcuts.filter(s => this.activeOwner(s.owner)).map(s => ({
      ...s, combo: this.shortcutCombo(s), override: this.shortcutKeys[`${s.owner}:${s.id}`] !== undefined,
      ownerName: manifestName(this.find(s.owner).package.manifest),
    }));
  }
  /** How many extension shortcuts the user changed, for "모두 기본값으로". */
  get shortcutOverrideCount(): number { return Object.keys(this.shortcutKeys).length; }
  /**
   * The combo a shortcut works with right now, for the extension's own UI (tooltips): `""` when it has none (the user
   * cleared it, or it shipped without one and nobody set it yet), `null` only when there is no such shortcut.
   */
  currentShortcutCombo(owner: string, id: string): string | null {
    const s = this.shortcuts.find(x => x.owner === owner && x.id === id);
    return s ? this.shortcutCombo(s) ?? "" : null;
  }
  /**
   * What the user picked in Settings > Shortcuts. `combo` may be empty (unbound). Refused when the combo is not one an
   * extension shortcut may use, when an app shortcut (or the start of one) takes it, or when another extension shortcut
   * already works with it. Returns the id of the extension shortcut that had to give it up, if any.
   */
  setShortcutCombo(owner: string, id: string, combo: string, bindings: Record<string, string>): string | null {
    if (!this.shortcuts.some(s => s.owner === owner && s.id === id)) throw new LocalizedError(t("단축키를 찾을 수 없습니다"));
    const canonical = combo ? normalizeCombo(combo) : null;
    if (combo && !canonical) throw new LocalizedError(t(NEEDS_COMBO));
    let taken: string | null = null;
    const next = { ...this.shortcutKeys };
    if (canonical) for (const s of this.shortcuts) {
      if (s.owner === owner && s.id === id) continue;
      if (this.shortcutCombo(s) !== canonical) continue;
      if (s.owner === owner) { const err = t("이미 이 확장이 쓰는 단축키입니다: {combo}", { combo: canonical }); throw new LocalizedError(err); }
      if (appConflict(canonical, bindings)) throw new LocalizedError(t("앱 단축키가 먼저 사용하는 조합입니다: {combo}", { combo: canonical }));
      next[`${s.owner}:${s.id}`] = "";
      taken = `${s.owner}:${s.id}`;
    }
    if (canonical && appConflict(canonical, bindings)) throw new LocalizedError(t("앱 단축키가 먼저 사용하는 조합입니다: {combo}", { combo: canonical }));
    next[`${owner}:${id}`] = canonical ?? "";
    this.shortcutKeys = next;
    writeStore(SHORTCUT_KEYS, next);
    return taken;
  }
  /** Back to what the extension declared (its default, or nothing). */
  resetShortcutCombo(owner: string, id: string) {
    const { [`${owner}:${id}`]: _drop, ...rest } = this.shortcutKeys;
    this.shortcutKeys = rest;
    writeStore(SHORTCUT_KEYS, rest);
  }
  /** Every user override, for "모두 기본값으로". */
  resetShortcutCombos() {
    this.shortcutKeys = {};
    writeStore(SHORTCUT_KEYS, {});
  }
  /** The hold shortcut whose keys are down right now (one at a time). */
  private holding: ExtensionShortcut | null = null;
  get heldShortcut(): ExtensionShortcut | null { return this.holding; }
  /** The keys of an extension shortcut went down. A hold is remembered until `releaseShortcut`. */
  pressShortcut(shortcut: ExtensionShortcut): Promise<void> {
    if (shortcut.hold) {
      // A keyup that never came (the previous hold is still down) must not leave that extension waiting.
      void this.releaseShortcut("release").catch(() => {});
      this.holding = shortcut;
    }
    return shortcut.run({ phase: "down" });
  }
  /** Ends the hold that is down, if any: exactly one `up` per `down`, whatever ends it. */
  releaseShortcut(reason: ShortcutUpReason): Promise<void> {
    const held = this.holding;
    if (!held) return Promise.resolve();
    this.holding = null;
    return held.run({ phase: "up", reason });
  }
  /**
   * `shortcuts.register` for a trusted component. Same rules as the sandboxed SDK (one place: `shortcuts.ts`) and the
   * same `shortcuts` permission. Components mounted more than once (one per pane) share a shortcut that has the same ID,
   * combo and kind; the shortcut goes away with the last of them. The returned function removes this registration.
   */
  registerComponentShortcut(id: string, rawSpec: unknown, rawHandlers: unknown): () => void {
    this.require(id, "shortcuts");
    const handlers = parseComponentHandlers(rawHandlers);
    const spec = parseShortcutSpec(rawSpec, typeof handlers.up === "function" ? true : undefined);
    let entry = this.shortcuts.find(x => x.owner === id && x.id === spec.id);
    if (entry) {
      if (entry.source !== "component" || entry.defaultCombo !== spec.combo || entry.hold !== spec.hold) throw new LocalizedError(t("단축키 제한 또는 중복 ID"));
    } else {
      checkShortcutFree(this.shortcuts, id, spec, x => this.shortcutCombo({ owner: x.owner, id: x.id, defaultCombo: x.defaultCombo ?? null }));
      const set = new ComponentHandlerSet(e => this.log(id, t("단축키 실패: {error}", { error: e instanceof Error ? e.message : String(e) })));
      entry = { owner: id, id: spec.id, label: spec.label, defaultCombo: spec.combo, combo: null, hold: spec.hold, source: "component", handlers: set, run: event => set.run(event ?? { phase: "down" }) };
      this.shortcuts = [...this.shortcuts, entry];
    }
    const shortcut = entry;
    const remove = shortcut.handlers!.add(handlers);
    return () => {
      remove();
      if (!shortcut.handlers!.size) this.shortcuts = this.shortcuts.filter(x => x !== shortcut);
    };
  }
  /**
   * Runs the active extensions' composer filters in install order on a message about to be sent. A filter that fails or
   * times out is skipped (the text goes out unchanged); one that cancels stops the send with its reason.
   */
  async filterComposer(text: string): Promise<{ text: string } | { cancel: string }> {
    if (this.safeMode) return { text };
    let current = text;
    for (const e of this.installed) {
      const filter = e.state === "active" ? this.composerFilters.get(e.package.manifest.id) : undefined;
      if (!filter) continue;
      try {
        const out = await filter.run(current);
        if (out && typeof out === "object" && "cancel" in out) return { cancel: `[${manifestName(e.package.manifest)}] ${out.cancel}` };
        if (typeof out === "string") current = out; else if (out) current = out.text;
      } catch { /* a broken filter must never keep the user from sending */ }
    }
    return { text: current };
  }
  private activeOwner(owner: string): boolean {
    return this.activeIds.has(owner);
  }
  /** Every account an active extension reported for the limit strip, in install order. */
  get limitAccounts(): LimitAccount[] {
    const byOwner = new Map(this.limitSets.map(set => [set.owner, set.accounts]));
    return [...this.activeIds].flatMap(id => byOwner.get(id) ?? []);
  }
  /** The label an active extension put on a session, if any. */
  labelOf(sessionId: string): SessionLabel | undefined {
    for (const set of this.labelSets) if (this.activeOwner(set.owner) && set.labels[sessionId]) return set.labels[sessionId];
    return undefined;
  }
  /** Every `@` completion the active extensions offer. */
  mentions(): MentionItem[] {
    return this.mentionSets.filter(x => this.activeOwner(x.owner)).flatMap(x => x.items);
  }
  /** The header of a user message (e.g. who sent it), when an active extension recognises its first line. */
  headerOf(text: string): { from: string; body: string } | null {
    if (!this.headerRules.length) return null;
    const nl = text.indexOf("\n");
    const first = (nl < 0 ? text : text.slice(0, nl)).slice(0, 500);
    for (const rule of this.headerRules) {
      if (!this.activeOwner(rule.owner)) continue;
      const g1 = rule.match(first);
      if (g1) return { from: g1.trim(), body: nl < 0 ? "" : text.slice(nl + 1) };
    }
    return null;
  }
  messageRendererFor(entryType: string): MessageRenderer | undefined {
    if (this.safeMode) return undefined;
    return this.messageRenderers.find(r => r.entryType === entryType && this.activeOwner(r.owner));
  }
  /** The renderer an extension registered for a tool, if any. */
  rendererFor(toolName: string): ToolRenderer | undefined {
    if (this.safeMode) return undefined;
    return this.toolRenderers.find(r => r.toolName === toolName && this.activeOwner(r.owner));
  }
  emit(event: ExtensionEvent) {
    if (this.safeMode) return;
    const safe = { type: event.type, sessionId: event.sessionId, at: event.at, ...(event.status === undefined ? {} : { status: event.status }), ...(event.toolName === undefined ? {} : { toolName: event.toolName, isError: event.isError === true }), ...(event.groupId === undefined ? {} : { groupId: event.groupId }) };
    for (const id of this.subscribed) this.runtimes.get(id)?.event(safe);
  }
}
export const extensions = new ExtensionHost();
