/** After a long absence, replace stale handshakes and legacy streams that cannot verify liveness. */
export const LONG_AWAY_MS = 30_000;

/** Minimum interval between burst wake triggers (visibilitychange + focus + pageshow). */
const WAKE_DEBOUNCE_MS = 2_000;

/**
 * Watch browser visibility, focus, pageshow, and online transitions so streams reopen cleanly after sleep or
 * backgrounding. Returns a disposer removing every attached listener.
 *
 * Mobile OSes silently kill background sockets (EventSource gets no error), and Android WebViews sometimes skip
 * visibilitychange, so focus/pageshow wake too while `wake` merges bursts.
 */
export function watchWake(
  onResync: (longAway: boolean, networkRestored: boolean) => void,
  now: () => number = () => Date.now(),
): () => void {
  let wokeAt = -Infinity;
  let onlineAt = -Infinity;
  let leftAt: number | undefined;
  const left = () => {
    leftAt ??= now();
  };
  const wake = () => {
    const t = now();
    // Merge several signals for one return, never two actual trips to the background.
    if (leftAt === undefined && t - wokeAt < WAKE_DEBOUNCE_MS) return;
    const away = leftAt === undefined ? Number.POSITIVE_INFINITY : t - leftAt;
    leftAt = undefined;
    wokeAt = t;
    onResync(away >= LONG_AWAY_MS, false);
  };
  const onVisibility = () => {
    if (document.hidden) left();
    else wake();
  };
  const onOnline = () => {
    const t = now();
    if (t - onlineAt < WAKE_DEBOUNCE_MS) return;
    onlineAt = wokeAt = t;
    leftAt = undefined;
    onResync(true, true);
  };
  window.addEventListener("blur", left);
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("focus", wake);
  window.addEventListener("pageshow", wake);
  window.addEventListener("online", onOnline);
  return () => {
    window.removeEventListener("blur", left);
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("focus", wake);
    window.removeEventListener("pageshow", wake);
    window.removeEventListener("online", onOnline);
  };
}
