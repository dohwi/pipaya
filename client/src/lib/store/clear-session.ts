import type { CreateSessionInput } from "../api";
import { DEFAULT_SESSION_TITLE } from "../session-title";
import type { Session } from "../types";

export type ClearSourceSession = Pick<Session, "title" | "cwd" | "activeDir" | "provider" | "model" | "thinkingLevel" | "serviceTier" | "accountPinned" | "scheduled">;

/**
 * For servers predating the dedicated clear endpoint, build the `POST /sessions` payload (and optional `workDir` follow-up patch) for `/clear` so the replacement session
 * keeps the source session's title, home/worktree directory, and model settings. An untitled session (`"New session"`
 * or blank) leaves `title` unset so automatic titling still runs on its first message.
 */
export function buildClearedSessionInput(from: ClearSourceSession): { input: CreateSessionInput; activeDir: string | null } {
	const trimmedTitle = from.title?.trim();
	const title = trimmedTitle && trimmedTitle !== DEFAULT_SESSION_TITLE ? trimmedTitle : undefined;
	const activeDir = from.activeDir && from.activeDir !== from.cwd ? from.activeDir : null;
	return {
		input: {
			...(title ? { title } : {}),
			cwd: from.cwd,
			provider: from.provider,
			model: from.model,
			thinkingLevel: from.thinkingLevel,
			serviceTier: from.serviceTier,
			...(from.accountPinned ? { accountPinned: true } : {}),
			...(from.scheduled ? { scheduled: true } : {}),
		},
		activeDir,
	};
}
