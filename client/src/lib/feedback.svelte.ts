/**
 * Short-lived feedback: toasts (a message, optionally about one session) and done-notices (an alert saying another
 * session finished). Both render in the floating stacked toast deck and remove themselves after their time; where a
 * toast is drawn (globally or inside a pane) is decided by the caller, which knows what is on screen.
 */

import type { IconName } from "./icons";

export interface Toast {
  id: number;
  text: string;
  tone: "info" | "warn" | "error" | "ok";
  /** A requested readout opens without the usual two-line preview. */
  readout?: boolean;
  /** Optional icon override; defaults to a tone icon in ToastStrip. */
  icon?: IconName;
  /** The session it is about: shown inside that session's pane while it is on screen, else as a normal strip. */
  sid?: string;
  /** How long it stays, for the ring on its close button. */
  ms: number;
  /** A link beside the message (e.g. "fix it in Settings"); running it also closes the toast. */
  action?: { label: string; run: () => void };
  /** Times the same message arrived while this toast was up (2+ shows a count); left out = once. */
  count?: number;
  /** Stack order: newest on top. Starts as `id`; a repeat raises it so the toast comes back to the front. */
  rank?: number;
}

/** A floating toast-deck alert about a session (finished, asking, or restored); a tap jumps to it. */
export interface Notice {
  id: number;
  sid: string;
  /** The server the session lives on; left out = the one in view. */
  server?: string;
  tone: "done" | "failed" | "asking" | "restored";
  /** how long it stays, in ms (also the length of the countdown ring) */
  ms: number;
}
export const NOTICE_MS = 6000;

/**
 * Does a finished run get a notice? Any session but the focused one: another pane of the group, another tab, another
 * folder (its pane is not on screen at all, so the notice is the only thing that says so). A stopped run is the user's
 * own doing and a quiet agent-to-agent run says nothing.
 */
export function announces(sid: string, focused: string | null, status: string | undefined, quiet: boolean): boolean {
  return !quiet && sid !== focused && status !== "aborted";
}

/** Does a question from another session get an in-app notice? Yes for any session other than the focused one. */
export function announcesQuestion(sid: string, focused: string | null): boolean {
  return sid !== focused;
}
/** Notices shown at once; a newer one pushes the oldest out. */
export const NOTICE_MAX = 3;

let seq = 1;

interface DismissTimer {
  timer?: ReturnType<typeof setTimeout>;
  startedAt: number;
  remaining: number;
  paused: boolean;
}

export class Feedback {
  toasts = $state<Toast[]>([]);
  notices = $state<Notice[]>([]);
  private toastTimers = new Map<number, DismissTimer>();
  private noticeTimers = new Map<number, DismissTimer>();

  private startTimer(map: Map<number, DismissTimer>, id: number, ms: number, onExpire: () => void) {
    map.set(id, {
      startedAt: Date.now(),
      remaining: ms,
      paused: false,
      timer: setTimeout(onExpire, ms),
    });
  }

  private pauseTimer(map: Map<number, DismissTimer>, id: number) {
    const entry = map.get(id);
    if (!entry || entry.paused) return;
    clearTimeout(entry.timer);
    entry.timer = undefined;
    entry.remaining = Math.max(0, entry.remaining - (Date.now() - entry.startedAt));
    entry.paused = true;
  }

  private resumeTimer(map: Map<number, DismissTimer>, id: number, onExpire: () => void) {
    const entry = map.get(id);
    if (!entry || !entry.paused) return;
    entry.paused = false;
    if (entry.remaining <= 0) {
      onExpire();
      return;
    }
    entry.startedAt = Date.now();
    entry.timer = setTimeout(onExpire, entry.remaining);
  }

  /** `sid`: the session the message is about, so it appears inside that session's pane (see SessionToasts). */
  toast(text: string, tone: Toast["tone"] = "info", sid?: string | null, action?: Toast["action"], icon?: IconName) {
    this.enqueue({ text, tone, sid: sid ?? undefined, action, icon });
  }

  readout(text: string) {
    this.enqueue({ text, tone: "info", readout: true });
  }

  private enqueue({ text, tone, sid, action, icon, readout }: Pick<Toast, "text" | "tone" | "sid" | "action" | "icon" | "readout">) {
    const ms = tone === "error" || tone === "warn" ? 6000 : 4000; // a warning is a whole sentence: as long to read as an error
    // The same message again (a retry loop, a double click): one toast that counts and restarts its time, not a growing pile.
    // A toast with an action is kept apart, since each one's action may close over different state.
    const same = action ? undefined : this.toasts.find((x) => x.text === text && x.tone === tone && (x.sid ?? null) === (sid ?? null) && !x.action);
    if (same) {
      if (readout) same.readout = true;
      same.count = (same.count ?? 1) + 1;
      same.rank = seq++;
      const entry = this.toastTimers.get(same.id);
      const wasPaused = entry?.paused ?? false;
      clearTimeout(entry?.timer);
      this.startTimer(this.toastTimers, same.id, ms, () => this.dismissToast(same.id));
      if (wasPaused) this.pauseToast(same.id);
      return;
    }
    const id = seq++;
    this.toasts.push({ id, text, tone, ms, icon, sid, action, readout });
    this.startTimer(this.toastTimers, id, ms, () => this.dismissToast(id));
  }

  /** No flash for fast actions. Each operation dismisses only its own progress message. */
  pending(text: string | (() => string), current: () => boolean, sid?: string, action?: Toast["action"]): () => void {
    let id: number | undefined;
    const timer = setTimeout(() => {
      if (!current()) return;
      id = seq++;
      this.toasts.push({ id, get text() { return typeof text === "string" ? text : text(); }, tone: "info", icon: "clock", ms: 0, sid, action });
    }, 300);
    return () => {
      clearTimeout(timer);
      if (id !== undefined) this.dismissToast(id);
    };
  }

  /** The toast of the last dialog that could not open. */
  private failedPart = 0;

  /** A dialog that could not load or draw. Failed again: one toast, not a pile. */
  partFailed(text: string, action: Toast["action"]) {
    this.dismissFailedPart();
    this.toast(text, "error", undefined, action);
    this.failedPart = this.toasts.at(-1)?.id ?? 0;
  }

  /** Puts that toast away; false when it is not up. Esc asks first: it was meant for the dialog, not for the running agent. */
  dismissFailedPart(): boolean {
    const id = this.failedPart;
    this.failedPart = 0;
    if (!this.toasts.some((x) => x.id === id)) return false;
    this.dismissToast(id);
    return true;
  }

  /** Pause a toast's auto-dismiss timer while the user hovers or expands the stack to read it. */
  pauseToast(id: number) {
    this.pauseTimer(this.toastTimers, id);
  }

  /** Resume a paused toast with whatever time was left when it was paused. */
  resumeToast(id: number) {
    this.resumeTimer(this.toastTimers, id, () => this.dismissToast(id));
  }

  dismissToast(id: number) {
    clearTimeout(this.toastTimers.get(id)?.timer);
    this.toastTimers.delete(id);
    this.toasts = this.toasts.filter((t) => t.id !== id);
  }

  announce(sid: string, tone: Notice["tone"], server?: string) {
    // one notice per session: a fresh result replaces the old one and restarts its countdown
    for (const n of this.notices) if (n.sid === sid && n.server === server) this.dismissNotice(n.id);
    const id = seq++;
    this.notices = [{ id, sid, tone, ms: NOTICE_MS, ...(server ? { server } : {}) }, ...this.notices];
    this.startTimer(this.noticeTimers, id, NOTICE_MS, () => this.dismissNotice(id));
    for (const old of this.notices.slice(NOTICE_MAX)) this.dismissNotice(old.id);
  }

  /** Pause a done-notice's auto-dismiss timer while the user hovers or expands the stack. */
  pauseNotice(id: number) {
    this.pauseTimer(this.noticeTimers, id);
  }

  /** Resume a paused done-notice with whatever time was left when it was paused. */
  resumeNotice(id: number) {
    this.resumeTimer(this.noticeTimers, id, () => this.dismissNotice(id));
  }

  dismissNotice(id: number) {
    clearTimeout(this.noticeTimers.get(id)?.timer);
    this.noticeTimers.delete(id);
    this.notices = this.notices.filter((n) => n.id !== id);
  }

  /** Dismiss floating notices belonging to one session (optionally narrowed to specific tones). */
  dismissSessionNotices(sid: string, server?: string, tones?: readonly Notice["tone"][]) {
    const ids = this.notices
      .filter(
        (n) =>
          n.sid === sid &&
          (server === undefined || n.server === undefined || n.server === server) &&
          (!tones || tones.includes(n.tone)),
      )
      .map((n) => n.id);
    for (const id of ids) this.dismissNotice(id);
  }

  /** Dismiss every notice of a server that was removed: their chats can no longer be named or opened. */
  dismissServerNotices(server: string) {
    for (const n of this.notices.filter((x) => x.server === server)) this.dismissNotice(n.id);
  }

  /** Toasts shown as a global strip: not about a session, or about one that is not on screen right now. */
  global(visible: string[]): Toast[] {
    return this.toasts.filter((x) => !x.sid || !visible.includes(x.sid));
  }

  /** Toasts shown inside the pane of session `id`. */
  of(id: string | null, visible: string[]): Toast[] {
    return id && visible.includes(id) ? this.toasts.filter((x) => x.sid === id) : [];
  }
}
