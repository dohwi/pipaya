import { insertToken } from "../composer-text";

/** Drag origin tag set on sidebar rows so tab and pane-header drags stay pane-split drags. */
export const SESSION_DROP_ORIGIN = "sidebar";

export interface SessionDropCandidate {
	readonly id?: string;
	readonly name?: string | null;
	readonly closed?: boolean;
}

export interface SessionDropContext {
	/** Current pane's session id (`null` for a new chat). */
	paneId: string | null | undefined;
	/** Origin tag of the active drag (`"sidebar"` for sidebar session rows). */
	origin?: string | null;
	/** True when the composer is disabled (e.g. offline). */
	disabled?: boolean;
	/** True when the composer is read-only (e.g. voice recording/transcribing, attachment upload, or a readonly pane). */
	readonly?: boolean;
	/** Resolve an active session by its dragged id. */
	getSession: (id: string) => SessionDropCandidate | null | undefined;
}

/**
 * Resolve a dragged id into the bare session mention handle (`name`, without `@`) when this composer can accept it,
 * or `null` otherwise. Only sidebar drags (`origin === "sidebar"`) are accepted so tab and pane-header drags keep
 * splitting panes everywhere including the bottom edge.
 */
export function resolveSessionDropName(draggedId: string | null | undefined, ctx: SessionDropContext): string | null {
	if (!draggedId || ctx.disabled || ctx.readonly) return null;
	if (ctx.origin !== SESSION_DROP_ORIGIN) return null;
	if (ctx.paneId != null && draggedId === ctx.paneId) return null;
	const session = ctx.getSession(draggedId);
	if (!session || session.closed) return null;
	const name = typeof session.name === "string" ? session.name.trim() : "";
	return name.length > 0 ? name : null;
}

/** Whether dragging `draggedId` over this composer should be accepted as a session `@mention` drop. */
export function acceptsSessionDrop(draggedId: string | null | undefined, ctx: SessionDropContext): boolean {
	return resolveSessionDropName(draggedId, ctx) !== null;
}

export interface SessionMentionInsertOpts {
	/** Whether the composer editor currently holds focus. */
	focused?: boolean;
	/** Live selection caret from the focused editor. */
	selectionCaret?: number | null;
	/** Last known caret offset tracked by the composer (preserved when clicking a sidebar row blurs the editor). */
	caret?: number | null;
}

/**
 * Insert `@<name>` into `text` at the live selection (when focused), the preserved last-known caret (when grabbing a
 * sidebar row blurred the editor), or at the end (when no valid caret is known).
 * Ensures separating whitespace sits before the resulting caret so `@` autocomplete does not pop open right after drop.
 */
export function insertSessionMention(
	text: string,
	name: string,
	opts: SessionMentionInsertOpts = {},
): { text: string; caret: number } | null {
	const handle = name.trim();
	if (!handle) return null;
	const live =
		opts.focused && typeof opts.selectionCaret === "number" && Number.isFinite(opts.selectionCaret)
			? opts.selectionCaret
			: null;
	const remembered = typeof opts.caret === "number" && Number.isFinite(opts.caret) ? opts.caret : null;
	const rawPos = live ?? remembered ?? text.length;
	const pos = Math.max(0, Math.min(Math.trunc(rawPos), text.length));
	const next = insertToken(text, pos, `@${handle}`);
	// When inserted right before whitespace, insertToken omits a trailing space so `@name|` would immediately re-open
	// the `@` mention menu. Step past horizontal whitespace, or add a space before a newline to stay on the same line.
	const ch = next.text[next.caret];
	if (ch === " " || ch === "\t") return { text: next.text, caret: next.caret + 1 };
	if (ch === "\n" || ch === "\r") {
		return {
			text: `${next.text.slice(0, next.caret)} ${next.text.slice(next.caret)}`,
			caret: next.caret + 1,
		};
	}
	return next;
}
