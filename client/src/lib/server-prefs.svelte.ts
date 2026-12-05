/**
 * Preferences that belong to one SERVER (starred models and folders, how long a PC notification may stay unread): kept per
 * server id in this browser and shared with every other client of that server through `ServerSettingsSync`.
 *
 * The store owns one instance and calls `load` / `clear` when the server in view changes; this class knows nothing else of it.
 */
import { DEFAULT_ESCALATE, ESCALATE_CHOICES } from "./notification-contract";
import type { SyncAdapter, SyncApi, SyncKey } from "./server-settings";
import { K, read, write } from "./persist";
import type { ModelInfo } from "./types";

const MAX_FAV_MODELS = 200;
const MAX_FAV_DIRS = 100;
const MAX_FAV_SKILLS = 200;

/** A stored or synced list of strings, without repeats (each is drawn as a keyed row: a repeat would crash the list). */
const strings = (v: unknown, max: number): string[] => (Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === "string"))].slice(0, max) : []);
const isChoice = (v: unknown): v is number => typeof v === "number" && (ESCALATE_CHOICES as readonly number[]).includes(v);
const modelKey = (provider: string, id: string) => `${provider}\u0000${id}`;

/**
 * `list` with `key` swapped one step up (`-1`) or down (`1`), or null when it cannot move. With `visibleKeys` (the favorites
 * shown right now) it swaps with the next shown one, so a hidden or filtered entry never makes a click do nothing.
 */
function swapFav(list: readonly string[], key: string, dir: -1 | 1, visibleKeys?: readonly string[]): string[] | null {
  if (dir !== -1 && dir !== 1) return null;
  const i = list.indexOf(key);
  if (i < 0) return null;
  let j: number;
  if (visibleKeys) {
    const vi = visibleKeys.indexOf(key);
    const neighbor = vi < 0 ? undefined : visibleKeys[vi + dir];
    if (neighbor === undefined) return null;
    j = list.indexOf(neighbor);
    if (j < 0 || j === i) return null;
  } else {
    j = i + dir;
    if (j < 0 || j >= list.length) return null;
  }
  const next = [...list];
  [next[i], next[j]] = [next[j]!, next[i]!];
  return next;
}

/** Every localStorage key this class keeps for a server (the store clears them when the server is removed). */
export const serverPrefKeys = (serverId: string): string[] => [`${K.favModels}.${serverId}`, `${K.favDirs}.${serverId}`, `${K.favSkills}.${serverId}`, `${K.escalate}.${serverId}`, `${K.quietPeers}.${serverId}`];

export interface NotificationPolicy {
  escalateMinutes: number;
  quietPeers: boolean;
}

const DEFAULT_NOTIFICATION_POLICY: NotificationPolicy = {
  escalateMinutes: DEFAULT_ESCALATE,
  quietPeers: true,
};

/** Resolve a partial/untrusted server `notificationPolicy` payload against server defaults so omitted fields never merge with stale local cache. */
const resolveRemoteNotificationPolicy = (raw: unknown): NotificationPolicy => {
  const { escalateMinutes: m, quietPeers: q } = (raw ?? {}) as { escalateMinutes?: unknown; quietPeers?: unknown };
  return {
    escalateMinutes: isChoice(m) ? m : DEFAULT_NOTIFICATION_POLICY.escalateMinutes,
    quietPeers: typeof q === "boolean" ? q : DEFAULT_NOTIFICATION_POLICY.quietPeers,
  };
};

export class ServerPrefs {
  /** Starred models of the open server: `<provider>\u0000<modelId>`. */
  favModels = $state<string[]>([]);
  /** Starred working directories (absolute paths) of the open server, shown in the directory picker. */
  favDirs = $state<string[]>([]);
  /** Starred `/` menu entries of the open server in display order (bare skill names, `/command`, `prompt:name`, `ext:prefix:name`). */
  favSkills = $state<string[]>([]);
  /** Minutes an unread PC notification waits before the phone is pushed too (the server acts on it). */
  escalateMinutes = $state<number>(DEFAULT_ESCALATE);
  /**
   * No notification (OS / push / unread mark / sound) for agent-to-agent runs: runs that another session's message
   * started (`origin: "peer"` on run_started / run_finished). A user message's run notifies even if it used peer tools.
   * The server applies it too; the client uses it for the in-app sound and banner. Default on.
   */
  quietPeers = $state<boolean>(true);

  private serverId: string | null = null;

  /**
   * @param changed told when a local edit should be uploaded
   * @param models the open server's models, to drop stars of models that are gone
   */
  constructor(private changed: (key: SyncKey) => void, private models: () => readonly ModelInfo[]) {}

  /** Read what this browser kept for `serverId`. */
  load(serverId: string) {
    this.serverId = serverId;
    this.favModels = strings(read<unknown>(`${K.favModels}.${serverId}`, []), MAX_FAV_MODELS);
    this.favDirs = strings(read<unknown>(`${K.favDirs}.${serverId}`, []), MAX_FAV_DIRS);
    this.favSkills = strings(read<unknown>(`${K.favSkills}.${serverId}`, []), MAX_FAV_SKILLS);
    const v = read<unknown>(`${K.escalate}.${serverId}`, null);
    this.escalateMinutes = isChoice(v) ? v : DEFAULT_ESCALATE;
    this.quietPeers = read<unknown>(`${K.quietPeers}.${serverId}`, null) !== false;
  }

  /** No server is in view. */
  clear() {
    this.serverId = null;
    this.favModels = [];
    this.favDirs = [];
    this.favSkills = [];
    this.escalateMinutes = DEFAULT_ESCALATE;
    this.quietPeers = true;
  }

  /** Starred models that still exist, in the order they were starred (the picker's order, and the quick-switch slots). */
  get favModelList(): ModelInfo[] {
    const all = this.models();
    return this.favModels.map((k) => all.find((m) => modelKey(m.provider, m.id) === k)).filter((m): m is ModelInfo => !!m);
  }
  isFavModel(provider: string, id: string) {
    return this.favModels.includes(modelKey(provider, id));
  }
  toggleFavModel(provider: string, id: string) {
    const k = modelKey(provider, id);
    this.favModels = this.favModels.includes(k) ? this.favModels.filter((x) => x !== k) : [...this.favModels, k];
    if (this.serverId) write(`${K.favModels}.${this.serverId}`, this.favModels);
    this.changed("favModels");
  }
  /** Move a starred model up (`-1`) or down (`1`); `visibleKeys` as in `moveFavSkill` (the picker's filtered favorites). */
  moveFavModel(provider: string, id: string, dir: -1 | 1, visibleKeys?: readonly string[]) {
    const next = swapFav(this.favModels, modelKey(provider, id), dir, visibleKeys);
    if (!next) return;
    this.favModels = next;
    if (this.serverId) write(`${K.favModels}.${this.serverId}`, this.favModels);
    this.changed("favModels");
  }

  isFavDir(path: string) {
    return this.favDirs.includes(path);
  }
  toggleFavDir(path: string) {
    this.favDirs = this.favDirs.includes(path) ? this.favDirs.filter((x) => x !== path) : [...this.favDirs, path];
    if (this.serverId) write(`${K.favDirs}.${this.serverId}`, this.favDirs);
    this.changed("favDirs");
  }

  isFavSkill(name: string) {
    return this.favSkills.includes(name);
  }
  toggleFavSkill(name: string) {
    if (!name) return;
    if (!this.favSkills.includes(name) && this.favSkills.length >= MAX_FAV_SKILLS) return;
    this.favSkills = this.favSkills.includes(name) ? this.favSkills.filter((x) => x !== name) : [...this.favSkills, name];
    if (this.serverId) write(`${K.favSkills}.${this.serverId}`, this.favSkills);
    this.changed("favSkills");
  }
  /**
   * Move a starred `/` menu entry up (`-1`) or down (`1`).
   * When `visibleKeys` is given (the keys currently shown in the `"즐겨찾기"` group), swaps with the adjacent visible
   * favorite so hidden/filtered/picked entries never cause a dead click.
   */
  moveFavSkill(name: string, dir: -1 | 1, visibleKeys?: readonly string[]) {
    const next = name ? swapFav(this.favSkills, name, dir, visibleKeys) : null;
    if (!next) return;
    this.favSkills = next;
    if (this.serverId) write(`${K.favSkills}.${this.serverId}`, this.favSkills);
    this.changed("favSkills");
  }

  setEscalateMinutes(minutes: number) {
    if (!isChoice(minutes) || minutes === this.escalateMinutes) return;
    this.escalateMinutes = minutes;
    if (this.serverId) write(`${K.escalate}.${this.serverId}`, minutes);
    this.changed("notificationPolicy");
  }

  setQuietPeers(on: boolean) {
    if (on === this.quietPeers) return;
    this.quietPeers = on;
    if (this.serverId) write(`${K.quietPeers}.${this.serverId}`, on);
    this.changed("notificationPolicy");
  }

  /** Read the cached notification policy for any server (open or background). */
  notificationPolicyFor(serverId: string): NotificationPolicy {
    if (serverId === this.serverId) {
      return { escalateMinutes: this.escalateMinutes, quietPeers: this.quietPeers };
    }
    const v = read<unknown>(`${K.escalate}.${serverId}`, null);
    return {
      escalateMinutes: isChoice(v) ? v : DEFAULT_ESCALATE,
      quietPeers: read<unknown>(`${K.quietPeers}.${serverId}`, null) !== false,
    };
  }

  /** Apply a server-side `notificationPolicy` payload for any server (updating live state if it is currently open). */
  applyNotificationPolicyFor(serverId: string, raw: unknown): NotificationPolicy {
    const { escalateMinutes: m, quietPeers: q } = (raw ?? {}) as { escalateMinutes?: unknown; quietPeers?: unknown };
    if (isChoice(m)) {
      write(`${K.escalate}.${serverId}`, m);
      if (serverId === this.serverId) this.escalateMinutes = m;
    }
    if (typeof q === "boolean") {
      write(`${K.quietPeers}.${serverId}`, q);
      if (serverId === this.serverId) this.quietPeers = q;
    }
    return this.notificationPolicyFor(serverId);
  }

  /**
   * Update the notification policy for `serverId`. For the open server this goes through the normal reactive
   * setters (and `ServerSettingsSync`); for another server it updates the per-server local cache directly.
   */
  setNotificationPolicyFor(serverId: string, patch: Partial<NotificationPolicy>): NotificationPolicy {
    if (serverId === this.serverId) {
      if (patch.escalateMinutes !== undefined) this.setEscalateMinutes(patch.escalateMinutes);
      if (patch.quietPeers !== undefined) this.setQuietPeers(patch.quietPeers);
      return this.notificationPolicyFor(serverId);
    }
    if (patch.escalateMinutes !== undefined && isChoice(patch.escalateMinutes)) {
      write(`${K.escalate}.${serverId}`, patch.escalateMinutes);
    }
    if (typeof patch.quietPeers === "boolean") {
      write(`${K.quietPeers}.${serverId}`, patch.quietPeers);
    }
    return this.notificationPolicyFor(serverId);
  }

  /**
   * Fetch `notificationPolicy` from a non-active server.
   * Treats HTTP 404 (unset on server) as clean defaults; rethrows transient network/server errors
   * so the UI locks editing instead of overwriting with stale local cache.
   */
  async loadRemoteNotificationPolicy(
    serverId: string,
    api: Pick<SyncApi, "clientSetting">,
    signal?: AbortSignal,
  ): Promise<NotificationPolicy> {
    try {
      const res = await api.clientSetting("notificationPolicy", signal);
      return this.applyNotificationPolicyFor(serverId, resolveRemoteNotificationPolicy(res.value));
    } catch (e) {
      if ((e as { status?: unknown } | null)?.status === 404) {
        return this.applyNotificationPolicyFor(serverId, DEFAULT_NOTIFICATION_POLICY);
      }
      throw e;
    }
  }

  /**
   * Save `notificationPolicy` to a non-active server via PUT.
   * When the server responds `{ applied: false, value }` (another device had a newer write),
   * adopts the server's winning `value` into the local cache and returns it.
   */
  async saveRemoteNotificationPolicy(
    serverId: string,
    api: Pick<SyncApi, "putClientSetting">,
    origin: string,
    patch: Partial<NotificationPolicy>,
    now = Date.now(),
  ): Promise<NotificationPolicy> {
    const cur = this.notificationPolicyFor(serverId);
    const next: NotificationPolicy = {
      escalateMinutes: patch.escalateMinutes !== undefined ? patch.escalateMinutes : cur.escalateMinutes,
      quietPeers: typeof patch.quietPeers === "boolean" ? patch.quietPeers : cur.quietPeers,
    };
    const res = await api.putClientSetting("notificationPolicy", next, now, origin);
    if (!res.applied) {
      return this.applyNotificationPolicyFor(serverId, resolveRemoteNotificationPolicy(res.value));
    }
    return this.applyNotificationPolicyFor(
      serverId,
      res.value !== undefined ? resolveRemoteNotificationPolicy(res.value) : next,
    );
  }

  /** How each shared key reads from and writes to this browser, for `ServerSettingsSync`. */
  adapters(serverId: string): Partial<Record<SyncKey, SyncAdapter>> {
    const favKey = `${K.favModels}.${serverId}`;
    const favDirKey = `${K.favDirs}.${serverId}`;
    const favSkillKey = `${K.favSkills}.${serverId}`;
    const escKey = `${K.escalate}.${serverId}`;
    const quietKey = `${K.quietPeers}.${serverId}`;
    return {
      favModels: {
        // undefined = this device has never had a list for this server, so there is nothing to offer yet
        read: () => (localStorage.getItem(favKey) !== null || this.favModels.length ? this.favModels : undefined),
        apply: (v) => {
          this.favModels = strings(v, MAX_FAV_MODELS);
          write(favKey, this.favModels);
        },
      },
      favDirs: {
        read: () => (localStorage.getItem(favDirKey) !== null || this.favDirs.length ? this.favDirs : undefined),
        apply: (v) => {
          this.favDirs = strings(v, MAX_FAV_DIRS);
          write(favDirKey, this.favDirs);
        },
      },
      favSkills: {
        read: () => (localStorage.getItem(favSkillKey) !== null || this.favSkills.length ? this.favSkills : undefined),
        apply: (v) => {
          this.favSkills = strings(v, MAX_FAV_SKILLS);
          write(favSkillKey, this.favSkills);
        },
      },
      notificationPolicy: {
        // only offer what the user actually chose on this device; otherwise the server's value (or its default) stands
        read: () => {
          const esc = localStorage.getItem(escKey) !== null;
          const quiet = localStorage.getItem(quietKey) !== null;
          if (!esc && !quiet) return undefined;
          return { ...(esc ? { escalateMinutes: this.escalateMinutes } : {}), ...(quiet ? { quietPeers: this.quietPeers } : {}) };
        },
        apply: (v) => {
          const { escalateMinutes: m, quietPeers: q } = (v ?? {}) as { escalateMinutes?: unknown; quietPeers?: unknown };
          if (isChoice(m)) {
            this.escalateMinutes = m;
            write(escKey, m);
          }
          if (typeof q === "boolean") {
            this.quietPeers = q;
            write(quietKey, q);
          }
        },
      },
    };
  }
}
