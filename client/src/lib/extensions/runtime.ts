import type { ExtensionPackage } from "./schema";
import { LocalizedError, t } from "../i18n";

/** A code extension never executes in the application realm. The opaque-origin
 * frame owns a Worker; its CSP is inherited by the blob worker (no network).
 * Only this private MessagePort reaches the capability-checked host. */
const WORKER = `
const pending = new Map(), handlers = new Map(), listeners = new Set(), serverListeners = new Set();
let seq = 0;
const panelTokens = new Map();
// Calls that wait on the network or on the user get longer than the 5 s default; the host bounds each of them itself.
const SLOW = {
  'net.fetch': 65000, 'serverApi.request': 35000, 'http.getJson': 35000, 'http.requestJson': 35000,
  'server.call': 25000, 'server.entries': 25000, 'server.list': 25000,
  'session.send': 35000, 'session.abort': 20000,
  'panes.send': 35000, 'panes.compact': 310000, 'panes.create': 25000, 'panes.close': 25000,
  'panes.createGroup': 25000, 'panes.setLayout': 25000, 'panes.split': 25000, 'panes.fork': 25000, 'panes.abort': 20000,
  'configuration.read': 25000, 'configuration.apply': 35000, 'configuration.applyBackground': 35000, 'configuration.export': 25000, 'configuration.restore': 35000,
  'dialog.confirm': 600000, 'dialog.select': 600000, 'dialog.input': 600000
};
function rpc(method, ...args) {
  const id = ++seq;
  if (pending.size >= 100) return Promise.reject(new Error('Too many pending requests'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('SDK request timed out')); }, SLOW[method] || 5000);
    pending.set(id, { resolve, reject, timer });
    postMessage({ type: 'request', id, method, args });
  });
}
async function register(method, spec, handler) {
  if (typeof handler !== 'function') throw new Error('A handler is required');
  const token = String(++seq);
  handlers.set(token, handler);
  try { await rpc(method, spec, token); } catch (e) { handlers.delete(token); throw e; }
  return token;
}
const sdk = Object.freeze({
  version: 1,
  commands: Object.freeze({ register: (spec, fn) => register('commands.register', spec, fn) }),
  composer: Object.freeze({ setText: text => rpc('composer.setText', text), registerAction: (spec, fn) => register('composer.registerAction', spec, fn) }),
  ui: Object.freeze({
    registerPanel: async (spec, fn) => { const token = await register('ui.registerPanel', spec, fn); panelTokens.set(spec.id, token); },
    update: (id, view, options) => options === undefined ? rpc('ui.update', id, view) : rpc('ui.update', id, view, options),
    open: id => rpc('ui.open', id),
    close: id => rpc('ui.close', id),
    place: (id, layout) => rpc('ui.place', id, layout),
    remove: async id => { await rpc('ui.remove', id); handlers.delete(panelTokens.get(id)); panelTokens.delete(id); }
  }),
  navbar: Object.freeze({ set: (id, spec) => rpc('navbar.set', id, spec), remove: id => rpc('navbar.remove', id) }),
  net: Object.freeze({ fetch: request => rpc('net.fetch', request) }),
  serverApi: Object.freeze({ request: (method, path, body) => rpc('serverApi.request', method, path, body === undefined ? null : body) }),
  system: Object.freeze({ openUrl: url => rpc('system.openUrl', url), copy: text => rpc('system.copy', text) }),
  http: Object.freeze({ getJson: (...args) => args.length !== 1 ? Promise.reject(new Error('http.getJson takes exactly one argument')) : rpc('http.getJson', args[0]), requestJson: request => rpc('http.requestJson', request) }),
  configuration: Object.freeze({ authorize: () => rpc('configuration.authorize'), revoke: () => rpc('configuration.revoke'), access: () => rpc('configuration.access'), read: () => rpc('configuration.read'), applyBackground: (document, fingerprint) => rpc('configuration.applyBackground', document, fingerprint), export: () => rpc('configuration.export'), apply: document => rpc('configuration.apply', document), restore: () => rpc('configuration.restore'), status: () => rpc('configuration.status') }),
  server: Object.freeze({
    call: (extension, method, params, sessionId) => rpc('server.call', extension, method, params === undefined ? null : params, sessionId === undefined ? null : sessionId),
    entries: options => rpc('server.entries', options === undefined ? {} : options),
    list: () => rpc('server.list'),
    on: async fn => { if (typeof fn !== 'function') throw new Error('A listener is required'); await rpc('server.subscribe'); serverListeners.add(fn); return () => serverListeners.delete(fn); }
  }),
  shortcuts: Object.freeze({ register: (spec, fn) => register('shortcuts.register', spec, fn), remove: id => rpc('shortcuts.remove', id), current: id => rpc('shortcuts.current', id) }),
  dialog: Object.freeze({ confirm: spec => rpc('dialog.confirm', spec), select: spec => rpc('dialog.select', spec), input: spec => rpc('dialog.input', spec) }),
  session: Object.freeze({ send: (text, mode) => rpc('session.send', text, mode === undefined ? 'prompt' : mode), abort: () => rpc('session.abort') }),
  panes: Object.freeze({
    list: options => rpc('panes.list', options === undefined ? null : options), group: () => rpc('panes.group'),
    groups: () => rpc('panes.groups'), openGroup: id => rpc('panes.openGroup', id),
    createGroup: (layout, name) => rpc('panes.createGroup', layout, name === undefined ? null : name),
    setLayout: (groupId, layout) => rpc('panes.setLayout', groupId, layout),
    renameGroup: (groupId, name) => rpc('panes.renameGroup', groupId, name),
    deleteGroup: groupId => rpc('panes.deleteGroup', groupId),
    full: (groupId, on) => rpc('panes.full', groupId, on),
    read: (id, options) => rpc('panes.read', id, options === undefined ? null : options),
    focus: id => rpc('panes.focus', id),
    send: (id, text, mode) => rpc('panes.send', id, text, mode === undefined ? 'prompt' : mode),
    abort: id => rpc('panes.abort', id),
    split: (id, edge, options) => rpc('panes.split', id, edge, options === undefined ? null : options),
    move: (id, target, edge) => rpc('panes.move', id, target, edge),
    swap: (a, b) => rpc('panes.swap', a, b),
    resize: (id, ratio) => rpc('panes.resize', id, ratio),
    leave: id => rpc('panes.leave', id), close: id => rpc('panes.close', id),
    zoom: id => rpc('panes.zoom', id === undefined ? null : id),
    models: () => rpc('panes.models'), configure: (id, settings) => rpc('panes.configure', id, settings),
    compact: (id, instructions) => rpc('panes.compact', id, instructions === undefined ? null : instructions)
  }),
  workspace: Object.freeze({
    state: () => rpc('workspace.state'),
    sidebar: change => rpc('workspace.sidebar', change),
    openTab: id => rpc('workspace.openTab', id),
    moveTab: (id, target, edge) => rpc('workspace.moveTab', id, target, edge === undefined ? 'before' : edge),
    openSettings: tab => rpc('workspace.openSettings', tab === undefined ? 'general' : tab),
    closeSettings: () => rpc('workspace.closeSettings'),
    open: dialog => rpc('workspace.open', dialog),
    runCommand: (name, arg) => rpc('workspace.runCommand', name, arg === undefined ? '' : arg),
    commands: () => rpc('workspace.commands')
  }),
  tools: Object.freeze({ registerRenderer: (toolName, fn) => register('tools.registerRenderer', toolName, fn), removeRenderer: toolName => rpc('tools.removeRenderer', toolName) }),
  messages: Object.freeze({ registerRenderer: (entryType, fn) => register('messages.registerRenderer', entryType, fn), removeRenderer: entryType => rpc('messages.removeRenderer', entryType), setHeader: pattern => rpc('messages.setHeader', pattern), clearHeader: () => rpc('messages.clearHeader') }),
  sessionLabels: Object.freeze({ set: labels => rpc('sessionLabels.set', labels) }),
  accountLimits: Object.freeze({ set: accounts => rpc('accountLimits.set', accounts), clear: () => rpc('accountLimits.clear') }),
  mentions: Object.freeze({ set: items => rpc('mentions.set', items) }),
  components: Object.freeze({ setData: value => rpc('components.setData', value === undefined ? null : value) }),
  slots: Object.freeze({ set: (slot, id, spec) => rpc('slots.set', slot, id, spec), remove: (slot, id) => rpc('slots.remove', slot, id) }),
  composerFilter: Object.freeze({ set: fn => register('composerFilter.set', 'filter', fn), clear: () => rpc('composerFilter.clear') }),
  status: Object.freeze({ set: (id, text) => rpc('status.set', id, text), remove: id => rpc('status.remove', id) }),
  context: Object.freeze({ get: () => rpc('context.get') }),
  storage: Object.freeze({ get: key => rpc('storage.get', key), set: (key, value) => rpc('storage.set', key, value) }),
  settings: Object.freeze({ get: () => rpc('settings.get') }),
  notifications: Object.freeze({ show: text => rpc('notifications.show', text), send: spec => rpc('notifications.send', spec), status: () => rpc('notifications.status'), register: (id, rule) => rpc('notifications.register', id, rule), remove: id => rpc('notifications.remove', id) }),
  events: Object.freeze({ on: async fn => { if (typeof fn !== 'function') throw new Error('A listener is required'); await rpc('events.subscribe'); listeners.add(fn); return () => listeners.delete(fn); } }),
  log: (...args) => rpc('log', args.map(x => String(x)).join(' '))
});
for (const level of ['log', 'info', 'warn', 'error']) console[level] = (...args) => { void sdk.log(...args).catch(() => {}); };
onmessage = async ({ data: m }) => {
  if (m.type === 'ping') { postMessage({ type: 'pong' });
  } else if (m.type === 'response') {
    const p = pending.get(m.id); if (!p) return;
    pending.delete(m.id); clearTimeout(p.timer);
    m.error ? p.reject(new Error(m.error)) : p.resolve(m.value);
  } else if (m.type === 'execute') {
    try { const fn = handlers.get(m.token); if (!fn) throw new Error('Unknown handler'); const value = await fn(m.arg); postMessage({ type: 'executed', id: m.id, value: value === undefined ? null : value }); }
    catch(e) { postMessage({ type: 'executed', id: m.id, error: String(e?.message || e) }); }
  } else if (m.type === 'server_event') {
    for (const fn of serverListeners) Promise.resolve().then(() => fn(m.event)).catch(e => console.error(e));
  } else if (m.type === 'event') {
    for (const fn of listeners) Promise.resolve().then(() => fn(m.event)).catch(e => console.error(e));
  } else if (m.type === 'start') {
    try {
      // Fail closed on WebViews that do not inherit the sandbox CSP.
      let connectBlocked = false, scriptBlocked = false;
      try { await fetch('data:,extension-csp-probe'); } catch { connectBlocked = true; }
      try { importScripts('data:,'); } catch { scriptBlocked = true; }
      if (!connectBlocked || !scriptBlocked) throw new Error('Sandbox CSP is not enforced on this WebView');
      const fn = new Function('sdk', '"use strict"; return (async () => {\\n' + m.code + '\\n})();');
      await fn(sdk); postMessage({ type: 'ready' });
    } catch(e) { postMessage({ type: 'fatal', error: String(e?.message || e) }); }
  }
};
`;

export const SANDBOX_CSP = "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob:; worker-src blob:; connect-src 'none'; img-src 'none'; style-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'";
export const SANDBOX_HTML = `<!doctype html><meta http-equiv="Content-Security-Policy" content="${SANDBOX_CSP}"><script>
addEventListener('message', function init(e) {
  if (e.source !== parent || !e.ports[0]) return;
  removeEventListener('message', init);
  const port = e.ports[0];
  const url = URL.createObjectURL(new Blob([${JSON.stringify(WORKER)}], {type:'text/javascript'}));
  try {
    const worker = new Worker(url); URL.revokeObjectURL(url);
    worker.onmessage = e => port.postMessage(e.data);
    worker.onerror = () => port.postMessage({type:'fatal',error:'Worker execution failed'});
    port.onmessage = e => worker.postMessage(e.data);
    port.start(); worker.postMessage({type:'start',code:e.data.code});
  } catch (err) { port.postMessage({type:'fatal',error:String(err)}); }
});
</script>`;

export interface RuntimeCallbacks {
  request(method: string, args: unknown[]): unknown | Promise<unknown>;
  failed(error: string): void;
}

const MAX_PAYLOAD_NODES = 20_000;
const MAX_PAYLOAD_DEPTH = 32;

function addUtf8StringBytes(str: string, currentBytes: number, maxBytes: number, overhead: number): number {
  if (currentBytes + str.length + overhead > maxBytes) return maxBytes + 1;
  let total = currentBytes + overhead;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c < 0x80) total += 1;
    else if (c < 0x800) total += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length && str.charCodeAt(i + 1) >= 0xdc00 && str.charCodeAt(i + 1) <= 0xdfff) {
      total += 4;
      i++;
    } else total += 3;
    if (total > maxBytes) return total;
  }
  return total;
}

/** Bounded, linear-time structured-clone payload validator & byte estimator on the UI thread (blocks sparse arrays, cycles, DAG amplification, non-JSON built-ins, and oversized backing ArrayBuffers). */
function measurePayloadBytes(value: unknown, maxBytes: number): number {
  let bytes = 0;
  let nodes = 0;
  const active = new Set<object>();
  type Frame = { v: unknown; depth: number; exit?: object };
  const stack: Frame[] = [{ v: value, depth: 0 }];
  while (stack.length) {
    const frame = stack.pop()!;
    if (frame.exit) { active.delete(frame.exit); continue; }
    if (++nodes > MAX_PAYLOAD_NODES) return maxBytes + 1;
    const cur = frame.v;
    if (cur === null || cur === undefined) { bytes += 4; }
    else if (typeof cur === "string") { bytes = addUtf8StringBytes(cur, bytes, maxBytes, 2); }
    else if (typeof cur === "number" || typeof cur === "boolean") { bytes += 8; }
    else if (typeof cur === "object") {
      if (frame.depth > MAX_PAYLOAD_DEPTH || active.has(cur)) return maxBytes + 1;
      if (cur instanceof ArrayBuffer) { bytes += cur.byteLength; }
      else if (ArrayBuffer.isView(cur)) { bytes += Math.max(cur.byteLength, cur.buffer.byteLength); }
      else if (typeof Blob !== "undefined" && cur instanceof Blob) { bytes += cur.size; }
      else if (Array.isArray(cur)) {
        if (cur.length > MAX_PAYLOAD_NODES) return maxBytes + 1;
        bytes += 2 + cur.length * 2;
        active.add(cur);
        stack.push({ v: null, depth: frame.depth, exit: cur });
        for (let i = cur.length - 1; i >= 0; i--) stack.push({ v: cur[i], depth: frame.depth + 1 });
      } else {
        const proto = Object.getPrototypeOf(cur);
        if (proto !== Object.prototype && proto !== null) return maxBytes + 1;
        const keys = Object.keys(cur);
        if (keys.length > MAX_PAYLOAD_NODES) return maxBytes + 1;
        bytes += 2;
        active.add(cur);
        stack.push({ v: null, depth: frame.depth, exit: cur });
        const rec = cur as Record<string, unknown>;
        for (let i = keys.length - 1; i >= 0; i--) {
          const k = keys[i]!;
          bytes = addUtf8StringBytes(k, bytes, maxBytes, 3);
          if (bytes > maxBytes) return bytes;
          stack.push({ v: rec[k], depth: frame.depth + 1 });
        }
      }
    } else {
      return maxBytes + 1;
    }
    if (bytes > maxBytes) return bytes;
  }
  return bytes;
}

export class ExtensionRuntime {
  private frame: HTMLIFrameElement | null = null;
  private port: MessagePort | null = null;
  private pending = new Map<number, { resolve(value?: unknown): void; reject(e: Error): void; timer: ReturnType<typeof setTimeout> }>();
  private seq = 0;
  private stopped = false;
  private startup?: { resolve(): void; reject(e: Error): void; timer: ReturnType<typeof setTimeout> };
  private count = 0;
  private windowAt = Date.now();
  private heartbeat?: ReturnType<typeof setInterval>;
  private pongDeadline?: ReturnType<typeof setTimeout>;

  constructor(private callbacks: RuntimeCallbacks) {}

  start(pkg: ExtensionPackage): Promise<void> {
    return new Promise((resolve, reject) => {
      this.startup = { resolve, reject, timer: setTimeout(() => this.fail(t("확장 시작 시간 초과")), 5000) };
      const frame = this.frame = document.createElement("iframe");
      frame.hidden = true;
      frame.title = `Extension sandbox: ${pkg.manifest.id}`;
      frame.setAttribute("sandbox", "allow-scripts");
      frame.setAttribute("referrerpolicy", "no-referrer");
      frame.srcdoc = SANDBOX_HTML;
      frame.onload = () => {
        if (this.stopped || this.port) return;
        const channel = new MessageChannel();
        this.port = channel.port1;
        channel.port1.onmessage = e => void this.receive(e.data);
        frame.contentWindow?.postMessage({ code: pkg.code }, "*", [channel.port2]);
      };
      document.body.append(frame);
    });
  }

  private async receive(raw: unknown) {
    if (this.stopped) return;
    if (Date.now() - this.windowAt > 1000) { this.windowAt = Date.now(); this.count = 0; }
    if (++this.count > 200) return this.fail(t("확장 메시지 제한 초과"));
    if (!raw || typeof raw !== "object") return this.fail(t("잘못된 확장 메시지"));
    const m = raw as Record<string, unknown>;
    if (m.type === "ready" && this.startup) {
      clearTimeout(this.startup.timer); this.startup.resolve(); this.startup = undefined;
      this.heartbeat = setInterval(() => {
        // Background tabs may delay timers; issue a fresh ping rather than
        // comparing wall-clock timestamps after a suspended WebView resumes.
        if (this.pongDeadline || this.stopped) return;
        this.port?.postMessage({ type: "ping" });
        this.pongDeadline = setTimeout(() => this.fail(t("확장 응답 없음 · 실행 중지")), 5000);
      }, 4000);
    } else if (m.type === "pong") {
      clearTimeout(this.pongDeadline); this.pongDeadline = undefined;
    } else if (m.type === "fatal") {
      this.fail(typeof m.error === "string" ? m.error.slice(0, 500) : t("확장 실행 오류"));
    } else if (m.type === "executed" && typeof m.id === "number") {
      const p = this.pending.get(m.id);
      if (p) {
        clearTimeout(p.timer);
        this.pending.delete(m.id);
        if (m.error !== undefined && m.error !== null) p.reject(new Error(typeof m.error === "string" ? m.error.slice(0, 500) : t("확장 실행 오류")));
        else if (measurePayloadBytes(m.value, 4 * 1024 * 1024) > 4 * 1024 * 1024) p.reject(new LocalizedError(t("SDK 요청 크기 제한 초과")));
        else p.resolve(m.value);
      }
    } else if (m.type === "request" && Number.isSafeInteger(m.id) && typeof m.method === "string" && Array.isArray(m.args)) {
      try {
        const limit = ["configuration.apply", "configuration.applyBackground", "http.requestJson", "serverApi.request", "components.setData", "storage.set"].includes(m.method) ? 4 * 1024 * 1024 + 4096
          : m.method === "net.fetch" ? 6 * 1024 * 1024 : 70000; // base64 bodies are a third larger than the 4 MiB they carry
        if (m.args.length > 10 || measurePayloadBytes(m.args, limit) > limit) {
          throw new LocalizedError(t("SDK 요청 크기 제한 초과"));
        }
        const value = await this.callbacks.request(m.method, m.args);
        if (!this.stopped) this.port?.postMessage({ type: "response", id: m.id, value });
      } catch (e) {
        if (!this.stopped) this.port?.postMessage({ type: "response", id: m.id, error: e instanceof Error ? e.message : t("SDK 요청 실패") });
      }
    } else this.fail(t("잘못된 확장 프로토콜"));
  }

  /** Runs a handler of the extension and returns what it returned (plain data; only renderers use it). */
  execute(token: string, arg: unknown = ""): Promise<unknown> {
    if (this.stopped || !this.port) return Promise.reject(new LocalizedError(t("확장이 실행 중이 아닙니다")));
    if (this.pending.size >= 20) return Promise.reject(new LocalizedError(t("동시 실행 제한 초과")));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, timer: setTimeout(() => this.fail(t("확장 실행 시간 초과")), 10000) });
      this.port!.postMessage({ type: "execute", id, token, arg });
    });
  }

  event(event: unknown) { if (!this.stopped) this.port?.postMessage({ type: "event", event }); }
  serverEvent(event: unknown) { if (!this.stopped) this.port?.postMessage({ type: "server_event", event }); }

  private fail(error: string) {
    if (this.stopped) return;
    this.stop(error);
    this.callbacks.failed(error);
  }

  stop(reason = t("확장이 꺼졌습니다")) {
    if (this.stopped) return;
    this.stopped = true;
    clearInterval(this.heartbeat); clearTimeout(this.pongDeadline);
    this.port?.close(); this.port = null;
    this.frame?.remove(); this.frame = null;
    if (this.startup) { clearTimeout(this.startup.timer); this.startup.reject(new Error(reason)); this.startup = undefined; }
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error(reason)); }
    this.pending.clear();
  }
}
