/** What a composer knows about a file drag at the pointer. */
export interface FileDrag {
	/** A file or folder from the workspace tree, not from the operating system */
	workspace: boolean;
	/** The drag began in this page (an image in the transcript also reports `Files`) */
	internal: boolean;
	/** The pointer is over this composer's input box */
	inBox: boolean;
	/** The pane under the pointer: this composer's own, another one, or none (sidebar, header, tabs) */
	over: "own" | "other" | "none";
	/** This composer's pane is the focused one */
	focused: boolean;
	/** An open dialog covers this composer */
	covered: boolean;
}

/**
 * Where a drop would attach, or null when this composer must leave it alone. Files from outside go to the pane under
 * the pointer, and anywhere else in the window to the focused pane, so exactly one composer takes them. Workspace
 * files and in-page drags need the input box: a workspace file dropped on the conversation opens in a split instead.
 */
export function fileDropArea(d: FileDrag): "pane" | "box" | null {
	if (d.covered) return null;
	if (d.workspace || d.internal) return d.inBox ? "box" : null;
	return d.over === "own" || (d.over === "none" && d.focused) ? "pane" : null;
}
