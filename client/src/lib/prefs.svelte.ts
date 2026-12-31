/**
 * Device preferences: theme, accent colour, notification sound, keyboard shortcuts. Kept on this device only
 * (localStorage + durable mirror); a settings file or backup carries them through `capture` / `apply`.
 */
import { ACCENT_COLORS, isCustomAccent } from "@shared/device-prefs";
import { luminance, parseColor } from "./pipaya-logo";
import { MAX_VOLUME, play, preview, volumeGain, type Cue } from "./sound";
import { ACTIONS, canonCombo, bindingsFrom, DEFAULT_BINDINGS, fixedActionFor, isActionId, type ActionId } from "./keys";
import { extensions } from "./extensions/host.svelte";
import { syncSystemBars, syncWindowTheme } from "./native-push";
import { setDurableSetting } from "./durable-storage";
import { K, read, write } from "./persist";
import { applyUiScale, clampScale, stepScale } from "./ui-scale";
import { DEFAULT_FOOTER, moveFooterItem, sanitizeFooter, type FooterItemId, type FooterPrefs } from "./footer-prefs";
import { DEFAULT_TERMINAL, sanitizeTerminal, type TerminalPrefs } from "./terminal-prefs";
import { parseHoldToQueue } from "./send-hold";
import { setReducedMotionOverride } from "./motion";
import { parseSeasonal } from "./seasonal";
import {
  parseMentionHover,
  parseReducedMotionPref,
  parseRunningEnterMode,
  parseSendKeyMode,
  parseSessionOpenMode,
  type ReducedMotionPref,
  type RunningEnterMode,
  type SendKeyMode,
  type SessionOpenMode,
} from "./ux-prefs";

import { parseLimitAlertAt, parseLimitStripMode, type LimitAlertAt, type LimitStripMode } from "./limit-strip";
import { DEFAULT_VOICE_DUCK_LEVEL, mediaDuck, parseVoiceDuckLevel, parseVoiceDuckMedia } from "./media-duck";

const readHiddenTiles = (): string[] => {
  const raw = read<unknown>(K.limitHidden, []);
  return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string" && x.length <= 80).slice(0, 50) : [];
};

export type ThemePref = "system" | "dark" | "light";

/** Slider value, 0-MAX_VOLUME where 100 is the base loudness. */
function readVolume(): number {
  const v = read<number | null>(K.volume, null);
  return typeof v === "number" ? Math.min(MAX_VOLUME, Math.max(0, v)) : 100;
}

function reserveSend(bindings: Record<ActionId,string>, mode: SendKeyMode) {
  if (mode === "mod-enter") for (const a of ACTIONS) if (bindings[a.id] === "Mod+Enter") bindings[a.id] = "";
  return bindings;
}
const readBindings = () => reserveSend(bindingsFrom(read<Record<string, unknown> | null>(K.keys, null)), parseSendKeyMode(read(K.sendKey, "enter")));

export type AccentColor = (typeof ACCENT_COLORS)[number] | `#${string}`;

// Preserve the chosen RGB unless text needs more contrast against the theme surface.
function readableAccent(hex: string, dark: boolean): string {
  const rgb = parseColor(hex)!.slice(0, 3);
  for (let step = 0; step <= 100; step++) {
    const [r, g, b] = rgb.map((c) => Math.round(c + ((dark ? 255 : 0) - c) * step / 100));
    const light = luminance(r, g, b);
    if (dark ? light >= 0.22 : light <= 0.16) return step ? `rgb(${r}, ${g}, ${b})` : hex;
  }
  return hex;
}

/** A stored accent colour; anything else (no choice yet, an older app, a hand-edited backup, a broken write) is blue. */
function parseAccentColor(raw: unknown): AccentColor {
  if (isCustomAccent(raw)) return raw;
  return ACCENT_COLORS.find((color) => color === raw) ?? "blue";
}

const readAccentColor = () => parseAccentColor(read<unknown>(K.accentColor, "blue"));

// Stored as a bare string because index.html reads it before the app boots.
function readTheme(): ThemePref {
  try {
    const v = localStorage.getItem(K.theme);
    return v === "dark" || v === "light" ? v : "system";
  } catch {
    return "system";
  }
}

export interface PreferenceValues {
  theme?: ThemePref;
  sound?: boolean;
  volume?: number;
}

export interface FullPreferenceValues extends PreferenceValues {
  accentColor?: AccentColor;
  uiScale?: number;
  expandWork?: boolean;
  holdToQueue?: boolean;
  mcpAutocomplete?: boolean;
  mentionClick?: SessionOpenMode;
  graphClick?: SessionOpenMode;
  noticeClick?: SessionOpenMode;
  mentionHover?: boolean;
  seasonal?: boolean;
  sendKey?: SendKeyMode;
  runningEnter?: RunningEnterMode;
  cliRunningEnter?: RunningEnterMode;
  reducedMotion?: ReducedMotionPref;
  nativeInputKeys?: boolean;
  voiceKeyInInputs?: boolean;
  voiceDuckMedia?: boolean;
  voiceDuckLevel?: number;
  tray?: boolean;
  limitStrip?: LimitStripMode;
  limitAlert?: LimitAlertAt;
  terminal?: TerminalPrefs;
  footer?: FooterPrefs;
}

export class Preferences {
  theme = $state<ThemePref>(readTheme());
  /** Accent colour of primary actions, links and highlights; `data-accent-color` on the root element asks the CSS for it. */
  accentColor = $state<AccentColor>(readAccentColor());
  prefersDark = $state(typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches);
  soundOn = $state(read<boolean>(K.sound, true));
  soundVolume = $state(readVolume());
  /** Whole-app zoom in percent (100 = normal). */
  uiScale = $state(clampScale(read<unknown>(K.uiScale, 100)));
  bindings = $state<Record<ActionId, string>>(readBindings());
  terminal = $state<TerminalPrefs>(sanitizeTerminal(read<unknown>(K.terminal, null)));
  footer = $state<FooterPrefs>(sanitizeFooter(read<unknown>(K.footer, null)));
  /** Work boxes (the tool calls of a reply) show every step open instead of one summary line. */
  expandWork = $state(read<boolean>(K.expandWork, false) === true);
  /** Touch: holding the send button while running queues directly instead of opening the steer/queue chooser. */
  holdToQueue = $state(parseHoldToQueue(read<unknown>(K.holdToQueue, false)));
  /** The composer suggests MCP servers as the user types (on unless turned off). */
  mcpAutocomplete = $state(read<unknown>(K.mcpAutocomplete, true) !== false);
  /** Clicking a `@mention` tag peeks in the quick modal or navigates straight to the session. */
  mentionClick = $state<SessionOpenMode>(parseSessionOpenMode(read<unknown>(K.mentionClick, "peek"), "peek"));
  /** Clicking a session card/row in graph view peeks in the quick modal or navigates straight to the session. */
  graphClick = $state<SessionOpenMode>(parseSessionOpenMode(read<unknown>(K.graphClick, "peek"), "peek"));
  /** Clicking a done/failed notice toast peeks in the quick modal or navigates straight to the session. */
  noticeClick = $state<SessionOpenMode>(parseSessionOpenMode(read<unknown>(K.noticeClick, "open"), "open"));
  /** Show the floating preview card on mouse hover over `@mention` chips. */
  mentionHover = $state<boolean>(parseMentionHover(read<unknown>(K.mentionHover, true)));
  /** Desert landscape on the empty chat screen. */
  seasonal = $state<boolean>(parseSeasonal(read<unknown>(K.seasonal, true)));
  /** Desktop composer send key ("enter" = Enter, "mod-enter" = Ctrl/⌘+Enter). */
  sendKey = $state<SendKeyMode>(parseSendKeyMode(read<unknown>(K.sendKey, "enter")));
  /** Primary send-key behavior while a run is active ("steer" = inject mid-run, "queue" = follow up after). */
  // Keep explicit CLI choices independent, with the same default key order as native chats.
  cliRunningEnter = $state<RunningEnterMode>(parseRunningEnterMode(read<unknown>(K.cliRunningEnter, null)));
  runningEnter = $state<RunningEnterMode>(parseRunningEnterMode(read<unknown>(K.runningEnter, "steer")));
  /** In-app reduced motion ("system" follows OS prefers-reduced-motion; "on" forces reduced motion). */
  reducedMotion = $state<ReducedMotionPref>(parseReducedMotionPref(read<unknown>(K.reducedMotion, "system")));
  prefersReducedMotion = $state(typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches);
  /** Prefer OS text-editing shortcuts (e.g. ⌘←/→ line jump) inside focused text inputs over custom app shortcuts. */
  nativeInputKeys = $state(read<unknown>(K.nativeInputKeys, true) !== false);
  /** The voice input shortcut fires even while a text field or terminal has focus (its key then types nothing). */
  voiceKeyInInputs = $state(read<unknown>(K.voiceKeyInInputs, false) === true);
  /** Lower device/page media volume while voice input (STT) is recording. */
  voiceDuckMedia = $state(parseVoiceDuckMedia(read<unknown>(K.voiceDuckMedia, false)));
  /** Target media volume percent (0-80) while voice input is recording (desktop/web). */
  voiceDuckLevel = $state(parseVoiceDuckLevel(read<unknown>(K.voiceDuckLevel, DEFAULT_VOICE_DUCK_LEVEL)));
  /** The tray (menu bar) icon of the Windows and macOS apps. */
  tray = $state(read<unknown>(K.tray, true) !== false);
  /** The account limit strip: header right end (sidebar top on a phone), or off. */
  limitStrip = $state<LimitStripMode>(parseLimitStripMode(read<unknown>(K.limitStrip, "auto")));
  /** Remaining percent that raises a toast once per window; 0 never. */
  limitAlert = $state<LimitAlertAt>(parseLimitAlertAt(read<unknown>(K.limitAlert, 10)));
  /** Strip tiles the user left out. */
  limitHidden = $state<string[]>(readHiddenTiles());
  /** The shortcut editor is capturing keys: global shortcuts stand down. */
  recordingKey = $state(false);

  /** Apply the theme and accent colour now, and follow the OS when the theme is "system". */
  init() {
    this.applyTheme();
    this.applyAccentColor();
    this.applyReducedMotion();
    applyUiScale(this.uiScale);
    matchMedia("(prefers-color-scheme: dark)").addEventListener("change", (e) => {
      this.prefersDark = e.matches;
      if (this.theme === "system") this.applyTheme();
    });
    matchMedia("(prefers-reduced-motion: reduce)").addEventListener("change", (e) => {
      this.prefersReducedMotion = e.matches;
      this.applyReducedMotion();
    });
  }

  /** Durable storage brought back what the WebView had lost: read everything again. */
  reload() {
    this.theme = readTheme();
    this.accentColor = readAccentColor();
    this.bindings = readBindings();
    this.soundOn = read<boolean>(K.sound, true);
    this.soundVolume = readVolume();
    this.terminal = sanitizeTerminal(read<unknown>(K.terminal, null));
    this.footer = sanitizeFooter(read<unknown>(K.footer, null));
    this.expandWork = read<boolean>(K.expandWork, false) === true;
    this.holdToQueue = parseHoldToQueue(read<unknown>(K.holdToQueue, false));
    this.mcpAutocomplete = read<unknown>(K.mcpAutocomplete, true) !== false;
    this.mentionClick = parseSessionOpenMode(read<unknown>(K.mentionClick, "peek"), "peek");
    this.graphClick = parseSessionOpenMode(read<unknown>(K.graphClick, "peek"), "peek");
    this.noticeClick = parseSessionOpenMode(read<unknown>(K.noticeClick, "open"), "open");
    this.mentionHover = parseMentionHover(read<unknown>(K.mentionHover, true));
    this.seasonal = parseSeasonal(read<unknown>(K.seasonal, true));
    this.sendKey = parseSendKeyMode(read<unknown>(K.sendKey, "enter"));
    this.cliRunningEnter = parseRunningEnterMode(read<unknown>(K.cliRunningEnter, null));
    this.runningEnter = parseRunningEnterMode(read<unknown>(K.runningEnter, "steer"));
    this.reducedMotion = parseReducedMotionPref(read<unknown>(K.reducedMotion, "system"));
    this.nativeInputKeys = read<unknown>(K.nativeInputKeys, true) !== false;
    this.voiceKeyInInputs = read<unknown>(K.voiceKeyInInputs, false) === true;
    this.voiceDuckMedia = parseVoiceDuckMedia(read<unknown>(K.voiceDuckMedia, false));
    this.voiceDuckLevel = parseVoiceDuckLevel(read<unknown>(K.voiceDuckLevel, DEFAULT_VOICE_DUCK_LEVEL));
    this.tray = read<unknown>(K.tray, true) !== false;
    this.limitStrip = parseLimitStripMode(read<unknown>(K.limitStrip, "auto"));
    this.limitAlert = parseLimitAlertAt(read<unknown>(K.limitAlert, 10));
    this.limitHidden = readHiddenTiles();
    this.uiScale = clampScale(read<unknown>(K.uiScale, 100));
    applyUiScale(this.uiScale);
    this.applyTheme();
    this.applyAccentColor();
    this.applyReducedMotion();
  }

  /* ---------- theme ---------- */

  setTheme(t: ThemePref) {
    this.theme = t;
    try {
      localStorage.setItem(K.theme, t);
      void setDurableSetting(K.theme, JSON.stringify(t));
    } catch {
      /* storage unavailable */
    }
    this.applyTheme();
  }

  get resolvedDark(): boolean {
    return this.theme === "dark" || (this.theme === "system" && this.prefersDark);
  }

  private applyTheme() {
    const dark = this.resolvedDark;
    const root = document.documentElement;
    if (root.dataset.theme && root.dataset.theme !== (dark ? "dark" : "light")) {
      // Flip every colour in one frame (see `.theme-switching` in app.css).
      root.classList.add("theme-switching");
      requestAnimationFrame(() => requestAnimationFrame(() => root.classList.remove("theme-switching")));
    }
    root.dataset.theme = dark ? "dark" : "light";
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", dark ? "#161616" : "#ffffff");
    extensions.applyThemes();
    // After the new colours are in force: the bars copy --bg as it is now.
    requestAnimationFrame(() => syncSystemBars());
    // The desktop window frame follows the choice made here (or the OS when it is "system"), not only the page inside it.
    syncWindowTheme(this.theme);
  }

  /* ---------- accent colour ---------- */

  /** Recolour at once (the page needs no reload), then keep the choice for the next start. */
  setAccentColor(color: AccentColor) {
    this.accentColor = parseAccentColor(color);
    this.applyAccentColor();
    write(K.accentColor, this.accentColor);
  }

  private applyAccentColor() {
    if (typeof document === "undefined") return;
    const root = document.documentElement;
    const color = this.accentColor;
    root.dataset.accentColor = color;
    for (const theme of ["dark", "light"]) {
      const key = `--custom-primary-${theme}`;
      if (isCustomAccent(color)) root.style.setProperty(key, readableAccent(color, theme === "dark"));
      else root.style.removeProperty(key);
    }
  }

  /* ---------- zoom ---------- */

  setUiScale(percent: number) {
    this.uiScale = clampScale(percent);
    write(K.uiScale, this.uiScale);
    applyUiScale(this.uiScale);
  }

  /** One step up (+1) or down (-1). */
  stepUiScale(dir: 1 | -1) {
    this.setUiScale(stepScale(this.uiScale, dir));
  }

  /* ---------- sound ---------- */

  /** Play a cue. It sounds even while the user is watching that very session; only the sound setting silences it. */
  cue(c: Cue) {
    if (!this.soundOn) return;
    play(c, volumeGain(this.soundVolume));
  }

  setSound(on: boolean) {
    this.soundOn = on;
    write(K.sound, on);
    if (on) void preview("done", volumeGain(this.soundVolume)); // preview, and unlocks audio from this very click
  }

  setSoundVolume(percent: number) {
    this.soundVolume = Math.min(MAX_VOLUME, Math.max(0, Math.round(percent)));
    write(K.volume, this.soundVolume);
  }

  /** Let the user hear the current volume (called when they let go of the slider) */
  previewSound() {
    play("done", volumeGain(this.soundVolume));
  }

  /* ---------- work boxes ---------- */

  setExpandWork(on: boolean) {
    this.expandWork = on;
    write(K.expandWork, on);
  }

  /* ---------- touch send ---------- */

  setHoldToQueue(on: boolean) {
    this.holdToQueue = on;
    write(K.holdToQueue, on);
  }

  /* ---------- composer suggestions ---------- */

  setMcpAutocomplete(on: boolean) {
    this.mcpAutocomplete = on;
    write(K.mcpAutocomplete, on);
  }

  /* ---------- session navigation & input UX ---------- */

  setMentionClick(mode: SessionOpenMode) {
    this.mentionClick = parseSessionOpenMode(mode, "peek");
    write(K.mentionClick, this.mentionClick);
  }

  setGraphClick(mode: SessionOpenMode) {
    this.graphClick = parseSessionOpenMode(mode, "peek");
    write(K.graphClick, this.graphClick);
  }

  setNoticeClick(mode: SessionOpenMode) {
    this.noticeClick = parseSessionOpenMode(mode, "open");
    write(K.noticeClick, this.noticeClick);
  }

  setTray(on: boolean) {
    this.tray = on;
    write(K.tray, on);
  }

  setLimitStrip(mode: LimitStripMode) {
    this.limitStrip = parseLimitStripMode(mode);
    write(K.limitStrip, this.limitStrip);
  }

  setLimitAlert(at: LimitAlertAt) {
    this.limitAlert = parseLimitAlertAt(at);
    write(K.limitAlert, this.limitAlert);
  }

  /** Show or leave out one strip tile. */
  setLimitTileShown(id: string, shown: boolean) {
    const rest = this.limitHidden.filter((x) => x !== id);
    this.limitHidden = shown ? rest : [...rest, id].slice(-50);
    write(K.limitHidden, this.limitHidden);
  }

  setMentionHover(on: boolean) {
    this.mentionHover = on;
    write(K.mentionHover, on);
  }

  setSeasonal(on: boolean) {
    this.seasonal = on;
    write(K.seasonal, on);
  }

  setSendKey(mode: SendKeyMode) {
    this.sendKey = parseSendKeyMode(mode);
    write(K.sendKey, this.sendKey);
    reserveSend(this.bindings, this.sendKey);
  }

  setCliRunningEnter(mode: RunningEnterMode) {
    this.cliRunningEnter = parseRunningEnterMode(mode);
    write(K.cliRunningEnter, this.cliRunningEnter);
  }

  setRunningEnter(mode: RunningEnterMode) {
    this.runningEnter = parseRunningEnterMode(mode);
    write(K.runningEnter, this.runningEnter);
  }

  /* ---------- reduced motion ---------- */

  get isReducedMotion(): boolean {
    return this.reducedMotion === "on" || this.prefersReducedMotion;
  }

  setReducedMotion(pref: ReducedMotionPref) {
    this.reducedMotion = parseReducedMotionPref(pref);
    write(K.reducedMotion, this.reducedMotion);
    this.applyReducedMotion();
  }

  private applyReducedMotion() {
    const force = this.reducedMotion === "on";
    setReducedMotionOverride(force);
    if (typeof document === "undefined") return;
    if (force) document.documentElement.dataset.reducedMotion = "true";
    else delete document.documentElement.dataset.reducedMotion;
  }

  /* ---------- terminal ---------- */

  setTerminal(patch: Partial<TerminalPrefs>) {
    this.terminal = sanitizeTerminal({ ...this.terminal, ...patch });
    write(K.terminal, this.terminal);
  }

  resetTerminal() {
    this.terminal = { ...DEFAULT_TERMINAL };
    write(K.terminal, this.terminal);
  }

  /* ---------- footer ---------- */

  setFooter(patch: Partial<FooterPrefs>) {
    this.footer = sanitizeFooter({ ...this.footer, ...patch });
    write(K.footer, this.footer);
  }

  toggleFooterItem(id: FooterItemId, show: boolean) {
    this.setFooter({ hidden: show ? this.footer.hidden.filter((x) => x !== id) : [...this.footer.hidden, id] });
  }

  moveFooterItem(id: FooterItemId, dir: -1 | 1) {
    this.setFooter({ order: moveFooterItem(this.footer.order, id, dir) });
  }

  resetFooter() {
    this.footer = sanitizeFooter(DEFAULT_FOOTER);
    write(K.footer, this.footer);
  }

  /* ---------- shortcuts ---------- */

  setNativeInputKeys(on: boolean) {
    this.nativeInputKeys = on;
    write(K.nativeInputKeys, on);
  }

  setVoiceKeyInInputs(on: boolean) {
    this.voiceKeyInInputs = on;
    write(K.voiceKeyInInputs, on);
  }

  setVoiceDuckMedia(on: boolean) {
    this.voiceDuckMedia = on;
    write(K.voiceDuckMedia, on);
    if (!on) void mediaDuck.release();
  }

  setVoiceDuckLevel(percent: number) {
    this.voiceDuckLevel = parseVoiceDuckLevel(percent);
    write(K.voiceDuckLevel, this.voiceDuckLevel);
  }

  /** Apply an updated duck level immediately if a recording is currently ducking media. */
  applyVoiceDuckLevel() {
    if (this.voiceDuckMedia && mediaDuck.ducked) void mediaDuck.acquire(this.voiceDuckLevel);
  }

  /** Bind `combo` to `id`. A combo can only do one thing, so another action holding it is unbound and returned. */
  setBinding(id: ActionId, combo: string): ActionId | null {
    if (ACTIONS.find((a) => a.id === id)?.fixed) return null;
    // a fixed shortcut (Esc, Enter, F2) stays with its action
    if (fixedActionFor(combo) || (this.sendKey === "mod-enter" && combo === "Mod+Enter")) return null;
    let taken: ActionId | null = null;
    const next = { ...this.bindings, [id]: combo };
    if (combo) {
      for (const a of ACTIONS) {
        if (a.id !== id && canonCombo(next[a.id]) === canonCombo(combo)) {
          next[a.id] = "";
          taken = a.id;
        }
      }
    }
    this.bindings = next;
    this.saveBindings();
    return taken;
  }

  resetBindings(id?: ActionId) {
    if (id) return void this.setBinding(id, DEFAULT_BINDINGS[id]);
    this.bindings = { ...DEFAULT_BINDINGS };
    this.saveBindings();
  }

  private saveBindings() {
    write(K.keys, this.changedBindings());
  }

  /** Shortcuts that differ from the default: what a settings file carries, so a later default change still applies. */
  changedBindings(): Record<string, string> {
    const diff: Record<string, string> = {};
    for (const a of ACTIONS) if (!a.fixed && this.bindings[a.id] !== a.default) diff[a.id] = this.bindings[a.id];
    return diff;
  }

  /** Set shortcuts from a file. An action the file does not mention keeps what it has; a combo already used elsewhere frees that other action. */
  mergeBindings(keybindings: Record<string, string> | undefined) {
    if (!keybindings) return;
    const next = { ...this.bindings };
    for (const [id, combo] of Object.entries(keybindings)) {
      if (!isActionId(id) || ACTIONS.find(a => a.id === id)?.fixed || fixedActionFor(combo) || (this.sendKey === "mod-enter" && combo === "Mod+Enter")) continue;
      if (combo) for (const a of ACTIONS) if (a.id !== id && canonCombo(next[a.id]) === canonCombo(combo) && !(a.id in keybindings)) next[a.id] = "";
      next[id] = combo;
    }
    this.bindings = next;
    this.saveBindings();
  }

  /** Replace every shortcut (a backup restore): unnamed actions go back to their default. */
  replaceBindings(keybindings: Record<string, string>) {
    this.bindings = reserveSend(bindingsFrom(keybindings), this.sendKey);
    this.saveBindings();
  }

  /* ---------- settings files ---------- */

  capture(): Required<PreferenceValues> {
    return { theme: this.theme, sound: this.soundOn, volume: this.soundVolume };
  }

  apply(p: PreferenceValues) {
    if (p.theme !== undefined) this.setTheme(p.theme);
    if (p.sound !== undefined) {
      this.soundOn = p.sound;
      write(K.sound, p.sound);
    }
    if (p.volume !== undefined) this.setSoundVolume(p.volume);
  }

  captureFull(): FullPreferenceValues {
    return {
      theme: this.theme,
      sound: this.soundOn,
      volume: this.soundVolume,
      accentColor: this.accentColor,
      uiScale: this.uiScale,
      expandWork: this.expandWork,
      holdToQueue: this.holdToQueue,
      mcpAutocomplete: this.mcpAutocomplete,
      mentionClick: this.mentionClick,
      graphClick: this.graphClick,
      noticeClick: this.noticeClick,
      mentionHover: this.mentionHover,
      seasonal: this.seasonal,
      sendKey: this.sendKey,
      runningEnter: this.runningEnter,
      cliRunningEnter: this.cliRunningEnter,
      reducedMotion: this.reducedMotion,
      nativeInputKeys: this.nativeInputKeys,
      voiceKeyInInputs: this.voiceKeyInInputs,
      voiceDuckMedia: this.voiceDuckMedia,
      voiceDuckLevel: this.voiceDuckLevel,
      tray: this.tray,
      limitStrip: this.limitStrip,
      limitAlert: this.limitAlert,
      terminal: { ...this.terminal },
      footer: { ...this.footer, order: [...this.footer.order], hidden: [...this.footer.hidden] },
    };
  }

  applyFull(p: FullPreferenceValues) {
    this.apply(p);
    if (p.accentColor !== undefined) this.setAccentColor(p.accentColor);
    if (typeof p.uiScale === "number") this.setUiScale(p.uiScale);
    if (typeof p.expandWork === "boolean") this.setExpandWork(p.expandWork);
    if (typeof p.holdToQueue === "boolean") this.setHoldToQueue(p.holdToQueue);
    if (typeof p.mcpAutocomplete === "boolean") this.setMcpAutocomplete(p.mcpAutocomplete);
    if (p.mentionClick !== undefined) this.setMentionClick(parseSessionOpenMode(p.mentionClick, "peek"));
    if (p.graphClick !== undefined) this.setGraphClick(parseSessionOpenMode(p.graphClick, "peek"));
    if (p.noticeClick !== undefined) this.setNoticeClick(parseSessionOpenMode(p.noticeClick, "open"));
    if (typeof p.mentionHover === "boolean") this.setMentionHover(p.mentionHover);
    if (typeof p.seasonal === "boolean") this.setSeasonal(p.seasonal);
    if (p.sendKey !== undefined) this.setSendKey(parseSendKeyMode(p.sendKey));
    if (p.cliRunningEnter !== undefined) this.setCliRunningEnter(p.cliRunningEnter);
    if (p.runningEnter !== undefined) this.setRunningEnter(parseRunningEnterMode(p.runningEnter));
    if (p.reducedMotion !== undefined) this.setReducedMotion(parseReducedMotionPref(p.reducedMotion));
    if (typeof p.nativeInputKeys === "boolean") this.setNativeInputKeys(p.nativeInputKeys);
    if (typeof p.voiceKeyInInputs === "boolean") this.setVoiceKeyInInputs(p.voiceKeyInInputs);
    if (typeof p.voiceDuckMedia === "boolean") this.setVoiceDuckMedia(p.voiceDuckMedia);
    if (typeof p.voiceDuckLevel === "number") this.setVoiceDuckLevel(p.voiceDuckLevel);
    if (typeof p.tray === "boolean") this.setTray(p.tray);
    if (p.limitStrip !== undefined) this.setLimitStrip(parseLimitStripMode(p.limitStrip));
    if (p.limitAlert !== undefined) this.setLimitAlert(parseLimitAlertAt(p.limitAlert));
    if (p.terminal !== undefined) {
      this.terminal = sanitizeTerminal(p.terminal);
      write(K.terminal, this.terminal);
    }
    if (p.footer !== undefined) {
      this.footer = sanitizeFooter(p.footer);
      write(K.footer, this.footer);
    }
  }
}
