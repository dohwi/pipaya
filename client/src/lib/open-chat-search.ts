import type { Api } from "./api";
import type { Session } from "./types";

type SearchApi = Pick<Api, "listSessions" | "searchTranscript">;
type Hit = Awaited<ReturnType<Api["searchTranscript"]>>["hits"][number];
type Entry = { session: Session; before?: number };
/** Hit cap of one submitted search, and the directory page size that feeds it. */
const HITS = 200;
/** Two transcripts are searched at a time. */
const PARALLEL = 2;

/** One submitted search of one server. Keep both cursors between bounded batches:
 * a transcript page can be empty and still have more history to search. */
export function openChatSearch(api: SearchApi, sessions: readonly Session[], complete: boolean, query: string, signal: AbortSignal, current = () => sessions) {
	const seen = new Set<string>();
	const hits = new Set<string>();
	const queue: Entry[] = [];
	let head = 0;
	const queued = () => queue.length - head;
	function add(rows: readonly Session[], newestFirst = false) {
		const fresh: Entry[] = [];
		for (const session of rows) if (!session.closed && !seen.has(session.id)) {
			seen.add(session.id);
			fresh.push({ session });
		}
		if (newestFirst) fresh.sort((a, b) => b.session.updatedAt - a.session.updatedAt);
		for (const entry of fresh) queue.push(entry);
		return fresh.length;
	}
	if (complete) add(sessions, true);
	let before: number | undefined, beforeId: string | undefined;
	let failed = false;

	async function list() {
		try {
			const page = await api.listSessions(HITS, false, before, beforeId);
			if (signal.aborted) return;
			add(page.sessions);
			const next = page.nextBefore, id = page.nextBeforeId ?? undefined;
			if (next == null) {
				// A session updated during pagination may have moved ahead of our cursor.
				// Merge the live SSE-backed directory, not just the array from submit time.
				add(current(), true);
				complete = true;
			} else if (!Number.isFinite(next) || (before !== undefined && (next > before || (next === before && (!id || !beforeId || id >= beforeId))))) {
				complete = true;
				failed = true;
			} else { before = next; beforeId = id; }
		} catch {
			if (signal.aborted) return;
			// The directory is unavailable, so search the newest chats the live list already knows.
			add(current(), true);
			complete = true;
			failed = true;
		}
	}

	return async (onPage: (session: Session, rows: Hit[]) => void, budget = 256) => {
		const deadline = performance.now() + 15_000;
		while (!signal.aborted && hits.size < HITS && budget > 0 && performance.now() < deadline) {
			// Bound the queue, but don't let a long history starve the next directory page.
			if (!complete && queued() < HITS) { budget--; await list(); continue; }
			if (!queued()) {
				// Include unseen live arrivals. Each search still consumes the same budget.
				if (!add(current(), true)) break;
				continue;
			}
			const batch = queue.slice(head, head + Math.min(PARALLEL, budget));
			head += batch.length;
			// Retain at most one consumed page or the remaining queue length, even when
			// every transcript requeues work. Avoid a shift over thousands of rows per pair.
			if (head >= HITS && head >= queued()) { queue.splice(0, head); head = 0; }
			budget -= batch.length;
			await Promise.all(batch.map(async ({ session, before: cursor }) => {
				if (signal.aborted) return;
				let page: Awaited<ReturnType<SearchApi["searchTranscript"]>>;
				try { page = await api.searchTranscript(session.id, query, undefined, cursor, signal); }
				catch { failed = true; return; }
				if (signal.aborted) return;
				const fresh: Hit[] = [];
				for (const hit of page.hits) {
					const id = `${session.id}:${hit.seq}`;
					if (hits.has(id)) continue;
					if (hits.size >= HITS) { failed = true; break; }
					hits.add(id);
					fresh.push(hit);
				}
				if (fresh.length) onPage(session, fresh);
				if (page.before == null) return;
				if (!Number.isSafeInteger(page.before) || page.before <= 0 || (cursor !== undefined && page.before >= cursor)) failed = true;
				else queue.push({ session, before: page.before });
			}));
		}
		// The pass can end exactly as the queue drains (budget spent or deadline hit); fold the live
		// directory in anyway so the caller is offered that work instead of a stale complete.
		if (complete && !queued() && hits.size < HITS && !signal.aborted && (budget <= 0 || performance.now() >= deadline)) add(current(), true);
		const pending = !complete || queued() > 0;
		return { incomplete: failed || pending, more: pending && hits.size < HITS && !signal.aborted };
	};
}
