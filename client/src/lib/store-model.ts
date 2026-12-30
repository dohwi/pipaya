/** Plain types and helpers for the app store: no reactive state, so they can be read (and tested) on their own. */
import { K, read } from "./persist";
import { snapshotSettingsToDurable } from "./durable-storage";
import { THINKING_LEVELS, type DefaultModelSelection, type ServiceTier, type ThinkingLevel } from "./types";
import type { Rect } from "./layout";
import type { Activity } from "./activity";

export type PaletteChatStatus = Activity | "closed";

export interface PaletteItem {
  id: string;
  title: string;
  sub?: string;
  /** When it was last active (ms), shown after `sub` as a live relative time ("3분 전", "어제") in the text face. */
  when?: number;
  /** Small right-aligned tag, e.g. "닫힘". */
  tag?: string;
  keywords?: string;
  status?: PaletteChatStatus;
  /** An open conversation: its agent's logo and `@name` lead the row in the activity colour, like its sidebar row. */
  chat?: { server: string; id: string; handle?: string; modelName?: string };
  /** Tree depth (indentation). */
  depth?: number;
  /** Optional normalised (0..1) pane boxes drawn as a miniature layout preview beside the title. */
  preview?: Rect[];
  current?: boolean;
  dim?: boolean;
}
export type PaletteAction = {
  label: string;
  icon: import("./icons").IconName;
  hint?: string;
} & ({ run: () => void } | { revealCurrent: true });

/** A searchable list shown over the chat; opened by commands such as /tree. */
export interface PaletteSpec {
  onquery?: (query: string, submit: boolean) => void;
  cancel?: () => void;
  closeShortcut?: "commandPalette" | "searchMessages" | "switchServer" | "findChat" | "workStatus" | "recentChats" | "workdir" | "arrangePanes";
  title: string;
  actions?: PaletteAction[];
  items: PaletteItem[];
  empty: string;
  onpick: (item: PaletteItem) => void | Promise<void>;
  loading?: boolean;
  incomplete?: boolean;
  more?: () => Promise<void>;
}

export interface Draft {
  provider: string;
  model: string;
  thinkingLevel: ThinkingLevel;
  serviceTier?: ServiceTier | null;
  /** An agent CLI model chosen with its account (kept there, no automatic switching); absent = the account is automatic */
  accountPinned?: boolean;
}

export interface Server {
  id: string;
  name: string;
  baseUrl: string;
  token: string;
  /** The server bundled with the desktop app; its address and token are managed by the app. */
  local?: boolean;
}

/** Load saved servers. */
export function loadServers(): Server[] {
  const list = read<Server[]>(K.servers, []);
  if (list.length) void snapshotSettingsToDurable();
  return pinLocal(list);
}

/**
 * The desktop app's own server is always the first one and is never dropped: `list` with `local` (the one held, else the
 * one in `list`) at the front, once. Without a local server the list is returned as it is.
 */
export function pinLocal(list: readonly Server[], local: Server | undefined = list.find((s) => s.local)): Server[] {
  if (!local) return [...list];
  // A backup restored from before (its entries carry no `local` flag) may list the same server by id or address again.
  return [local, ...list.filter((s) => s.id !== local.id && !s.local && s.baseUrl !== local.baseUrl)];
}

const DEFAULT_THINKING: ThinkingLevel = "medium";

/** Old/missing/invalid values fall back to the default. */
export function normalizeThinking(v: unknown): ThinkingLevel {
  return THINKING_LEVELS.find((l) => l === v) ?? DEFAULT_THINKING;
}

/** What a new chat starts with when the server has a default: its model, and its strength if it names one. */
export function draftFromDefault(d: DefaultModelSelection): Partial<Draft> {
  return {
    provider: d.provider,
    model: d.model,
    serviceTier: d.serviceTier ?? null,
    ...(d.thinkingLevel ? { thinkingLevel: normalizeThinking(d.thinkingLevel) } : {}),
  };
}

export function readDraft(): Draft {
  const raw = read<Partial<Draft> | null>(K.draft, null);
  const o = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  return {
    // The model is not restored from the last run: new chats start from the server default
    // (see ensureDraftModel / newChat), not from whatever was used most recently.
    provider: "",
    model: "",
    thinkingLevel: normalizeThinking(o.thinkingLevel),
  };
}

/** Where to look for the server by default: same host as the page, port 8787. */
export const defaultServerUrl = (): string =>
  typeof location !== "undefined" &&
  /^https?:$/.test(location.protocol) &&
  location.hostname
    ? `http://${location.hostname}:8787`
    : "http://127.0.0.1:8787";
