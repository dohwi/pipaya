/** Why closing a tab needs a confirmation: a conversation is working/asking, has active scheduled tasks, or the tab is pinned. */
export type CloseHold = "working" | "asking" | "scheduled" | "pinned" | "pinned-terminal";

/** Rich hold details so the modal can also warn when a working or pinned conversation has scheduled tasks. */
export interface CloseHoldInfo {
  hold: CloseHold;
  scheduledCount?: number;
  pinned?: boolean;
}

export type CloseHoldInput = CloseHold | CloseHoldInfo | null;

interface CloseTarget {
  id: string;
  title: string;
  info: CloseHoldInfo | null;
}

/** A finished task is harmless. A new risk must be shown before the user can confirm it. */
export function newCloseRisk(before: CloseHoldInfo | null, now: CloseHoldInfo | null): boolean {
  if (!now) return false;
  if (now.pinned && !before?.pinned) return true;
  if ((now.scheduledCount ?? 0) > (before?.scheduledCount ?? 0)) return true;
  return (now.hold === "working" || now.hold === "asking") && now.hold !== before?.hold;
}

/** A family snapshot is parent first, then its nested rows in close order. */
type Lookup = CloseHoldInput | { targets: CloseTarget[] };
type Decision = boolean | CloseTarget[];

export interface CloseAsk {
  id: string;
  serverId: string;
  title: string;
  hold: CloseHold | null;
  targets: CloseTarget[];
  includeChildren: boolean;
  scheduledCount: number;
  pinned: boolean;
  confirm(): void;
  cancel(): void;
}

export interface CloseHoldState {
  terminal: boolean;
  pinned: boolean;
  awaiting: number;
  running: boolean;
  compacting: boolean;
  scheduledCount: number;
}

/** Decide whether closing a tab requires confirmation and why: asking > working > scheduled > pinned. */
export function decideCloseHold(s: CloseHoldState): CloseHoldInfo | null {
  if (s.terminal) return s.pinned ? { hold: "pinned-terminal", pinned: true } : null;
  const scheduledCount = Math.max(0, s.scheduledCount);
  if (s.awaiting > 0) return { hold: "asking", scheduledCount, pinned: s.pinned };
  if (s.running || s.compacting) return { hold: "working", scheduledCount, pinned: s.pinned };
  if (scheduledCount > 0) return { hold: "scheduled", scheduledCount, pinned: s.pinned };
  return s.pinned ? { hold: "pinned", pinned: true } : null;
}

function normalizeHold(raw: CloseHoldInput): { hold: CloseHold; scheduledCount: number; pinned: boolean } | null {
  if (!raw) return null;
  if (typeof raw === "string") {
    return { hold: raw, scheduledCount: 0, pinned: raw === "pinned" || raw === "pinned-terminal" };
  }
  return {
    hold: raw.hold,
    scheduledCount: Math.max(0, raw.scheduledCount ?? 0),
    pinned: raw.pinned ?? (raw.hold === "pinned" || raw.hold === "pinned-terminal"),
  };
}

/**
 * Closing a tab that needs a confirmation first: a conversation still at work (closing stops that work or drops its
 * pending question), a conversation with active scheduled tasks (due runs are skipped while closed), or a pinned
 * conversation/terminal (closing unpins it, and stops a terminal's shell). Unpinned idle tabs without nested rows or active schedules
 * close at once. One question at a time: a second close asked while the first is pending or on screen is refused rather
 * than queued behind it.
 */
export class SessionCloseGuard {
  /** The confirmation on screen: `confirm` lets the close go ahead, `cancel` keeps the tab open. null = none asked. */
  ask = $state<CloseAsk | null>(null);
  private pending: { id: string; serverId: string; cancelled: boolean } | null = null;

  constructor(
    private readonly holdOf: (id: string, serverId: string) => Lookup | Promise<Lookup>,
    private readonly titleOf: (id: string, serverId: string) => string,
  ) {}

  /** false cancels, true closes one tab as usual, an array closes only the named, confirmed conversations. */
  request(id: string, serverId: string): Promise<Decision> {
    if (this.ask || this.pending) return Promise.resolve(false);
    let raw: Lookup | Promise<Lookup>;
    try {
      raw = this.holdOf(id, serverId);
    } catch {
      return Promise.resolve(false);
    }
    if (raw && typeof (raw as PromiseLike<Lookup>).then === "function") {
      const token = { id, serverId, cancelled: false };
      this.pending = token;
      return Promise.resolve(raw).then(
        (resolved) => {
          if (this.pending === token) this.pending = null;
          if (token.cancelled || this.ask) return false;
          return this.prompt(id, serverId, resolved);
        },
        () => {
          if (this.pending === token) this.pending = null;
          return false;
        },
      );
    }
    return this.prompt(id, serverId, raw as Lookup);
  }

  private prompt(id: string, serverId: string, raw: Lookup): Promise<Decision> {
    if (!raw) return Promise.resolve(true);
    const group = typeof raw === "object" && "targets" in raw;
    const targets = group ? raw.targets : [];
    const info = normalizeHold(group ? targets[0]!.info : raw);
    return new Promise((resolve) => {
      let settled = false;
      const done = (ok: Decision) => {
        if (settled) return;
        settled = true;
        this.ask = null;
        resolve(ok);
      };
      this.ask = {
        id,
        serverId,
        title: targets[0]?.title ?? this.titleOf(id, serverId),
        hold: info?.hold ?? null,
        scheduledCount: info?.scheduledCount ?? 0,
        pinned: info?.pinned ?? false,
        targets,
        includeChildren: true,
        confirm: () => done(group ? (this.ask?.includeChildren ? targets : targets.slice(0, 1)) : true),
        cancel: () => done(false),
      };
    });
  }

  /** Cancel a pending confirmation belonging to a server that was removed. */
  cancelServer(serverId: string): void {
    if (this.pending?.serverId === serverId) this.pending.cancelled = true;
    if (this.ask?.serverId === serverId) this.ask.cancel();
  }

  /** Cancel a pending confirmation when its target tab was already closed or deleted elsewhere. */
  cancelTarget(serverId: string, id: string): void {
    if (this.pending?.serverId === serverId && this.pending.id === id) this.pending.cancelled = true;
    if (this.ask?.serverId === serverId && (this.ask.id === id || this.ask.targets.some((x) => x.id === id))) this.ask.cancel();
  }
}
