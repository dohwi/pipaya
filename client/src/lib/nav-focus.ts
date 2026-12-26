import {
  actionFor,
  buildCombo,
  hasLongerBinding,
  isBareCombo,
  isMac,
  keyName,
  yieldsToNativeTextEdit,
  type ActionId,
  type TextEditTarget,
} from "./keys";

/**
 * Keyboard navigation actions that move between tabs, workspaces, sidebar rows, history, or split panes.
 * While chaining these shortcuts right after a session switch (before the user clicks or types in the newly
 * auto-focused composer/terminal), native text-editing shortcuts and terminal focus stay out of the way so
 * rapid navigation never snags mid-way on a draft or terminal tab.
 */
const STEP_ACTIONS: ReadonlySet<ActionId> = new Set([
  "prevRow",
  "nextRow",
  "prevWorkspace",
  "nextWorkspace",
  "prevTab",
  "nextTab",
]);

export function isStepAction(id: ActionId): boolean {
  return STEP_ACTIONS.has(id);
}

export const NAV_ACTIONS: ReadonlySet<ActionId> = new Set([
  ...STEP_ACTIONS,
  "navBack",
  "navForward",
  "lastSession",
  "nextAttention",
  "focusLeft",
  "focusRight",
  "focusUp",
  "focusDown",
  "cyclePane",
  "cyclePaneBack",
]);

export function isNavAction(id: ActionId | null | undefined): id is ActionId {
  return !!id && NAV_ACTIONS.has(id);
}

/** True when `prefixCombo` starts a multi-key chord bound to at least one navigation action (e.g. `Mod+B` -> `Mod+B+ArrowLeft`). */
export function startsNavChord(prefixCombo: string, bindings: Record<string, string>): boolean {
  if (!prefixCombo || !hasLongerBinding(prefixCombo, bindings)) return false;
  const start = prefixCombo + "+";
  for (const [id, b] of Object.entries(bindings)) {
    if (b && b.startsWith(start) && NAV_ACTIONS.has(id as ActionId)) return true;
  }
  return false;
}

export interface NavKeyLike {
  code: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

/**
 * True when `e` matches a bound navigation shortcut (or starts a navigation chord, or is the Win/Linux
 * Alt+ArrowLeft/Right history fallback) that may fire from the current target.
 * Bare combos inside text fields or terminals stay typing keys so the user can always start typing immediately.
 */
export function isNavShortcutEvent(
  e: NavKeyLike,
  bindings: Record<string, string>,
  opts: { mac?: boolean; typing?: boolean; terminal?: boolean } = {},
): boolean {
  const mac = opts.mac ?? isMac;
  const mod = e.ctrlKey || e.metaKey;
  const combo = buildCombo({ mod, alt: e.altKey, shift: e.shiftKey }, [keyName(e.code)]);
  if ((opts.typing || opts.terminal) && isBareCombo(combo)) return false;
  const id = actionFor(combo, bindings);
  if (isNavAction(id)) return true;
  if (!id && startsNavChord(combo, bindings)) return true;
  if (
    !mac &&
    !opts.terminal &&
    e.altKey &&
    !e.ctrlKey &&
    !e.metaKey &&
    !e.shiftKey &&
    (e.code === "ArrowLeft" || e.code === "ArrowRight")
  ) {
    return !id;
  }
  return false;
}

/**
 * Whether `ComposerEditor`'s custom line/document edge movement (`Home`/`End`, `Ctrl+Home`/`End`, macOS `⌘+Arrow`)
 * must stand aside for an app shortcut bound to this key.
 * Runs only when the key is bound to an app action AND either `navChaining` owns a nav action or native text-editing
 * shortcuts do not claim it (`nativeInputKeys` off, or empty editor).
 */
export function shouldEdgeNavYield(
  e: NavKeyLike,
  opts: {
    bindings: Record<string, string>;
    target: TextEditTarget | null;
    nativeInputKeys: boolean;
    navChaining: boolean;
    mac?: boolean;
  },
): boolean {
  const mac = opts.mac ?? isMac;
  const combo = buildCombo({ mod: e.ctrlKey || e.metaKey, alt: e.altKey, shift: e.shiftKey }, [keyName(e.code)]);
  const id = actionFor(combo, opts.bindings);
  if (!id) return false;
  if (isBareCombo(combo)) return false;
  if (opts.navChaining && isNavAction(id)) return true;
  return !yieldsToNativeTextEdit({ combo, event: e, target: opts.target, enabled: opts.nativeInputKeys, mac });
}

/**
 * True when `e` is a non-printable Alt navigation key whose bound shortcut should not be blocked by stale Korean IME
 * `isComposing`. On macOS, Option+Bracket types printable quotes so only non-printable navigation keys bypass there.
 */
export function isAltNavImeBypass(
  e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; code: string },
  mac = isMac,
): boolean {
  if (!e.altKey || e.ctrlKey || e.metaKey) return false;
  const pattern = mac ? /^(Arrow|Home|End|PageUp|PageDown|Tab|F\d{1,2}$)/ : /^(Arrow|Bracket|Home|End|PageUp|PageDown|Tab|F\d{1,2}$)/;
  return pattern.test(e.code);
}

/**
 * Tracks whether the user is actively chaining keyboard navigation shortcuts across sessions/tabs/workspaces.
 * Armed only by keyboard-initiated navigation shortcuts; cleared immediately on any pointer click, text input,
 * IME composition, window blur, or non-navigation key.
 */
export class NavChain {
  private _active = false;

  get active(): boolean {
    return this._active;
  }

  /** Arm after an explicit keyboard navigation shortcut. */
  mark(): void {
    this._active = true;
  }

  /** End the chain immediately (pointer click, typing, composition, blur, or non-nav key). */
  clear(): void {
    this._active = false;
  }
}

export const navChain = new NavChain();
