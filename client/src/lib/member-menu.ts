import { canScheduleSession } from "./agent-family";
import { windowMenu } from "./session-window-menu";
import { rowMenuEntries } from "./sidebar-model";
import type { MenuItem } from "./context-menu";
import { chooseGroup } from "./group-picker";
import { chooseGroupLayout } from "./layout-picker";
import { formatCombo } from "./keys";
import { chooseWorkdir } from "./workdir-picker";
import { app } from "./store.svelte";

/**
 * The menu of one pane of a split tab outside the sidebar (a session chip, a pane's title bar): the sidebar's own entries for
 * a `member` (`rowMenuEntries`), so every place a pane is listed offers the same things in the same order (renaming, a
 * scheduled task, moving its working tree, arranging its split tab, leaving the group, closing). Dissolving the whole group is left out: that belongs
 * to the split tab's own menus. `extra` entries come right after renaming.
 */
export function memberMenu(id: string, title: string, rename: (id: string, title: string) => void, extra: MenuItem[] = []): MenuItem[] {
	const session = app.session(id);
	const target = app.terminal(id) ? ({ kind: "terminal", x: { id, title } } as const) : ({ kind: "session", x: { id, title } } as const);
	const entries = rowMenuEntries(
		target,
		{
			renameTab: rename,
			sessionSettings: (sid) => app.openSessionSettings(sid),
			media: (sid) => app.openChatMedia(sid),
			copySettings: (sid) => void app.startWithSettings(sid),
			renameGroup: () => {},
			groupWith: chooseGroup,
			closeSession: (sid) => void app.close(sid),
			closeTerminal: (sid) => void app.closeTerminal(sid),
			arrangeGroup: (gid) => chooseGroupLayout(gid),
			arrangeShortcut: app.prefs.bindings.arrangePanes ? formatCombo(app.prefs.bindings.arrangePanes) : undefined,
			groupIdOf: (sid) => app.groupOf(sid)?.id,
			leaveGroup: (sid) => void app.leaveGroup(sid),
			schedule: canScheduleSession(session) ? (sid) => app.openScheduleFor(sid) : undefined,
			moveWorkdir: (x) => void chooseWorkdir(x),
		},
		true,
	);
	const at = entries.findIndex((e) => e.icon === "pencil") + 1;
	return [...windowMenu(app.serverId, target), ...entries.slice(0, at), ...extra, ...entries.slice(at)];
}
