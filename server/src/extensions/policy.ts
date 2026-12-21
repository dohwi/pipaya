import type { Database } from "bun:sqlite";

/** Local execution decisions, never extension-owned settings. A missing provider is not consent to use a different one. */
export interface ExtensionPolicy {
	disabled: Set<string>;
	providers: Map<string, string>;
}
export type ExtensionSelection = { kind: "tool" | "command"; name: string; candidates: string[]; builtin: boolean; selected: string | null };
export type ExtensionChange = { enabled: boolean } | { kind: "tool" | "command"; name: string; provider: string | null };
export const emptyPolicy = (): ExtensionPolicy => ({ disabled: new Set(), providers: new Map() });

export class InvalidExecutionPolicy extends Error {
	constructor() { super("Invalid local extension policy. All packages were stopped. Enable each trusted package again to recover."); }
}

export class ExtensionPolicies {
	constructor(private db: Database) {}

	read(): ExtensionPolicy {
		const row = this.db.query("SELECT data FROM extension_execution WHERE id = 1").get() as { data: string } | null;
		if (!row) return emptyPolicy();
		// Do not fall back to loading everything if the user's saved exclusions cannot be read.
		let data;
		try { data = JSON.parse(row.data); } catch { throw new InvalidExecutionPolicy(); }
		if (!Array.isArray(data?.disabled) || !data.disabled.every((v: unknown) => typeof v === "string") ||
			!Array.isArray(data.providers) || !data.providers.every((v: unknown) => Array.isArray(v) && v.length === 2 && v.every(x => typeof x === "string"))) {
			throw new InvalidExecutionPolicy();
		}
		return { disabled: new Set(data.disabled), providers: new Map(data.providers) };
	}

	/** Keep the original unreadable row for recovery. Only the package explicitly re-enabled by the owner starts. */
	recover(policy: ExtensionPolicy): void {
		this.db.transaction(() => {
			this.db.query("UPDATE extension_execution SET quarantined = data WHERE id = 1").run();
			this.write(policy);
		})();
	}

	write({ disabled, providers }: ExtensionPolicy): void {
		this.db.query("INSERT INTO extension_execution (id, data) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data")
			.run(JSON.stringify({ disabled: [...disabled], providers: [...providers] }));
	}
}
