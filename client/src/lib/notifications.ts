import { usefulHostname } from "./device-name";
import { ApiError, type Api } from "./api";
import { writable } from "svelte/store";
import { uid } from "./format";
import { isTauri } from "./tauri";
import { FOREGROUND_CHANGE, nativeBackground } from "./store/wake";
import { BRAND_ASSETS } from "./release-channel";
import { notificationRules } from "./notification-rules";
import type { NotificationSpec, NotificationStatus, NotificationTestResult } from "./notification-contract";
import { getLang, LocalizedError, t } from "./i18n";
export type Platform = "desktop" | "android" | "ios" | "web";
export interface PushRegistration { provider: "fcm" | "apns"; token: string }
/** Native mobile adapters supply registration/rotation and cold-start tap metadata. No credentials enter the SDK. */
export interface NativePushAdapter {
  register(): Promise<PushRegistration | null>;
  onTokenChanged(handler: (registration: PushRegistration) => void): Promise<() => void>;
  /** Takes these sessions' notifications out of the phone's notification shade. */
  clear?(sessionIds: string[]): Promise<void>;
  pendingTap?(): Promise<{ sessionId?: string; notificationId?: string }>;
}
const isWindows = (): boolean => /Windows/i.test(navigator.userAgent);
export function notificationPlatform(): Platform {
  if (/Android/i.test(navigator.userAgent)) return "android";
  // Real iPadOS browsers always use WebKit (never desktop Chrome/); avoid misclassifying macOS Chrome with touch emulation as iOS.
  if (/iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1 && !/Chrome\//.test(navigator.userAgent))) return "ios";
  return isTauri() ? "desktop" : "web";
}
/** What the user agent says about the operating system, for places that have nothing better (a browser, or before the native answer arrives). */
export function osFromAgent(ua: string = navigator.userAgent): string {
  return /Android/i.test(ua) ? "Android" : /iPhone|iPad|iPod/i.test(ua) ? "iOS" : /Windows/i.test(ua) ? "Windows" : /Mac OS X|Macintosh/i.test(ua) ? "macOS" : /Linux|X11/i.test(ua) ? "Linux" : "";
}
export function browserFromAgent(ua: string = navigator.userAgent): string {
  const v = (re: RegExp) => ua.match(re)?.[1];
  const pick = (name: string, re: RegExp) => { const n = v(re); return n ? `${name} ${n}` : name; };
  return /Edg\//.test(ua) ? pick("Edge", /Edg\/(\d+)/) : /Firefox\//.test(ua) ? pick("Firefox", /Firefox\/(\d+)/) : /Chrome\//.test(ua) ? pick("Chrome", /Chrome\/(\d+)/) : /Safari\//.test(ua) ? pick("Safari", /Version\/(\d+)/) : "";
}
async function androidDeviceName(): Promise<string> {
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const r = await invoke<{ name?: string } | null>("plugin:pipaya-push|device_name");
    return typeof r?.name === "string" ? r.name.trim().slice(0, 60) : "";
  } catch { return ""; }
}
/** What a device tells a server about itself so the device list can tell two of them apart. */
export interface DeviceIdentity { name: string; os: string; app: string }
/**
 * The device's own name ("my-MacBook-Air" — the hostname), what it runs ("macOS 15.1 · arm64") and which client it is ("App 0.1.42" or
 * "Chrome 126"). A browser cannot read a hostname, so it is called after its OS and browser. Computed once; the answer never changes.
 */
export function deviceIdentity(ua: string = navigator.userAgent, tauri: boolean = isTauri()): Promise<DeviceIdentity> {
  const fallbackOs = osFromAgent(ua);
  const browser = browserFromAgent(ua);
  const generic: DeviceIdentity = tauri
    ? { name: fallbackOs ? `${fallbackOs} app` : "App", os: fallbackOs, app: "App" }
    : { name: [fallbackOs, browser].filter(Boolean).join(" · ") || "Web", os: fallbackOs, app: browser || "Web" };
  if (!tauri) return Promise.resolve(generic);
  return (async () => {
    try {
      const [os, app] = await Promise.all([import("@tauri-apps/plugin-os"), import("@tauri-apps/api/app")]);
      const label = { macos: "macOS", windows: "Windows", linux: "Linux", ios: "iOS", android: "Android" }[os.type()] ?? fallbackOs;
      // A phone's hostname is just "localhost" (and never the name its owner gave it), so Android is asked for that name.
      const phone = notificationPlatform() === "android" ? await androidDeviceName() : "";
      const host = phone || usefulHostname((await os.hostname().catch(() => null))?.trim());
      const version = await app.getVersion().catch(() => "");
      return {
        name: host || generic.name,
        os: [[label, os.version()].filter(Boolean).join(" "), os.arch()].filter(Boolean).join(" · ").slice(0, 60),
        app: ["App", version].filter(Boolean).join(" "),
      };
    } catch { return generic; }
  })();
}
export { DEFAULT_ESCALATE, ESCALATE_CHOICES } from "./notification-contract";
/** Where a test notification stopped, from the server to the operating system. */
export type TestStep = "no_server" | "not_enabled" | "no_permission" | "server_unknown" | "server_refused" | "not_received" | "os_error" | "shown";
export interface TestOutcome { step: TestStep; detail?: string; server?: NotificationTestResult }
export const attended = () => typeof document !== "undefined" && document.visibilityState === "visible" && document.hasFocus() && !nativeBackground();
const ENABLED = "pipaya.notifications";
const PREVIEWS = "pipaya.notification.previews";
function previewPreference() {
  try {
    const value = localStorage.getItem(PREVIEWS);
    return value === null ? undefined : value === "1";
  } catch { return false; }
}
function privateTitle(kind: NotificationSpec["kind"], test: boolean) {
  if (test) return t("시험 알림");
  switch (kind) {
    case "task_completed": return t("작업 완료");
    case "task_failed": return t("작업 실패");
    case "user_request": return t("답변 필요");
    default: return t("새 알림");
  }
}
const DEVICE = "pipaya.notification.device";
const newDeviceId = () => typeof crypto?.randomUUID === "function" ? crypto.randomUUID() : uid();
function deviceId() {
  const id = sessionStorage.getItem(DEVICE) || newDeviceId();
  // "Duplicate tab" copies sessionStorage: the id is only kept there while the page is away (see init), so a copy of a live
  // tab gets its own.
  sessionStorage.removeItem(DEVICE);
  return id;
}
/** Presence is per window; durable push identity is supplied by a native adapter. */
export class NotificationClient {
  // On by default; only an explicit opt-out ("0") turns it off. OS permission is still requested/checked separately.
  enabled = localStorage.getItem(ENABLED) !== "0";
  // Shared across windows on this device, never synced to other devices. Read again at delivery time.
  get previews() { return previewPreference() !== false; }
  readonly previewSync = writable<"ok" | "pending" | "legacy">("ok");
  async setPreviews(on: boolean) {
    localStorage.setItem(PREVIEWS, on ? "1" : "0");
    if (!on && this.native) this.previewSync.set("pending");
    await this.heartbeat();
  }
  readonly id = isTauri() && ["android", "ios"].includes(notificationPlatform()) ? (() => {
    let id = localStorage.getItem(DEVICE);
    if (!id) { id = newDeviceId(); localStorage.setItem(DEVICE, id); }
    return id;
  })() : deviceId();
  private identityOnce?: Promise<DeviceIdentity>;
  /** Sent with every report (the server keeps the latest), but only worked out once. */
  private identity() { return this.identityOnce ??= deviceIdentity(); }
  private api: Api | null = null;
  /** The connection the user removed this device from. Reporting to it again would put the device straight back in the list. */
  private revokedOn = new Set<Api>();
  /** The other saved servers: they are reported to (never "looked at") and their notices are shown too. */
  private others = new Set<Api>();
  /** Which server the session of a shown notice lives on, for the click (the server in view may have changed by then). */
  private home = new Map<string, Api>();
  private visible: () => string[] = () => [];
  private active: () => string | null = () => null;
  private timer?: ReturnType<typeof setTimeout>;
  private pageHidden = false;
  private polling = 0;
  private generation = 0;
  private jump?: symbol;
  get looking() { return !this.pageHidden && !this.polling && !this.jump && !this.pendingSession && attended(); }
  private registration?: PushRegistration | null;
  private seen = new Set<string>();
  private taps = new Set<string>();
  private origins = new Map<string, Api>();
  private displayed = new WeakMap<Api, Map<string, number>>();
  private arrival = 0;

  private tapped(sid: string, id?: string) {
    if (id) {
      if (this.taps.has(id)) return;
      this.taps.add(id);
      if (this.taps.size > 500) this.taps.delete(this.taps.values().next().value!);
    }
    this.openSession(sid, id ? this.origins.get(id) : undefined);
  }

  private cleanup: (() => void)[] = [];
  private navigate: (sessionId: string, api?: Api) => unknown = () => {};
  private settled: () => void = () => {};
  private finishJump = () => {
    if (this.looking) { this.settled(); void this.heartbeat(); }
  };
  private pendingSession: string | null = null;
  /** Kept only until the saved servers are known; which of them has the session is then up to `navigate`. */
  private openSession(sid: string, origin = this.home.get(sid)) {
    if (!this.api && !this.others.size) { this.pendingSession = sid; return; }
    const jump = this.jump = Symbol();
    const finish = () => {
      if (this.jump !== jump) return;
      this.jump = undefined;
      this.finishJump();
    };
    try { void Promise.resolve(this.navigate(sid, origin)).then(finish, finish); }
    catch { finish(); }
  }
  private flushPending() {
    const sid = this.pendingSession;
    this.pendingSession = null;
    if (sid) this.openSession(sid);
  }
  /** Forget cached server routing for a deleted session. */
  forgetSession(sid: string) {
    if (!sid) return;
    this.home.delete(sid);
    if (this.pendingSession === sid) this.pendingSession = null;
  }
  private native?: NativePushAdapter;
  private providers: ("fcm" | "apns")[] = [];
  init(visible: () => string[], navigate: (sessionId: string, api?: Api) => unknown, native?: NativePushAdapter, active: () => string | null = () => null, settled: () => void = () => {}) {
    this.active = active; this.visible = visible; this.navigate = navigate; this.native = native; this.settled = settled;
    const generation = ++this.generation;
    const current = () => generation === this.generation;
    const keep = (dispose: () => void) => { if (current()) this.cleanup.push(dispose); else dispose(); };
    if (native?.pendingTap) {
      let sequence = 0, latestTap = 0;
      // Capture before the app's focus listeners: the old chat is still mounted while Android
      // tells us whether the user resumed normally or tapped a different conversation.
      const poll = () => {
        if (document.hidden || nativeBackground()) return;
        const order = ++sequence;
        this.polling++;
        void native.pendingTap!().then(data => {
          // A later empty poll must not lose an earlier tap. Only a newer *tap* supersedes it.
          if (!current() || !data?.sessionId || order < latestTap) return;
          latestTap = order;
          this.tapped(data.sessionId, data.notificationId);
        }).catch(() => {}).finally(() => {
          if (!current()) return;
          this.polling--; this.finishJump();
        });
      };
      window.addEventListener(FOREGROUND_CHANGE, poll, true);
      window.addEventListener("focus", poll, true);
      document.addEventListener("visibilitychange", poll, true);
      this.cleanup.push(() => {
        window.removeEventListener(FOREGROUND_CHANGE, poll, true);
        window.removeEventListener("focus", poll, true);
        document.removeEventListener("visibilitychange", poll, true);
      });
      poll();
    }
    // Looked at: every 10 s, shorter than the server's phone focus window (25 s), so a phone that stays in front keeps
    // counting as looked at. Not looked at: every 30 s, just inside the server's 45 s presence lease, so a hidden desktop
    // window still counts as the device that shows notifications without waking the radio three times as often.
    const schedule = () => {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => { void this.heartbeat(); schedule(); }, attended() ? 10_000 : 30_000);
    };
    // WebKit fires pagehide before visibilitychange, while the old page may still have focus.
    // Finish one unfocused report on navigation, then restart the timer on a back/forward restore.
    this.pageHidden = false;
    const update = () => {
      if (this.pageHidden) return;
      void this.heartbeat();
      schedule();
    };
    const hide = () => {
      if (this.pageHidden) return;
      this.pageHidden = true;
      if (!native) sessionStorage.setItem(DEVICE, this.id);
      clearTimeout(this.timer);
      void this.heartbeat();
    };
    const show = () => {
      if (!this.pageHidden) return;
      this.pageHidden = false;
      if (!native) sessionStorage.removeItem(DEVICE);
      update();
    };
    const previewChanged = (e: StorageEvent) => { if (e.key === PREVIEWS || e.key === null) update(); };
    window.addEventListener("storage", previewChanged);
    this.cleanup.push(() => window.removeEventListener("storage", previewChanged));
    window.addEventListener(FOREGROUND_CHANGE, update);
    window.addEventListener("focus", update);
    window.addEventListener("blur", update);
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", show);
    document.addEventListener("visibilitychange", update);
    this.cleanup.push(() => {
      window.removeEventListener(FOREGROUND_CHANGE, update);
      window.removeEventListener("focus", update);
      window.removeEventListener("blur", update);
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", show);
      document.removeEventListener("visibilitychange", update);
    });
    schedule();
    if (isTauri() && isWindows()) void import("@tauri-apps/api/event").then(async ev => {
      const off = await ev.listen<string>("pipaya://open-session", e => { if (e.payload) this.openSession(e.payload); });
      keep(off);
    }).catch(() => {});
    if (isTauri()) void import("@tauri-apps/plugin-notification").then(async plugin => {
      const listener = await plugin.onAction(event => {
        const sid = event.notification?.extra?.sessionId;
        const id = event.notification?.extra?.notificationId;
        if (typeof sid === "string" && sid) this.tapped(sid, typeof id === "string" ? id : undefined);
      });
      keep(() => { void listener.unregister(); });
    }).catch(() => {});
    if (native) void (async () => {
      keep(await native.onTokenChanged(reg => { if (current() && this.enabled) { this.registration = reg; void this.heartbeat(); } }));
      if (current() && this.enabled) {
        const reg = await native.register();
        if (current() && this.enabled) { this.registration = reg; await this.heartbeat(); }
      }
    })().catch(() => {});
  }
  private leaving = new Set<Api>();
  connect(api: Api | null) {
    const old = this.api;
    // Disconnect reports must follow any focused report already on the wire, including on A → B → A.
    if (old && old !== api && !this.revokedOn.has(old)) this.leaving.add(old);
    this.api = api; this.providers = []; if (api) this.revokedOn.delete(api);
    if (api) {
      notificationRules.retry(api);
      this.flushPending();
      void api.notificationStatus().then(status => { if (this.api === api) this.providers = status.providers; }).catch(() => {});
    }
    if (api || this.leaving.size) void this.heartbeat();
  }
  /** Every saved server, so notices of the ones not in view arrive too. */
  track(apis: Api[]) {
    this.others = new Set(apis);
    for (const a of this.revokedOn) if (!this.others.has(a) && a !== this.api) this.revokedOn.delete(a);
    void this.heartbeat();
    // Not inside the caller: it is still in the middle of setting up its servers.
    if (this.pendingSession && this.others.size) queueMicrotask(() => this.flushPending());
  }
  async permission(): Promise<NotificationStatus["permission"]> {
    if (isTauri()) {
      try { return await (await import("@tauri-apps/plugin-notification")).isPermissionGranted() ? "granted" : "default"; } catch { return "unsupported"; }
    }
    return typeof Notification === "undefined" ? "unsupported" : Notification.permission;
  }
  async status(): Promise<NotificationStatus> {
    return { enabled: this.enabled, permission: await this.permission(), pushConfigured: !!this.native && !!this.registration && this.providers.includes(this.registration.provider) && (this.previews || !this.api || this.previewSupport.get(this.api) === true) };
  }
  /** Called only from a user gesture in settings, never from an extension/agent. */
  async setEnabled(enabled: boolean) {
    if (enabled) {
      let granted = await this.permission() === "granted";
      if (!granted) {
        if (isTauri()) granted = await (await import("@tauri-apps/plugin-notification")).requestPermission() === "granted";
        else if (typeof Notification !== "undefined") granted = await Notification.requestPermission() === "granted";
      }
      if (!granted) throw new LocalizedError(t("운영체제 알림 권한을 허용해 주세요"));
      if (this.native) { try { this.registration = await this.native.register(); } catch { this.registration = null; } }
    }
    this.enabled = enabled; localStorage.setItem(ENABLED, enabled ? "1" : "0");
    await this.heartbeat();
  }
  /** The server dropped this device from its list ("device_revoked"): stop reporting until the app is connected again. */
  revoked(deviceId: string, api: Api | null = this.api) {
    if (deviceId === this.id && api) this.revokedOn.add(api);
  }
  private readableSession() {
    const id = this.active();
    return id && this.visible().includes(id) ? id : undefined;
  }
  /** A session was opened or marked read here: clear its notification from this phone now, and tell the server so other phones follow. */
  read(sessionId: string) {
    if (!this.looking || sessionId !== this.readableSession()) return;
    void this.native?.clear?.([sessionId]).catch(() => {});
    void this.heartbeat();
  }
  private beating?: Promise<void>;
  private beatAgain = false;
  /**
   * Reports presence. One report is in flight at a time: reports that were asked for meanwhile collapse into one more, sent after
   * the first has landed. Otherwise a slow older report ("not focused", the old session) could reach the server after a newer one
   * and the server would believe it, silencing or sending notifications for the wrong reason.
   */
  heartbeat(): Promise<void> {
    if (this.beating) { this.beatAgain = true; return this.beating; }
    const run = (async () => {
      try { do { this.beatAgain = false; await this.report(); } while (this.beatAgain); }
      finally { this.beating = undefined; }
    })();
    this.beating = run;
    return run;
  }
  private previewSupport = new WeakMap<Api, boolean>();
  private async reportTo(api: Api, presence: Parameters<Api["notificationPresence"]>[1], previews: boolean | undefined) {
    // An ordinary fetch can be cancelled as the document is unloaded. Keep the same authenticated
    // request and preview negotiation; only these small final reports need to outlive the page.
    const send = (body: typeof presence) => {
      // A preview negotiation can resume after a pause or a server/pane switch. Never replay an old read.
      if (body.focused && (!this.looking || api !== this.api || body.activeSessionId !== this.readableSession())) {
        const { activeSessionId: _, ...rest } = body;
        body = { ...rest, focused: false, visibleSessionIds: [] };
      }
      return api.notificationPresence(this.id, body, this.pageHidden || nativeBackground());
    };
    // The original endpoint rejects unknown fields. Leave untouched defaults wire-compatible.
    if (previews === undefined) { await send(presence); return; }
    try {
      // Do not offer a token to a server that might silently ignore the privacy setting.
      const probe = !previews && presence.push && !this.previewSupport.get(api);
      const ack = await send({ ...presence, previews, ...(probe ? { push: null } : {}) });
      if (ack?.previews === previews || previews) {
        this.previewSupport.set(api, ack?.previews === previews);
        if (!probe) return;
        const registered = await send({ ...presence, previews });
        if (registered?.previews === false) return;
      }
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 400)) throw e;
    }
    // A legacy server cannot redact a background push. Unregister instead, but keep local delivery.
    await send(previews ? presence : { ...presence, push: null });
    this.previewSupport.set(api, false);
  }
  private async report() {
    const open = this.api;
    const leaving = [...this.leaving];
    this.leaving.clear();
    await Promise.allSettled(leaving.map(async api => {
      if (api !== this.api && !this.others.has(api) && !this.revokedOn.has(api)) {
        await api.notificationPresence(this.id, { platform: notificationPlatform(), focused: false, enabled: this.enabled, visibleSessionIds: [] }, this.pageHidden);
      }
    }));
    const targets = [...new Set([...(open ? [open] : []), ...this.others])].filter(a => !this.revokedOn.has(a));
    if (!targets.length) { this.previewSync.set("ok"); return; }
    try {
      // Everything that has to wait comes first: what is reported is what is true at the moment of sending.
      const enabled = this.enabled && await this.permission() === "granted";
      const identity = await this.identity();
      const focused = open === this.api && this.looking;
      const active = focused ? this.readableSession() : undefined;
      if (active && open) void this.native?.clear?.([active]).catch(() => {});
      const base = { platform: notificationPlatform(), enabled, lang: getLang(), ...identity, ...(this.registration === undefined ? {} : { push: this.registration }) };
      const previews = previewPreference();
      const reports = await Promise.allSettled(targets.map(api => {
        if (api !== open && !this.others.has(api) || this.revokedOn.has(api)) return;
        // Only the server in view is looked at; the others must still notify.
        const here = api === open && api === this.api;
        // Legacy servers treat every visible id as read and withdraw all their phone notifications.
        const read = here && active ? { activeSessionId: active, visibleSessionIds: [active] } : { visibleSessionIds: [] };
        return this.reportTo(api, { ...base, focused: here && focused, ...read }, previews);
      }));
      if (this.native && previews === previewPreference()) {
        const failed = reports.some(r => r.status === "rejected");
        const legacy = targets.some(api => this.previewSupport.get(api) === false);
        this.previewSync.set(previews !== false ? "ok" : failed ? "pending" : legacy ? "legacy" : "ok");
      }
    } catch { if (this.native && !this.previews) this.previewSync.set("pending"); }
  }
  /**
   * Asks the server to send this device a notification, then reports the step where it stopped.
   * The test is shown even while the window is in front, since the person is looking at settings.
   */
  async test(): Promise<TestOutcome> {
    const api = this.api;
    if (!api) return { step: "no_server" };
    if (!this.enabled) return { step: "not_enabled" };
    if (await this.permission() !== "granted") return { step: "no_permission" };
    await this.heartbeat(); // the server only knows devices it has heard from recently
    // The SSE result can arrive before the HTTP response names its id. Never let an ordinary
    // task or a concurrent test on a different server confirm this test.
    const early = new Map<string, string | null>();
    let resolve!: (error?: string | null) => void;
    const arrived = new Promise<string | null | undefined>(done => { resolve = done; });
    const wait = setTimeout(() => resolve(), 6000);
    let server: NotificationTestResult | undefined;
    const listener = (from: Api | null, id: string, error: string | null) => {
      if (from !== api) return;
      if (!server) early.set(id, error);
      else if (!server.id || server.id === id) resolve(error);
    };
    this.testListeners.add(listener);
    try {
      server = await api.testNotification(this.id);
      if (server.status === "unknown_device") return { step: "server_unknown", server };
      if (server.status === "disabled") return { step: "not_enabled", server };
      const id = server.id ?? early.keys().next().value;
      const error = id && early.has(id) ? early.get(id) : await arrived;
      if (error === undefined) return { step: "not_received", server };
      return error === null ? { step: "shown", server } : { step: "os_error", detail: error, server };
    } catch (e) { return { step: "server_refused", detail: e instanceof Error ? e.message : String(e) }; }
    finally { clearTimeout(wait); this.testListeners.delete(listener); }
  }
  private testListeners = new Set<(from: Api | null, id: string, error: string | null) => void>();
  async receive(device: string, payload: NotificationSpec & { id: string; at: number; source?: string }, from: Api | null = this.api) {
    if (device !== this.id || this.seen.has(payload.id) || Date.now() - payload.at > 60_000) return;
    const isTest = payload.id.startsWith("test-");
    const generation = this.generation;
    const testResult = (error: string | null) => {
      if (isTest) for (const listener of this.testListeners) listener(from, payload.id, error);
    };
    if (!this.enabled && !isTest) return;
    this.seen.add(payload.id);
    if (this.seen.size > 500) {
      const oldest = this.seen.values().next().value!;
      this.seen.delete(oldest); this.origins.delete(oldest);
    }
    // SSE is ordered; async permission and native imports are not. A newer successful display wins
    // over an older pending display on the same server and session, even for tied timestamps.
    const order = ++this.arrival;
    const sid = payload.sessionId;
    const latest = from && sid && !isTest ? this.displayed.get(from) ?? new Map<string, number>() : undefined;
    if (latest && from) this.displayed.set(from, latest);
    // Never buzz for an old frame after a permission prompt, native import or foreground switch.
    const skip = () => {
      if (generation !== this.generation) return true;
      if (isTest) return false;
      if (!this.enabled || Date.now() - payload.at > 60_000) return true;
      const superseded = sid && (latest?.get(sid) ?? 0) > order;
      if (!superseded && (from !== this.api || !this.looking)) return false;
      void from?.notificationReceived(payload.id).catch(() => {});
      return true;
    };
    if (skip()) return;
    if (await this.permission() !== "granted") { testResult("permission"); return; }
    // Also guard against older servers, other tabs changing the setting and messages already in flight.
    const text = () => this.previews ? { title: payload.title, body: payload.body } : { title: privateTitle(payload.kind, isTest), body: undefined };
    try {
      if (isTauri() && isWindows()) {
        // Our own toast: clicking it raises the window and opens the session (the plugin's toast has no click handler).
        const { invoke } = await import("@tauri-apps/api/core");
        if (skip()) return;
        const { title, body } = text();
        await invoke("show_toast", { title, body: body ?? null, sessionId: payload.sessionId ?? null });
      } else if (isTauri()) {
        const plugin = await import("@tauri-apps/plugin-notification");
        // "ic_stat_pipaya" is the status-bar glyph made by scripts/make-icons.py; Android's own default is a generic "i" bubble
        // macOS/Linux report no click, so tapping the notification only raises the app. Guessing the click from a later
        // window focus also hijacked plain app switches (Cmd+Tab, Dock) and moved away from the session being worked on.
        if (skip()) return;
        plugin.sendNotification({ ...text(), icon: "ic_stat_pipaya", extra: { sessionId: payload.sessionId ?? "", notificationId: payload.id }, autoCancel: true });
      } else {
        if (skip()) return;
        const { title, body } = text();
        const notification = new Notification(title, { body, tag: payload.sessionId ?? payload.id, icon: `${BRAND_ASSETS}/notification.png` });
        notification.onclick = () => { window.focus(); if (payload.sessionId) this.openSession(payload.sessionId, from ?? undefined); notification.close(); };
      }
    } catch (e) { testResult(e instanceof Error ? e.message : String(e)); return; }
    if (from && sid) {
      this.origins.set(payload.id, from);
      if (!latest || order > (latest.get(sid) ?? 0)) {
        latest?.delete(sid); latest?.set(sid, order);
        if (latest && latest.size > 500) latest.delete(latest.keys().next().value!);
        this.home.set(sid, from);
      }
    }
    testResult(null);
    await from?.notificationReceived(payload.id).catch(() => {});
  }
  stop() {
    this.generation++; this.polling = 0; this.pageHidden = true; this.jump = undefined; this.pendingSession = null;
    clearTimeout(this.timer);
    for (const fn of this.cleanup.splice(0)) fn();
    this.connect(null);
  }
}

export const notifications = new NotificationClient();
