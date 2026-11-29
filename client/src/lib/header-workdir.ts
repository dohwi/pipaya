/**
 * What the header's second line shows for the working folder, and whether it can be changed there.
 *  - `pick`: a brand-new unsent chat or a fresh empty session; opens the folder picker (where new chats start)
 *  - `move`: an existing chat in a git repository; moves it to another worktree of the same repository
 *  - `readonly`: an existing chat outside git; only shows the folder
 *  - `none`: the header keeps its own subtitle (file, terminal, rename in progress, multi-pane group)
 */
export type HeaderWorkdirKind = "none" | "pick" | "move" | "readonly";

export interface HeaderWorkdirInput {
	activeFile: boolean;
	renaming: boolean;
	/** a session is open (not a brand-new chat) */
	hasSession: boolean;
	/** a terminal is open */
	hasTerm: boolean;
	/** a group is open */
	inGroup: boolean;
	/** the single member shown inside a group (phone, zoom): a chat, a shell or none */
	crumb: "chat" | "shell" | null;
	/** the session is ready, loaded without error and has no message yet */
	empty: boolean;
	/** the folder is a git repository (a worktree move is possible) */
	repo: boolean;
	moved: boolean;
	running: boolean;
	offline: boolean;
}

export interface HeaderWorkdir {
	kind: HeaderWorkdirKind;
	/** the button is shown but cannot be pressed */
	disabled: boolean;
	icon: "folder" | "fork";
	/** the chat is the group's crumb or the session itself (not a brand-new chat) */
	existing: boolean;
}

const NONE: HeaderWorkdir = { kind: "none", disabled: false, icon: "folder", existing: false };

export function headerWorkdir(i: HeaderWorkdirInput): HeaderWorkdir {
	if (i.activeFile || i.renaming) return NONE;
	if (i.inGroup) {
		if (i.crumb !== "chat") return NONE; // multi-pane count, or a shell crumb
	} else if (i.hasTerm) {
		return NONE;
	} else if (!i.hasSession || i.empty) {
		return { kind: "pick", disabled: i.offline, icon: "folder", existing: i.hasSession };
	}
	if (!i.repo) return { kind: "readonly", disabled: false, icon: "folder", existing: true };
	return { kind: "move", disabled: i.offline || i.running, icon: i.moved ? "fork" : "folder", existing: true };
}

/** Context menu entry for the workdir, or null when it cannot be edited right now. */
export function workdirMenuLabel(w: HeaderWorkdir, ko: { pick: string; move: string }): string | null {
	if (w.disabled) return null;
	if (w.kind === "pick") return ko.pick;
	if (w.kind === "move") return ko.move;
	return null;
}
