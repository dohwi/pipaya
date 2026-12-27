import type { Api } from "./api";
import type { Session } from "./types";

type SearchApi = Pick<Api, "listSessions" | "searchTranscript">;
type Hit = Awaited<ReturnType<Api["searchTranscript"]>>["hits"][number];
type Entry = { session: Session; before?: number };

/** One submitted search of one server. Keep both cursors between bounded batches:
 * a transcript page can be empty and still have more history to search. */
export function openChatSearch(api: SearchApi, sessions: readonly Session[], complete: boolean, query: string, signal: AbortSignal, current = () => sessions) {
	const seen = new Set<string>();
	const hits = new Set<string>();
	const queue: Entry[] = [];
	const add = (rows: readonly Session[]) => {
		for (const session of rows) if (!session.closed && !seen.has(session.id)) {
			seen.add(session.id);
			queue.push({ session });
		}
	};
	if (complete) add([...sessions].sort((a, b) => b.updatedAt - a.updatedAt));
	let before: number | undefined, beforeId: string | undefined;
	let failed = false;

	async function list() {
		try {
			const page = await api.listSessions(200, false, before, beforeId);
			if (signal.aborted) return;
			add(page.sessions);
			const next = page.nextBefore, id = page.nextBeforeId ?? undefined;
			if (next == null) {
				// A session updated during pagination may have moved ahead of our cursor.
				// Merge the latest SSE-backed directory, not just the array from submit time.
				add(current());
				complete = true;
			} else if (!Number.isFinite(next) || (before !== undefined && (next > before || (next === before && (!id || !beforeId || id >= beforeId))))) {
				complete = true;
				failed = true;
			} else { before = next; beforeId = id; }
		} catch {
			// Even if the server's directory is unavailable we can search known chats.
			add(sessions);
			complete = true;
			failed = true;
		}
	}

	return async (onPage: (session: Session, rows: Hit[]) => void, budget = 256) => {
		const deadline = performance.now() + 15_000;
		while (!signal.aborted && hits.size < 200 && budget > 0 && performance.now() < deadline) {
			// Bound the queue, but don't let a long history starve the next directory page.
			if (!complete && queue.length < 200) { budget--; await list(); continue; }
			if (!queue.length) break;
			const batch = queue.splice(0, Math.min(2, budget));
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
					if (hits.size >= 200) { failed = true; break; }
					hits.add(id);
					fresh.push(hit);
				}
				if (fresh.length) onPage(session, fresh);
				if (page.before == null) return;
				if (!Number.isSafeInteger(page.before) || page.before <= 0 || (cursor !== undefined && page.before >= cursor)) failed = true;
				else queue.push({ session, before: page.before });
			}));
		}
		const pending = !complete || queue.length > 0;
		return { incomplete: failed || pending, more: pending && hits.size < 200 && !signal.aborted };
	};
}
