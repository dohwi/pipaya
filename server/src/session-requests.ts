import { createHash } from "node:crypto";
import { conflict } from "./errors.ts";
import type { SessionRecord } from "./store.ts";

type Job = { signature: string; result: Promise<string>; expires: number };

/** A retry after a lost response must find the original session, even if the first POST is still running.
 * Keep only ids and fingerprints, never prompts. An intentional second creation uses a new key. */
export class SessionRequests {
	private jobs = new Map<string, Job>();

	constructor(private read: (id: string) => SessionRecord) {}

	async run(scope: unknown[], body: { requestId?: string }, create: () => Promise<SessionRecord>): Promise<SessionRecord> {
		if (!body.requestId) return create();
		const now = Date.now();
		for (const [key, job] of this.jobs) if (job.expires <= now) this.jobs.delete(key);
		const key = JSON.stringify([...scope, body.requestId]);
		// Create and fork inputs are flat apart from the ordered array of tool names.
		const signature = createHash("sha256").update(JSON.stringify(body, Object.keys(body).sort())).digest("hex");
		const prior = this.jobs.get(key);
		if (prior) {
			if (prior.signature !== signature) throw conflict("requestId already used with different session settings");
			const session = this.read(await prior.result);
			if (session.closed) throw conflict("the session created by this request has been closed");
			return session;
		}
		const job = { signature, result: create().then(s => s.id), expires: Infinity };
		this.jobs.set(key, job);
		try {
			const id = await job.result;
			job.expires = Date.now() + 5 * 60_000;
			for (const [old, entry] of this.jobs) {
				if (this.jobs.size <= 1000) break;
				if (entry.expires !== Infinity) this.jobs.delete(old);
			}
			return this.read(id);
		} catch (error) {
			this.jobs.delete(key);
			throw error;
		}
	}
}
