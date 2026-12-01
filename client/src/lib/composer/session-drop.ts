import { insertToken } from "../composer-text";

export interface SessionDropCandidate {
	readonly id?: string;
	readonly name?: string | null;
	readonly closed?: boolean;
}

export interface SessionDropContext {
	/** Current pane's session id (`null` for a new chat). */
	paneId: string | null | undefined;
	/** True when the composer is disabled (e.g. offline). */
	disabled?: boolean;
	/** True when the composer is read-only (e.g. readonly pane, voice recording/transcribing, attachment upload). */
	readonly?: boolean;
	/** Resolve an active session by its dragged id. */
	getSession: (id: string) => SessionDropCandidate | null | undefined;
}

/**
 * Resolve a dragged id into the bare session mention handle (`name`, without `@`) when this composer can accept it,
 * or `null` otherwise.
 */
export function resolveSessionDropName(draggedId: string | null | undefined, ctx: SessionDropContext): string | null {
	if (!draggedId || ctx.disabled || ctx.readonly) return null;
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
	/** Whether the composer editor currently holds focus; unfocused drops append at the end of `text`. */
	focused: boolean;
	/** Caret offset in `text` (used only when `focused` is true). */
	caret?: number | null;
}

/**
 * Insert `@<name>` into `text` at the caret (when focused) or at the end (when unfocused), letting `insertToken`
 * add surrounding whitespace only where it would otherwise touch non-whitespace.
 */
export function insertSessionMention(
	text: string,
	name: string,
	opts: SessionMentionInsertOpts,
): { text: string; caret: number } | null {
	const handle = name.trim();
	if (!handle) return null;
	const rawPos = opts.focused && typeof opts.caret === "number" && Number.isFinite(opts.caret) ? opts.caret : text.length;
	const pos = Math.max(0, Math.min(Math.trunc(rawPos), text.length));
	return insertToken(text, pos, `@${handle}`);
}
