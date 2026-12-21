import type { Database } from "bun:sqlite";

/** Local execution decisions, never extension-owned settings. A missing provider is not consent to use a different one. */
export interface ExtensionPolicy {
	disabled: Set<string>;
	providers: Map<string, string>;
}
export type ExtensionSelection = { kind: "tool" | "command"; name: string; candidates: string[]; builtin: boolean; selected: string | null };
export type ExtensionChange = { enabled: boolean } | { kind: "tool" | "command"; name: string; provider: string | null };
export const emptyPolicy = (): ExtensionPolicy => ({ disabled: new Set(), providers: new Map() });

export class ExtensionPolicies {
	constructor(private db: Database) {}

	read(): ExtensionPolicy {
		const row = this.db.query("SELECT data FROM settings WHERE key = 'extension_execution'").get() as { data: string } | null;
		if (!row) return emptyPolicy();
		// Do not fall back to loading everything if the user's saved exclusions cannot be read.
		const data = JSON.parse(row.data);
		if (!Array.isArray(data?.disabled) || !data.disabled.every((v: unknown) => typeof v === "string") ||
			!Array.isArray(data.providers) || !data.providers.every((v: unknown) => Array.isArray(v) && v.length === 2 && v.every(x => typeof x === "string"))) {
			throw new Error("invalid extension execution settings");
		}
		return { disabled: new Set(data.disabled), providers: new Map(data.providers) };
	}

	write({ disabled, providers }: ExtensionPolicy): void {
		this.db.query("INSERT INTO settings (key, data) VALUES ('extension_execution', ?) ON CONFLICT(key) DO UPDATE SET data = excluded.data")
			.run(JSON.stringify({ disabled: [...disabled], providers: [...providers] }));
	}
}
