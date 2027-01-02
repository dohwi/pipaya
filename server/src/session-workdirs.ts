import { resolve } from "node:path";
import { badRequest, conflict, notFound } from "./errors.ts";
import type { EventBus } from "./events.ts";
import type { SessionRecord, SessionStore } from "./store.ts";
import { absolute, isGone, movedNote, placeText, resolveMove, stayHint, touchedDir, workDirOf, workTargets } from "./work-tree.ts";

export interface SessionWorkdirsDeps {
	store: SessionStore;
	bus: EventBus;
	getSession: (id: string) => SessionRecord;
	isRunning: (id: string) => boolean;
	allowedDir: (dir: string) => boolean;
	/** Optional confinement boundary for git metadata reads (allows canonical target of a symlinked workspace too). */
	allowedMeta?: (path: string) => boolean;
	home: string;
}

/**
 * Manages per-session git worktree switching (`activeDir`), move notifications (`pendingNotes`),
 * and post-tool stay hints when an agent works in another worktree of its repository.
 */
export class SessionWorkdirs {
	/**
	 * What the agent must hear before its next model call about a move it did not make itself (the user moved the
	 * session, or its worktree is gone): given with its next message or turn, then dropped. The latest move wins.
	 */
	private pendingNotes = new Map<string, string>();

	constructor(private deps: SessionWorkdirsDeps) {}

	/** A queued request, failed move or copied initial folder is not a switch. */
	private setActiveDir(rec: SessionRecord, dir: string | null, actor: "agent" | "user" | "system"): SessionRecord {
		const { id } = rec;
		let updated!: SessionRecord;
		this.deps.bus.commit(() => {
			if (!this.deps.store.setActiveDir(id, dir)) throw notFound("session");
			updated = this.deps.getSession(id);
			const change = this.deps.store.recordWorkdirChange(id, workDirOf(rec), workDirOf(updated), dir === null, { actor });
			this.deps.bus.publish(id, "session_updated", updated);
			this.deps.bus.publish(id, "workdir_changed", change);
		});
		return updated;
	}

	/**
	 * Moves the session to another permitted folder (`target`), or home (null). Shared by the agent's
	 * `workdir` tool and the user (PATCH workDir). The tools follow from the next turn of a run, or the next run. A user
	 * move leaves a note the agent sees with its next message; the agent's own move is reported in its tool result.
	 */
	move(id: string, target: string | null, by: "agent" | "user" | "system" | "queued"): { record: SessionRecord; note: string } {
		const rec = this.deps.getSession(id);
		if ((by === "user" || by === "system") && this.deps.isRunning(id)) throw conflict("the session is working; move it after it finishes");
		const from = workDirOf(rec);
		const next = this.destination(rec, target);
		const note = movedNote(rec.cwd, from, next, by === "user" ? "user" : "agent", this.deps.allowedMeta);
		if (next === (rec.activeDir ?? null)) return { record: rec, note: `[pipaya] This session already works in ${placeText(from, this.deps.allowedMeta)}.` };
		const record = this.setActiveDir(rec, next, by === "queued" ? "agent" : by);
		if (by !== "agent") this.pendingNotes.set(id, note);
		return { record, note };
	}

	/** Resolve without changing the session; an ACP move is checked again when its run finishes. */
	destination(rec: SessionRecord, target: string | null): string | null {
		try {
			if (!this.deps.allowedDir(rec.cwd)) throw new Error("the session home is outside the workspace");
			return target === null ? null : resolveMove(rec.cwd, absolute(target, workDirOf(rec), this.deps.home), this.deps.allowedDir);
		} catch (e) {
			throw badRequest((e as Error).message);
		}
	}

	/** Recheck before a CLI reads project data or opens an old binding, not just when the move was requested. */
	assertCurrent(rec: SessionRecord, expected: string) {
		if (workDirOf(rec) !== expected || this.destination(rec, rec.activeDir ?? null) !== (rec.activeDir ?? null)) throw conflict("the CLI working folder changed; reopen the session");
	}

	/** Candidate upload roots are session-owned, never paths from a message. Only consult
	 * history after a temporary move, and don't follow a permanent home change backwards. */
	*uploadDirs(id: string): Generator<string> {
		const record = this.deps.getSession(id);
		const current = workDirOf(record);
		if (this.deps.allowedDir(current)) yield current;
		if (record.cwd !== current && this.deps.allowedDir(record.cwd)) yield record.cwd;
		for (const change of this.deps.store.workdirChanges(id).reverse()) {
			if (change.home) break;
			if (this.deps.allowedDir(change.from)) yield change.from;
		}
	}

	/** A fresh transcript in a linked worktree still needs the initial location hint. */
	noteInitialDir(rec: SessionRecord): void {
		if (rec.activeDir) this.pendingNotes.set(rec.id, movedNote(rec.cwd, rec.cwd, rec.activeDir, "user", this.deps.allowedMeta));
	}

	/** Supersede any old worktree hint; relative paths in earlier turns belonged to a different home. */
	noteHome(id: string, cwd: string): void {
		this.pendingNotes.set(id, `[pipaya] This session's home changed permanently to ${JSON.stringify(cwd)}. No files moved. Use the new folder's instructions and recheck paths before editing.`);
	}

	/** Takes the pending move note for the session, if any. */
	takeNote(id: string): string | undefined {
		const note = this.pendingNotes.get(id);
		this.pendingNotes.delete(id);
		return note;
	}

	/** Drops any pending move note (called on session delete or idle eviction). */
	clearNote(id: string): void {
		this.pendingNotes.delete(id);
	}

	/** The working trees the session may move to, its own first, with the one it works in now marked. */
	list(id: string): { path: string; branch: string | null; home: boolean; current: boolean }[] {
		const rec = this.deps.getSession(id);
		const here = resolve(workDirOf(rec));
		const targets = workTargets(rec.cwd, this.deps.allowedDir, this.deps.allowedMeta);
		if (!targets.some(t => t.path === rec.cwd)) {
			for (const t of targets) t.home = false;
			targets.unshift({ path: rec.cwd, branch: null, home: true });
		}
		if (rec.activeDir && !targets.some(t => t.path === here)) targets.push({ path: here, branch: null, home: false });
		return targets.map(t => ({ ...t, current: resolve(t.path) === here }));
	}

	/** What the `workdir` tool shows: where the session works and where it can go. */
	show(id: string): string {
		const rec = this.deps.getSession(id);
		const here = workDirOf(rec);
		const targets = this.list(id);
		const lines = [`Works in ${placeText(here, this.deps.allowedMeta)}${rec.activeDir ? ` (its own folder is ${rec.cwd})` : " (its own folder)"}.`];
		lines.push("Move to an existing folder (absolute, relative or ~/path). Shortcuts:", ...targets.map((t) => `- ${t.path}${t.branch ? ` (${t.branch})` : ""}${t.home ? " [own]" : ""}${t.current ? " [here]" : ""}`));
		return lines.join("\n");
	}

	/** A working tree the session was moved into and that is gone sends it home, and says so to the agent. */
	homeIfGone(id: string): void {
		const rec = this.deps.store.get(id);
		if (!rec || !isGone(rec.activeDir)) return;
		this.pendingNotes.set(id, movedNote(rec.cwd, rec.activeDir, null, "gone", this.deps.allowedMeta));
		this.setActiveDir(rec, null, "system");
	}

	/** Returns a stay hint when a tool operated in another working tree of the repo, or null. */
	stayHintFor(rec: SessionRecord, toolName: string, args: unknown): string | null {
		try {
			return stayHint(rec.cwd, workDirOf(rec), touchedDir(toolName, args, workDirOf(rec), this.deps.home), this.deps.allowedMeta);
		} catch {
			return null; // odd .git layout: no hint
		}
	}
}
