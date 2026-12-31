/**
 * Local persistence for the app's own state: every key it keeps in localStorage, and the read/write pair that also
 * mirrors writes to durable storage (so a WebView that clears localStorage gets them back; see durable-storage.ts).
 */
import { SERVER_LIST } from "./server-backup";
import { removeDurableSetting, setDurableSetting } from "./durable-storage";

export const K = {
  servers: SERVER_LIST,
  currentServer: "pipaya.server",
  theme: "pipaya.theme",
  accentColor: "pipaya.accentColor", // accent colour of primary actions, links and highlights (blue when never picked)
  active: "pipaya.active", // per server: pipaya.active.<serverId>
  draft: "pipaya.draft",
  nextConnections: "pipaya.composer.nextConnections", // unsent cross-connection model choices keyed by server and session
  legacyDraftOwner: "pipaya.composer.legacyOwner", // sole possible original server, or null when ambiguous
  sendLocks: "pipaya.composer.sendLocks",
  drafts: "pipaya.composer.drafts", // unsent composer text and revision by [server, session]
  sidebar: "pipaya.sidebar", // "1" when collapsed (desktop)
  sidebarW: "pipaya.sidebar.w", // desktop width in px
  dock: "pipaya.dock", // true when right extension dock is collapsed (desktop)
  sessionLaunch: "pipaya.session.launch", // per server: default and recent { provider, model }
  workdir: "pipaya.workdir", // per server: pipaya.workdir.<serverId>
  sound: "pipaya.sound", // notification sounds on/off
  volume: "pipaya.volume2", // notification volume, 0-200 (100 = base loudness)
  escalate: "pipaya.notify.escalate", // per server: pipaya.notify.escalate.<serverId>
  quietPeers: "pipaya.notify.quietPeers", // per server: pipaya.notify.quietPeers.<serverId>, "false" = also notify about agent-to-agent runs
  favModels: "pipaya.fav.models", // per server: pipaya.fav.models.<serverId>, entries "<provider>\u0000<modelId>"
  favDirs: "pipaya.fav.dirs", // per server: pipaya.fav.dirs.<serverId>, absolute directory paths
  favSkills: "pipaya.fav.skills", // per server: pipaya.fav.skills.<serverId>, starred `/` menu keys in display order (bare skill names, /command, prompt:name, ext:prefix:name; shared cap MAX_FAV_SKILLS)
  terminal: "pipaya.terminal", // terminal look: { fontFamily, fontSize, lineHeight, cursorBlink, scrollback }
  footer: "pipaya.footer", // footer items: { order, hidden, layout, align, speed }
  uiScale: "pipaya.uiscale", // whole-app zoom in percent, 50-200 (100 = normal)
  expandWork: "pipaya.work.expand", // work boxes (a reply's tool calls) open by default: true | false
  holdToQueue: "pipaya.touch.holdToQueue", // mobile: long-press the send button while running to queue directly instead of opening the menu: true | false
  mcpAutocomplete: "pipaya.input.mcpAutocomplete", // composer suggests MCP servers while typing: true | false
  mentionClick: "pipaya.click.mention", // @mention click action: "peek" | "open"
  graphClick: "pipaya.click.graph", // graph session click action: "peek" | "open"
  noticeClick: "pipaya.click.notice", // done/failed toast notice click action: "peek" | "open"
  seasonal: "pipaya.seasonal", // Desert landscape on the empty chat screen: true | false
  mentionHover: "pipaya.hover.mention", // show floating hover preview card on @mentions: true | false
  sendKey: "pipaya.input.sendKey", // desktop composer send key: "enter" | "mod-enter"
  cliRunningEnter: "pipaya.input.cliRunningEnter",
  runningEnter: "pipaya.input.runningEnter", // primary send-key action while agent is running: "steer" | "queue"
  reducedMotion: "pipaya.motion.reduced", // in-app reduced motion: "system" | "on"
  keys: "pipaya.keys", // shortcut overrides: { <action>: combo | "" }
  nativeInputKeys: "pipaya.keys.nativeInput", // prefer OS text-editing shortcuts (Cmd/Ctrl+Arrow, etc.) in text fields: true | false
  voiceKeyInInputs: "pipaya.keys.voiceInInputs", // the voice input shortcut also fires from a focused text field or terminal: true | false
  voiceDuckMedia: "pipaya.voice.duckMedia", // lower other media volume while voice input (STT) is recording: true | false
  voiceDuckLevel: "pipaya.voice.duckLevel", // target media volume percent (0-80) while voice input is recording
  settingsFold: "pipaya.settings.fold", // settings sections folded or unfolded by the user: { <tabId>: true (folded) | false }
  folded: "pipaya.folded", // sidebar tree nodes collapsed: "<serverId>", "project\u0000<serverId>\u0000<root>", "branch\u0000<serverId>\u0000<path>", "group\u0000<groupId>"
  openDirs: "pipaya.opendirs", // sidebar folders opened to list their tabs (folders start folded): ["<serverId>\u0000<workdir>", ...]
  pendingTreeFolds: "pipaya.pendingtreefolds", // pre-tree folder paths awaiting local fold carry-over by server
  foldedProjectDirs: "pipaya.foldedprojdirs", // folders inside a project folded by hand (they start open): ["<serverId>\u0000<workdir>", ...]
  tabOrder: "pipaya.taborder", // tab order set by dragging (sidebar and tab bar): { <serverId>: [groupId | sessionId | terminalId, ...] }
  fullGroups: "pipaya.fullgroups", // groups shown one pane at a time with a tab strip: [groupId, ...]
  groupDir: "pipaya.groupdir", // folder a group is listed under, fixed once seen: { <serverId>: { <groupId>: cwd } }
  pinnedTabs: "pipaya.pinnedtabs", // tabs pinned to the top of their folder: { <serverId>: [groupId | sessionId | terminalId, ...] }
  pinnedDirs: "pipaya.pinneddirs", // folders pinned to the sidebar, kept even with no tabs: { <serverId>: [cwd, ...] }
  dirNames: "pipaya.dirnames", // names given to folders, shown instead of the path's tail: { <serverId>: { <cwd>: name } }
  projectNames: "pipaya.projectnames", // names given to git repository projects, kept apart from folder names: { <serverId>: { <root>: name } }
  legacyNoProjectNames: "pipaya.legacyNoProjectNames", // server ids observed to reject `projectNames` with 400 (older than v0.10.10)
  pendingProjectNamesMerge: "pipaya.pendingProjectNamesMerge", // server ids with unconfirmed v0.10.9 -> v0.10.10+ projectNames migration pending PUT settlement
  dirOrder: "pipaya.dirorder", // sidebar directory order set by dragging: { <serverId>: [cwd, ...] }
  projects: "pipaya.projects", // hand-made sidebar projects: { <serverId>: [{ id, name, dirs: [cwd, ...] }, ...] }
  hints: "pipaya.hints.seen", // one-time touch hints already shown on this device: ["mic-hold", "steer-hold", ...]
  tray: "pipaya.tray", // tray (menu bar) icon of the Windows and macOS apps: true | false
  limitStrip: "pipaya.limits.strip", // account limit strip in the header (sidebar top on a phone): "auto" | "off"
  limitAlert: "pipaya.limits.alert", // toast when a window's remaining share drops to this percent: 0 (never) | 10 | 20 | 30
  limitHidden: "pipaya.limits.hidden", // limit strip tiles left out: [tile id, ...] 
  limitView: "pipaya.limits.view", // where the limit strip and sheet were: { <serverId>: { strip, sheet, open: [account key, ...] } }
  ungrouped: "pipaya.ungrouped", // folders taken out of their git repository's project: { <serverId>: [cwd, ...] }
};

export function read<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

/** Forget a value here and in durable storage, so the next read gets the fallback. */
export function remove(key: string) {
  try {
    localStorage.removeItem(key);
    void removeDurableSetting(key);
  } catch {
    /* storage unavailable */
  }
}

export function write(key: string, value: unknown) {
  try {
    const json = JSON.stringify(value);
    localStorage.setItem(key, json);
    void setDurableSetting(key, json);
  } catch {
    /* storage unavailable */
  }
}
