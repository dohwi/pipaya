import { beforeEach, describe, expect, test } from "bun:test";

/** A minimal browser: enough for NotificationClient to run unattended (no DOM, no Tauri). */
const listeners = new Map<string, Set<() => void>>();
const store = (): Storage => { const m = new Map<string, string>(); return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, String(v)), removeItem: (k: string) => void m.delete(k), clear: () => m.clear(), key: () => null, length: 0 } as Storage; };
const state = { visible: "hidden" as "hidden" | "visible", focus: false, permission: "granted" };
const shown: { title: string; body?: string; tag?: string; icon?: string; click?: () => void }[] = [];
Object.assign(globalThis, {
  localStorage: store(), sessionStorage: store(),
  navigator: { userAgent: "Linux x86_64", platform: "Linux", maxTouchPoints: 0 },
  document: { documentElement: {}, get visibilityState() { return state.visible; }, hasFocus: () => state.focus, addEventListener: (n: string, f: () => void) => { (listeners.get(n) ?? listeners.set(n, new Set()).get(n)!).add(f); }, removeEventListener: (n: string, f: () => void) => void listeners.get(n)?.delete(f) },
  window: { addEventListener: (n: string, f: () => void) => { (listeners.get(`w:${n}`) ?? listeners.set(`w:${n}`, new Set()).get(`w:${n}`)!).add(f); }, removeEventListener: (n: string, f: () => void) => void listeners.get(`w:${n}`)?.delete(f), focus: () => {} },
  Notification: class { static get permission() { return state.permission; } static requestPermission = async () => state.permission; onclick: (() => void) | null = null; constructor(public title: string, o?: { body?: string; tag?: string; icon?: string }) { const rec: { title: string; body?: string; tag?: string; icon?: string; click?: () => void } = { title, body: o?.body, tag: o?.tag, icon: o?.icon }; shown.push(rec); Object.defineProperty(this, "onclick", { set: (f: () => void) => { rec.click = f; } }); } close() {} },
});
const { NotificationClient } = await import("../src/lib/notifications");
const { ApiError } = await import("../src/lib/api");
const { t } = await import("../src/lib/i18n");
const { get } = await import("svelte/store");
const { BRAND_ASSETS } = await import("../src/lib/release-channel");

function fakeApi() {
  const calls = { presence: [] as { focused: boolean; enabled: boolean; previews?: boolean }[], received: [] as string[] };
  return {
    calls,
    api: {
      notificationPresence: async (_id: string, p: { focused: boolean; enabled: boolean; previews?: boolean }) => { calls.presence.push(p); return { ok: true, previews: p.previews }; },
      notificationReceived: async (id: string) => void calls.received.push(id),
      testNotification: async () => ({ status: "sent", pushConfigured: false, providers: [], hasToken: false }),
      notificationStatus: async () => ({ pushConfigured: true, providers: ["fcm"] }),
    } as any,
  };
}
const payload = (id: string, over: object = {}) => ({ id, at: Date.now(), source: "pipaya", title: "Task completed", kind: "task_completed", sessionId: "s1", ...over });
beforeEach(() => { state.visible = "hidden"; state.focus = false; state.permission = "granted"; shown.length = 0; localStorage.clear(); });

describe("notification client", () => {
  test("a notice addressed to this device is shown, and the server is told it was shown", async () => {
    const c = new NotificationClient(); const { api, calls } = fakeApi(); c.connect(api); await c.setEnabled(true);
    await c.receive(c.id, payload("n1"));
    expect(shown).toHaveLength(1); expect(calls.received).toEqual(["n1"]);
    expect(shown[0]?.icon).toBe(`${BRAND_ASSETS}/notification.png`);
  });

  test("private previews apply across tabs, reloads and servers, including unredacted legacy notices", async () => {
    const c = new NotificationClient(), tab = new NotificationClient(), view = fakeApi(), back = fakeApi();
    const opened: string[] = [];
    c.init(() => [], sid => opened.push(sid)); c.connect(view.api); c.track([view.api, back.api]);
    await c.heartbeat();
    expect(c.previews).toBe(true);
    expect(view.calls.presence.at(-1)).not.toHaveProperty("previews");
    await c.setPreviews(false);
    expect(view.calls.presence.at(-1)?.previews).toBe(false);
    expect(back.calls.presence.at(-1)?.previews).toBe(false);
    expect(new NotificationClient().previews).toBe(false);
    await c.receive(c.id, payload("private1", { title: "private chat", body: "private answer" }), back.api);
    await tab.receive(tab.id, payload("private2", { kind: "task_failed", body: "private error" }));
    await c.receive(c.id, payload("private3", { kind: "user_request", body: "private question" }));
    await c.receive(c.id, payload("private4", { kind: "info", source: "ext", title: "private extension", body: "private body" }));
    await c.receive(c.id, payload("test-5", { body: "private body" }));
    expect(shown.map(n => n.title)).toEqual([t("작업 완료"), t("작업 실패"), t("답변 필요"), t("새 알림"), t("시험 알림")]);
    expect(shown.every(n => n.body === undefined)).toBe(true);
    shown[0]!.click!(); expect(opened).toEqual(["s1"]);
    expect(back.calls.received).toEqual(["private1"]);
    await c.setPreviews(true);
    expect(back.calls.presence.at(-1)?.previews).toBe(true);
    await tab.receive(tab.id, payload("restored", { title: "chat", body: "answer" }));
    expect(shown.at(-1)).toMatchObject({ title: "chat", body: "answer" });
    c.stop();
  });

  test("legacy servers lose push registration, while local delivery and upgraded servers keep working", async () => {
    const c = new NotificationClient(), { api } = fakeApi();
    const calls: { previews?: boolean; push?: unknown }[] = [];
    let mode = "offline";
    api.notificationPresence = async (_id: string, p: { previews?: boolean; push?: unknown }) => {
      calls.push(p);
      if (mode === "offline") throw new Error("offline");
      if (mode === "strict" && p.previews !== undefined) throw new ApiError(400, "invalid_request", "legacy");
      return mode === "new" ? { ok: true, previews: p.previews } : { ok: true };
    };
    const push = { provider: "fcm" as const, token: "test" };
    let rotate!: (reg: typeof push) => void;
    c.init(() => [], () => {}, { register: async () => push, onTokenChanged: async fn => { rotate = fn; return () => {}; } });
    try {
      c.connect(api); await c.setPreviews(false);
      expect(c.previews).toBe(false); expect(get(c.previewSync)).toBe("pending");
      for (mode of ["strict", "no-ack"]) {
        calls.length = 0;
        rotate(push); await c.heartbeat();
        expect(calls.some(call => !!call.push)).toBe(false);
        expect(calls.at(-1)).toMatchObject({ push: null, enabled: true });
        expect(calls.at(-1)).not.toHaveProperty("previews");
        expect(get(c.previewSync)).toBe("legacy");
        expect((await c.status()).pushConfigured).toBe(false);
      }
      mode = "new"; await c.heartbeat();
      expect(calls.at(-1)).toMatchObject({ push, previews: false });
      expect(get(c.previewSync)).toBe("ok");
      expect((await c.status()).pushConfigured).toBe(true);
      mode = "strict"; await c.setPreviews(true);
      expect(calls.at(-1)).toMatchObject({ push });
      expect(calls.at(-1)).not.toHaveProperty("previews");
    } finally { c.stop(); }
  });

  test("a notice addressed to another device is ignored", async () => {
    const c = new NotificationClient(); const { api, calls } = fakeApi(); c.connect(api); await c.setEnabled(true);
    await c.receive("someone-else", payload("n2"));
    expect(shown).toHaveLength(0); expect(calls.received).toEqual([]);
  });

  test("looking at the app: no OS notice, but the server is told so the phone is not pushed", async () => {
    const c = new NotificationClient(); const { api, calls } = fakeApi(); c.connect(api); await c.setEnabled(true);
    state.visible = "visible"; state.focus = true;
    await c.receive(c.id, payload("n3"));
    expect(shown).toHaveLength(0); expect(calls.received).toEqual(["n3"]);
  });

  test("the same notice twice is shown once; a stale one (over a minute old) is not shown", async () => {
    const c = new NotificationClient(); const { api } = fakeApi(); c.connect(api); await c.setEnabled(true);
    await c.receive(c.id, payload("n4")); await c.receive(c.id, payload("n4"));
    await c.receive(c.id, payload("n5", { at: Date.now() - 61_000 }));
    expect(shown).toHaveLength(1);
  });

  test("switched off, or permission taken away: nothing is shown", async () => {
    const c = new NotificationClient(); const { api } = fakeApi(); c.connect(api);
    await c.receive(c.id, payload("n6")); expect(shown).toHaveLength(1); // on by default
    await c.setEnabled(false);
    await c.receive(c.id, payload("n6b")); expect(shown).toHaveLength(1); // switched off
    await c.setEnabled(true); state.permission = "denied";
    await c.receive(c.id, payload("n7")); expect(shown).toHaveLength(1);
  });

  test("background delivery and reconnect cannot read a split group, even with stale WebView focus", async () => {
    const c = new NotificationClient(), { api, calls } = fakeApi();
    const opened: string[] = [], cleared: string[] = [];
    const shell = window as Window & { __pipayaForeground?: boolean };
    state.visible = "visible"; state.focus = true;
    shell.__pipayaForeground = false;
    let active: string | null = "a";
    c.init(() => ["a", "b"], sid => opened.push(sid), {
      register: async () => null, onTokenChanged: async () => () => {},
      clear: async ids => { cleared.push(...ids); },
    }, () => active);
    try {
      c.connect(api);
      for (const sessionId of ["a", "b"]) {
        await c.receive(c.id, payload(`p-${sessionId}`, { sessionId }));
        c.read(sessionId);
        for (const f of listeners.get("w:focus") ?? []) f();
        await c.heartbeat();
      }
      expect(opened).toEqual([]);
      expect(shown.map(n => n.tag)).toEqual(["a", "b"]);
      expect(cleared).toEqual([]);
      expect(calls.presence.length).toBeGreaterThan(0);
      for (const p of calls.presence) {
        expect(p).toMatchObject({ focused: false, visibleSessionIds: [] });
        expect(p).not.toHaveProperty("activeSessionId");
      }
      shell.__pipayaForeground = true;
      for (const f of listeners.get("w:pipaya:foreground") ?? []) f();
      await Bun.sleep(0);
      expect(calls.presence.at(-1)).toMatchObject({ focused: true, activeSessionId: "a", visibleSessionIds: ["a"] });
      expect(cleared).toEqual(["a"]);
      active = null; // a terminal has focus: no implicit legacy read of both panes
      await c.heartbeat();
      expect(calls.presence.at(-1)).toMatchObject({ visibleSessionIds: [] });
      expect(cleared).toEqual(["a"]);
    } finally { c.stop(); delete shell.__pipayaForeground; }
  });

  test("a delayed preview retry cannot replay a focused read after Android pauses", async () => {
    const c = new NotificationClient(), { api } = fakeApi();
    const reports: { focused: boolean; activeSessionId?: string; visibleSessionIds: string[] }[] = [];
    const shell = window as Window & { __pipayaForeground?: boolean };
    state.visible = "visible"; state.focus = true;
    api.notificationPresence = async (_: string, p: typeof reports[number]) => {
      reports.push(p);
      if (reports.length === 1) {
        shell.__pipayaForeground = false;
        throw new ApiError(400, "invalid_request", "legacy");
      }
    };
    c.init(() => ["a"], () => {}, undefined, () => "a");
    try {
      await c.setPreviews(true);
      c.connect(api); await c.heartbeat();
      expect(reports[0]).toMatchObject({ focused: true, activeSessionId: "a" });
      expect(reports[1]).toMatchObject({ focused: false, visibleSessionIds: [] });
      expect(reports[1]).not.toHaveProperty("activeSessionId");
    } finally { c.stop(); delete shell.__pipayaForeground; }
  });

  test("switching or disconnecting cannot let a late focused report win on the old server", async () => {
    for (const next of [null, fakeApi().api]) {
      const c = new NotificationClient(), { api } = fakeApi();
      const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      const landed: boolean[] = [];
      api.notificationPresence = async (_: string, p: { focused: boolean }) => {
        if (p.focused) { started.resolve(); await release.promise; }
        landed.push(p.focused);
      };
      state.visible = "visible"; state.focus = true;
      c.connect(api); await started.promise;
      c.connect(next); release.resolve(); await c.heartbeat(); c.stop();
      expect(landed).toEqual([true, false]);
    }
  });

  test("a notice waiting for OS permission rechecks focus, its server and age before buzzing", async () => {
    const c = new NotificationClient(), view = fakeApi(), other = fakeApi();
    c.connect(view.api); await c.heartbeat();
    const wait = Promise.withResolvers<"granted">();
    c.permission = () => wait.promise;
    const recent = payload("recent"), old = payload("old");
    const pending = [c.receive(c.id, recent), c.receive(c.id, old, other.api), c.receive(c.id, payload("elsewhere"), other.api)];
    old.at -= 61_000;
    state.visible = "visible"; state.focus = true;
    wait.resolve("granted"); await Promise.all(pending); c.stop();
    expect(shown).toHaveLength(1);
    expect(view.calls.received).toEqual(["recent"]);
    expect(other.calls.received).toEqual(["elsewhere"]);
  });

  test("a slow permission result never replaces a newer session notice or delays another chat", async () => {
    const c = new NotificationClient(), first = fakeApi(), other = fakeApi();
    const wait = Promise.withResolvers<"granted">();
    c.permission = () => wait.promise;
    const at = Date.now();
    const old = c.receive(c.id, payload("old", { title: "old", at }), first.api);
    c.permission = async () => "granted";
    await c.receive(c.id, payload("different chat", { sessionId: "s2", title: "different chat", at }), first.api);
    await c.receive(c.id, payload("other server", { title: "other server", at }), other.api);
    await c.receive(c.id, payload("new", { title: "new", at }), first.api);
    wait.resolve("granted"); await old;
    expect(shown.map(s => s.title)).toEqual(["different chat", "other server", "new"]);
    expect(first.calls.received.sort()).toEqual(["different chat", "new", "old"]);
    expect(other.calls.received).toEqual(["other server"]);
  });

  test("resuming by notification never acknowledges the old conversation while resolving the destination", async () => {
    const c = new NotificationClient(), { api, calls } = fakeApi();
    const cleared: string[] = [], wait = Promise.withResolvers<void>();
    let active = "old";
    const tap = Promise.withResolvers<{ sessionId?: string; notificationId?: string }>();
    c.init(() => [active], async sid => { await wait.promise; active = sid; }, {
      register: async () => null, onTokenChanged: async () => () => {},
      pendingTap: () => tap.promise,
      clear: async ids => { cleared.push(...ids); },
    }, () => active);
    try {
      c.connect(api); await c.heartbeat();
      state.visible = "visible"; state.focus = true;
      for (const f of listeners.get("w:focus") ?? []) f();
      await c.heartbeat();
      expect(c.looking).toBe(false);
      expect(cleared).toEqual([]);
      tap.resolve({ sessionId: "next", notificationId: "tap" });
      await Bun.sleep(0); await c.heartbeat();
      expect(cleared).toEqual([]);
      expect(calls.presence.at(-1)).not.toHaveProperty("activeSessionId");
      wait.resolve(); await Bun.sleep(0); await c.heartbeat();
      expect(cleared.length).toBeGreaterThan(0);
      expect(cleared.every(id => id === "next")).toBe(true);
    } finally { wait.resolve(); c.stop(); }
  });

  test("a repeated native tap signal only opens once, without swallowing later taps", async () => {
    const c = new NotificationClient(), { api } = fakeApi(), opened: string[] = [];
    let id = "a";
    c.init(() => [], sid => opened.push(sid), {
      register: async () => null, onTokenChanged: async () => () => {},
      pendingTap: async () => ({ sessionId: id, notificationId: id }),
    });
    try {
      c.connect(api); await c.heartbeat();
      for (id of ["a", "a", "b", "a"]) {
        for (const f of listeners.get("w:pipaya:foreground") ?? []) f();
        await Bun.sleep(0);
      }
      expect(opened).toEqual(["a", "b"]);
    } finally { c.stop(); }
  });

  test("reports never overtake each other: a slow older one cannot land after a newer one", async () => {
    const c = new NotificationClient(); const sent: boolean[] = []; let release!: () => void;
    const api = { notificationPresence: async (_id: string, p: { focused: boolean }) => { sent.push(p.focused); if (sent.length === 1) await new Promise<void>((r) => { release = r; }); }, notificationStatus: async () => ({ pushConfigured: false, providers: [] }) } as any;
    c.connect(api); await new Promise((r) => setTimeout(r, 20)); // first report (unfocused) is stuck in flight
    state.visible = "visible"; state.focus = true;
    const a = c.heartbeat(), b = c.heartbeat();
    await new Promise((r) => setTimeout(r, 20)); expect(sent).toEqual([false]); // nothing is sent while the older one is in flight
    release(); await Promise.all([a, b]);
    expect(sent).toEqual([false, true]); // one follow-up, carrying the state at that moment
  });

  test("the app reports whether it is being looked at, and says so the moment it is", async () => {
    const c = new NotificationClient(); const { api, calls } = fakeApi(); c.init(() => [], () => {}); c.connect(api); await c.setEnabled(true);
    const before = calls.presence.length;
    state.visible = "visible"; state.focus = true;
    for (const f of listeners.get("w:focus") ?? []) f();
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.presence.length).toBeGreaterThan(before);
    expect(calls.presence.at(-1)!.focused).toBe(true);
    c.stop();
  });

  test("pagehide sends one unfocused keepalive before visibility changes, and pageshow resumes normal reports", async () => {
    const reports: [boolean, boolean][] = [];
    const api = { ...fakeApi().api, notificationPresence: async (_: string, p: { focused: boolean }, keepalive: boolean) => {
      reports.push([p.focused, keepalive]); return { ok: true };
    } };
    const fire = async (event: string) => {
      for (const f of listeners.get(event) ?? []) f();
      await new Promise(r => setTimeout(r, 0));
    };
    const c = new NotificationClient();
    state.visible = "visible"; state.focus = true;
    c.init(() => [], () => {});
    try {
      c.connect(api);
      await c.heartbeat();
      reports.length = 0;
      await fire("w:pagehide"); // WebKit still reports a visible and focused document here
      expect(c.looking).toBe(false);
      state.visible = "hidden";
      await fire("visibilitychange"); await fire("w:blur");
      expect(reports).toEqual([[false, true]]);
      state.visible = "visible";
      await fire("w:pageshow");
      expect(c.looking).toBe(true);
      state.focus = false;
      await fire("w:blur");
      expect(reports).toEqual([[false, true], [true, false], [false, false]]);
    } finally { c.stop(); }
    expect(listeners.get("w:pageshow")?.size).toBe(0);
    expect(listeners.get("w:pagehide")?.size).toBe(0);
  });

  test("pagehide queues behind a slow report without letting the old focus state win", async () => {
    let release!: () => void;
    const slow = new Promise<void>(resolve => { release = resolve; });
    const reports: [boolean, boolean][] = [];
    const api = { ...fakeApi().api, notificationPresence: async (_: string, p: { focused: boolean }, keepalive: boolean) => {
      reports.push([p.focused, keepalive]);
      if (reports.length === 1) await slow;
      return { ok: true };
    } };
    const c = new NotificationClient();
    state.visible = "visible"; state.focus = true;
    c.init(() => [], () => {});
    try {
      c.connect(api);
      await new Promise(r => setTimeout(r, 0));
      for (const f of listeners.get("w:pagehide") ?? []) f();
      await new Promise(r => setTimeout(r, 0));
      expect(reports).toEqual([[true, false]]);
      release();
      await new Promise(r => setTimeout(r, 0));
      expect(reports).toEqual([[true, false], [false, true]]);
    } finally { release(); c.stop(); }
  });

  test("presence is re-sent every 10 s while looked at and every 30 s while hidden (inside the server's 45 s lease)", async () => {
    const delays: number[] = [];
    const real = globalThis.setTimeout;
    globalThis.setTimeout = ((fn: () => void, ms?: number) => { if (ms === 10_000 || ms === 30_000) delays.push(ms); return real(fn, ms); }) as typeof setTimeout;
    try {
      const c = new NotificationClient(); c.init(() => [], () => {});
      expect(delays.at(-1)).toBe(30_000);
      state.visible = "visible"; state.focus = true;
      for (const f of listeners.get("w:focus") ?? []) f();
      expect(delays.at(-1)).toBe(10_000);
      c.stop();
    } finally { globalThis.setTimeout = real; }
  });

  test("a notice from a server not in view is shown even while the app is looked at, and its click names that server", async () => {
    const c = new NotificationClient(); const open = fakeApi(), other = fakeApi();
    const opened: { sid: string; api?: unknown }[] = [];
    c.init(() => [], (sid, api) => void opened.push({ sid, api }));
    c.connect(open.api); c.track([open.api, other.api]); await c.setEnabled(true);
    state.visible = "visible"; state.focus = true;
    await c.receive(c.id, payload("bg1", { sessionId: "sx" }), other.api);
    expect(shown).toHaveLength(1); expect(other.calls.received).toEqual(["bg1"]); expect(open.calls.received).toEqual([]);
    shown[0]!.click!();
    expect(opened).toEqual([{ sid: "sx", api: other.api }]);
    c.stop();
  });

  test("a click while switching servers keeps the notice's own server, and one before any server is known waits", async () => {
    const c = new NotificationClient(); const open = fakeApi(), other = fakeApi();
    const opened: { sid: string; api?: unknown }[] = [];
    c.init(() => [], (sid, api) => void opened.push({ sid, api }));
    (c as any).openSession("early"); expect(opened).toEqual([]);
    c.track([open.api, other.api]); expect(opened).toEqual([]);
    await Promise.resolve(); expect(opened.splice(0)).toEqual([{ sid: "early", api: undefined }]);
    c.connect(open.api); await c.setEnabled(true);
    await c.receive(c.id, payload("v1", { sessionId: "mine" }));
    await c.receive(c.id, payload("v2", { sessionId: "theirs" }), other.api);
    c.connect(null); shown[1]!.click!();
    c.connect(other.api); shown[0]!.click!();
    expect(opened).toEqual([{ sid: "theirs", api: other.api }, { sid: "mine", api: open.api }]);
    c.stop();
  });

  test("a browser notice click keeps its server when a second server reports the same session id", async () => {
    const c = new NotificationClient(), left = fakeApi(), right = fakeApi();
    const opened: unknown[] = [];
    c.init(() => [], (_, api) => opened.push(api)); c.connect(left.api); c.track([left.api, right.api]);
    try {
      await c.receive(c.id, payload("left"), left.api);
      await c.receive(c.id, payload("right"), right.api);
      shown[0]!.click!(); shown[1]!.click!();
      expect(opened[0]).toBe(left.api); expect(opened[1]).toBe(right.api);
    } finally { c.stop(); }
  });

  test("presence goes to every tracked server, and only the one in view is looked at", async () => {
    const c = new NotificationClient(); const open = fakeApi(), other = fakeApi();
    c.connect(open.api); c.track([open.api, other.api]); await c.setEnabled(true);
    state.visible = "visible"; state.focus = true;
    open.calls.presence.length = 0; other.calls.presence.length = 0;
    await c.heartbeat();
    expect(open.calls.presence.at(-1)!.focused).toBe(true);
    expect(other.calls.presence.at(-1)!.focused).toBe(false);
  });

  test("turning notifications on without OS permission is refused with a message", async () => {
    const c = new NotificationClient(); const { api } = fakeApi(); c.connect(api); await c.setEnabled(false); state.permission = "denied";
    await expect(c.setEnabled(true)).rejects.toThrow();
    expect(c.enabled).toBe(false);
  });

  test("a test notification is shown even when the window is in front", async () => {
    const c = new NotificationClient(); const { api } = fakeApi(); c.connect(api); await c.setEnabled(true);
    state.visible = "visible"; state.focus = true;
    await c.receive(c.id, payload("test-1"));
    expect(shown).toHaveLength(1);
  });

  test("a test is reported as shown once this device receives it", async () => {
    const c = new NotificationClient(); const { api } = fakeApi(); c.connect(api); await c.setEnabled(true);
    (api as any).testNotification = async () => { setTimeout(() => void c.receive(c.id, payload("test-2")), 5); return { status: "sent", pushConfigured: false, providers: [], hasToken: false }; };
    const r = await c.test();
    expect(r.step).toBe("shown"); expect(shown).toHaveLength(1);
  });

  test("only the matching test frame confirms OS delivery, even before the HTTP response", async () => {
    const c = new NotificationClient(), { api } = fakeApi(); c.connect(api);
    api.testNotification = async () => {
      await c.receive(c.id, payload("normal"));
      await c.receive(c.id, payload("test-previous"));
      state.permission = "denied";
      await c.receive(c.id, payload("test-current"));
      state.permission = "granted";
      return { status: "sent", id: "test-current", pushConfigured: false, providers: [], hasToken: false };
    };
    try { expect((await c.test()).step).toBe("os_error"); } finally { c.stop(); }
  });
  test("a stale polling result cannot navigate after the application stops", async () => {
    const c = new NotificationClient(), { api } = fakeApi(), opened: string[] = [];
    const wait = Promise.withResolvers<{ sessionId: string }>();
    c.init(() => [], sid => opened.push(sid), { register: async () => null, onTokenChanged: async () => () => {}, pendingTap: () => wait.promise });
    c.connect(api); c.track([api]); await c.heartbeat(); c.stop();
    wait.resolve({ sessionId: "old" }); await Bun.sleep(0);
    expect(opened).toEqual([]);
  });
  test("an earlier foreground poll cannot override a later notification tap", async () => {
    const c = new NotificationClient(), { api } = fakeApi(), opened: string[] = [];
    const wait = Promise.withResolvers<{ sessionId: string }>(); let count = 0;
    state.visible = "visible"; state.focus = true;
    c.init(() => [], sid => opened.push(sid), { register: async () => null, onTokenChanged: async () => () => {},
      pendingTap: async () => ++count === 1 ? wait.promise : { sessionId: "new" } });
    try {
      c.connect(api); await c.heartbeat();
      for (const f of listeners.get("w:focus") ?? []) f();
      await Bun.sleep(0); wait.resolve({ sessionId: "old" }); await Bun.sleep(0);
      expect(opened).toEqual(["new"]);
      expect(c.looking).toBe(true);
    } finally { c.stop(); }
  });

  test("a test names the step that stopped it", async () => {
    const off = new NotificationClient(); const a = fakeApi(); off.connect(a.api); await off.setEnabled(false);
    expect((await off.test()).step).toBe("not_enabled");
    const none = new NotificationClient(); expect((await none.test()).step).toBe("no_server");
    const c = new NotificationClient(); const { api } = fakeApi(); c.connect(api); await c.setEnabled(true);
    (api as any).testNotification = async () => ({ status: "unknown_device", pushConfigured: false, providers: [], hasToken: false });
    expect((await c.test()).step).toBe("server_unknown");
    (api as any).testNotification = async () => { throw new Error("404"); };
    expect((await c.test()).step).toBe("server_refused");
    state.permission = "denied";
    expect((await c.test()).step).toBe("no_permission");
  });

  test("the server is told which language this device reads, so a push written while the app is closed matches it", async () => {
    const c = new NotificationClient(); const { api, calls } = fakeApi(); c.connect(api); await c.setEnabled(true);
    await c.heartbeat();
    expect(["ko", "en"]).toContain((calls.presence.at(-1) as any).lang);
  });

  test("a notice from the server is shown exactly as it was written there", async () => {
    const c = new NotificationClient(); const { api } = fakeApi(); c.connect(api); await c.setEnabled(true);
    await c.receive(c.id, payload("n9", { title: "✅ 작업 완료 · 로그인 버그", body: "토큰 갱신을 고쳤습니다" }));
    expect(shown[0]!.title).toBe("✅ 작업 완료 · 로그인 버그");
  });
});

describe("device list identity", () => {
  test("a browser is called after its OS and browser, and reports both versions", async () => {
    const { deviceIdentity } = await import("../src/lib/notifications");
    expect(await deviceIdentity("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36 Edg/126.0.2592.87", false))
      .toEqual({ name: "Windows · Edge 126", os: "Windows", app: "Edge 126" });
    expect(await deviceIdentity("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/17.4 Safari/605.1.15", false))
      .toEqual({ name: "macOS · Safari 17", os: "macOS", app: "Safari 17" });
    expect(await deviceIdentity("", false)).toEqual({ name: "Web", os: "", app: "Web" });
  });
  test("an app that cannot reach the native side falls back to what the user agent says", async () => {
    const { deviceIdentity } = await import("../src/lib/notifications");
    expect(await deviceIdentity("Mozilla/5.0 (Linux; Android 14; SM-S938B) AppleWebKit/537.36 Chrome/126 Mobile Safari/537.36", true))
      .toEqual({ name: "Android app", os: "Android", app: "App" });
  });
  test("a removed device stops reporting to that server, and starts again once connected anew", async () => {
    const calls: unknown[] = [];
    const first = { notificationPresence: async (_id: string, p: unknown) => void calls.push(p), notificationStatus: async () => ({ pushConfigured: false, providers: [] }) } as never;
    const second = { notificationPresence: async (_id: string, p: unknown) => void calls.push(p), notificationStatus: async () => ({ pushConfigured: false, providers: [] }) } as never;
    const client = new NotificationClient();
    client.connect(first); await client.heartbeat(); const before = calls.length;
    client.revoked("someone-else"); await client.heartbeat(); expect(calls.length).toBe(before + 1);
    client.revoked(client.id); await client.heartbeat(); expect(calls.length).toBe(before + 1);
    client.connect(second); await client.heartbeat(); expect(calls.length).toBeGreaterThan(before + 1);
    client.stop();
  });

  test("a server not in view is still reported to (never as looked at), and its notice is shown", async () => {
    const view = fakeApi(), back = fakeApi();
    const c = new NotificationClient(); c.connect(view.api); await c.setEnabled(true);
    c.track([view.api, back.api]); await c.heartbeat();
    state.visible = "visible"; state.focus = true; await c.heartbeat();
    expect(back.calls.presence.length).toBeGreaterThan(0);
    expect(back.calls.presence.every((p) => p.focused === false && p.enabled)).toBe(true);
    await c.receive(c.id, payload("bg1"), back.api);
    expect(shown).toHaveLength(1); expect(back.calls.received).toEqual(["bg1"]);
  });
});
