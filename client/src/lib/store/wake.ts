import { isTauri } from "../tauri";

// Android's keyboard workaround can keep document.hasFocus() true after the window lost focus.
// Wait for the activity's first report, including when the WebView reloads in the background.
export const FOREGROUND_CHANGE = "pipaya:foreground";
export function nativeBackground(): boolean {
  if (typeof window === "undefined") return false;
  const front = (window as Window & { __pipayaForeground?: boolean }).__pipayaForeground;
  return front === false || (front === undefined && isTauri() && /Android/i.test(navigator.userAgent));
}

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
  onResync: (longAway: boolean, networkRestored: boolean, returning: boolean) => void,
  now: () => number = () => Date.now(),
): () => void {
  let wokeAt = -Infinity;
  let onlineAt = -Infinity;
  let leftAt: number | undefined;
  const left = () => {
    leftAt ??= now();
  };
  const wake = () => {
    // Focus can precede visibilitychange. Don't consume the return while still hidden.
    if (document.hidden || nativeBackground()) return;
    const t = now();
    // Merge several signals for one return, never two actual trips to the background.
    if (leftAt === undefined && t - wokeAt < WAKE_DEBOUNCE_MS) return;
    const returning = leftAt !== undefined;
    const away = leftAt === undefined ? Number.POSITIVE_INFINITY : t - leftAt;
    leftAt = undefined;
    wokeAt = t;
    onResync(away >= LONG_AWAY_MS, false, returning);
  };
  const onVisibility = () => {
    if (document.hidden || nativeBackground()) left();
    else wake();
  };
  const onOnline = () => {
    const t = now();
    if (t - onlineAt < WAKE_DEBOUNCE_MS) return;
    onlineAt = wokeAt = t;
    // An online event in the background must not swallow the next foreground wake.
    if (document.hidden || nativeBackground()) left();
    else leftAt = undefined;
    onResync(true, true, false);
  };
  window.addEventListener(FOREGROUND_CHANGE, onVisibility);
  window.addEventListener("blur", left);
  window.addEventListener("pagehide", left);
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("focus", wake);
  window.addEventListener("pageshow", wake);
  window.addEventListener("online", onOnline);
  return () => {
    window.removeEventListener(FOREGROUND_CHANGE, onVisibility);
    window.removeEventListener("blur", left);
    window.removeEventListener("pagehide", left);
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("focus", wake);
    window.removeEventListener("pageshow", wake);
    window.removeEventListener("online", onOnline);
  };
}
