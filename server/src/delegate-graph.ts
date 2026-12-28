import { randomUUID } from "node:crypto";
import type { DelegateCall, SessionStore } from "./store.ts";
import { loadSubagents, type ModelPolicy } from "./subagents.ts";

export type DelegateRun = DelegateCall & { free: boolean; running: boolean; model: string };
type Calls = ReturnType<SessionStore["delegateCalls"]>;
type Target = (provider: string, model: string, spec: string | undefined, allowShort: boolean,
	configured: Map<string, Promise<boolean | undefined>>) => Promise<{ provider: string; model: string }>;

/** The store owns the durable projection. A role may change on disk and a call may
 * stop without a result, so neither the free flag nor live state belongs in it. */
export class DelegateGraph {
	private snapshot?: { calls: Calls; folders: Set<string>; signature: string; revision: string; runs: DelegateRun[] };

	async read(calls: Calls, home: string, disabled: string[], policy: ModelPolicy["policy"],
		running: (id: string, call: string) => boolean, target: Target, since?: string): Promise<{ runs: DelegateRun[]; revision?: string }> {
		const prev = this.snapshot;
		const folders = prev?.calls === calls ? prev.folders : new Set(calls.map(c => c.cwd));
		const roles = new Map([...folders].map(cwd => [cwd, loadSubagents(cwd, home, disabled)]));
		// Only fully resolved calls are reusable. Interrupted calls and ambiguous model
		// references must consult the live session and current provider on every poll.
		const signature = JSON.stringify([...roles].map(([cwd, defs]) => [cwd, [...defs.keys()]]));
		if (prev?.calls === calls && prev.signature === signature) {
			return { runs: since === prev.revision ? [] : prev.runs, revision: prev.revision };
		}
		const configured = new Map<string, Promise<boolean | undefined>>();
		const runs: DelegateRun[] = [];
		let resolved = true;
		for (const { cwd, provider, sessionModel, ...c } of calls) {
			const def = roles.get(cwd)!.get(c.role);
			let model = c.model;
			if (c.doneAt === null || !model) resolved = false;
			if (!model) {
				const asked = c.asked && policy !== "defined" ? c.asked : undefined;
				const selected = await target(provider, sessionModel, asked ?? def?.model, !!asked && policy === "any", configured);
				model = `${selected.provider}/${selected.model}`;
			}
			runs.push({ ...c, free: !def, running: c.doneAt === null && running(c.sessionId, c.callId), model });
		}
		const revision = resolved ? randomUUID() : undefined;
		if (revision) this.snapshot = { calls, folders, signature, revision, runs };
		else this.snapshot = undefined;
		return { runs, revision };
	}
}
