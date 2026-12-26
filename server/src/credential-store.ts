import type { Database } from "bun:sqlite";
import type { AuthOperationOptions, Credential, CredentialInfo, CredentialStore } from "@earendil-works/pi-ai";

/** Public Copilot only: the SDK uses persisted enterpriseUrl as an outbound refresh destination. */
const unsupportedCredential = (id: string, c: Credential) =>
	id === "github-copilot" && c.type === "oauth" && c.enterpriseUrl !== undefined && c.enterpriseUrl !== "";

/** pi-ai CredentialStore backed by SQLite so API keys survive restarts. */
export class SqliteCredentialStore implements CredentialStore {
	private chains = new Map<string, Promise<unknown>>();

	constructor(private db: Database) {}

	/** Serialises work per provider; the entry leaves the map once nothing newer is queued behind it. */
	private enqueue<T>(providerId: string, work: () => Promise<T>): Promise<T> {
		const next = (this.chains.get(providerId) ?? Promise.resolve()).catch(() => {}).then(work);
		this.chains.set(providerId, next);
		void next.then(() => {}, () => {}).then(() => {
			if (this.chains.get(providerId) === next) this.chains.delete(providerId);
		});
		return next;
	}

	async read(providerId: string): Promise<Credential | undefined> {
		const credential = this.stored(providerId);
		return credential && !unsupportedCredential(providerId, credential) ? credential : undefined;
	}

	private stored(providerId: string): Credential | undefined {
		const row = this.db.query("SELECT data FROM credentials WHERE provider_id = $id").get({ id: providerId }) as { data: string } | null;
		return row ? JSON.parse(row.data) as Credential : undefined;
	}

	/** Save a custom provider's rows and its primary credential in one synchronous SQLite transaction.
	 * The callback returns undefined to keep the credential, null to remove it, or the new pinned key. */
	commitProvider(providerId: string, save: (current: Credential | undefined) => { key: string; origin: string } | null | undefined): Promise<void> {
		return this.enqueue(providerId, async () => {
			this.db.transaction(() => {
				const next = save(this.stored(providerId));
				if (next === null) this.db.query("DELETE FROM credentials WHERE provider_id = ?").run(providerId);
				else if (next) this.write(providerId, { type: "api_key", ...next });
			})();
		});
	}

	private write(providerId: string, credential: Credential) {
		if (unsupportedCredential(providerId, credential)) throw new Error("GitHub Enterprise sign-in is not supported");
		this.db.query("INSERT INTO credentials (provider_id, data) VALUES ($id, $data) ON CONFLICT(provider_id) DO UPDATE SET data = $data")
			.run({ id: providerId, data: JSON.stringify(credential) });
	}

	async list(): Promise<readonly CredentialInfo[]> {
		const rows = this.db.query("SELECT provider_id, data FROM credentials").all() as { provider_id: string; data: string }[];
		return rows.flatMap((r) => {
			const c = JSON.parse(r.data) as Credential;
			return unsupportedCredential(r.provider_id, c) ? [] : [{ providerId: r.provider_id, type: c.type }];
		});
	}

	modify(
		providerId: string,
		fn: (current: Credential | undefined) => Promise<Credential | undefined>,
		{ signal }: AuthOperationOptions = {},
	): Promise<Credential | undefined> {
		return this.enqueue(providerId, async () => {
			signal?.throwIfAborted();
			const current = await this.read(providerId);
			signal?.throwIfAborted();
			const updated = await fn(current);
			// SDK login may have queued the write before logout or a replacement cancelled it.
			signal?.throwIfAborted();
			if (updated) {
				this.write(providerId, updated);
				return updated;
			}
			return this.read(providerId);
		});
	}

	async delete(providerId: string): Promise<void> {
		return this.deleteWithCleanup(providerId);
	}

	/** Fill an empty slot only. Check the live destination and invalidate dependent state in the same transaction. */
	insertIfMissing(providerId: string, credential: Credential, matches: () => boolean, onInsert: () => void): Promise<boolean> {
		return this.enqueue(providerId, async () => this.db.transaction(() => {
			if (!matches() || unsupportedCredential(providerId, credential)) return false;
			const inserted = this.db.query("INSERT INTO credentials (provider_id, data) VALUES (?, ?) ON CONFLICT(provider_id) DO NOTHING").run(providerId, JSON.stringify(credential));
			if (!inserted.changes) return false;
			onInsert();
			return true;
		}).immediate());
	}

	/** Atomically delete a credential inside the per-provider queue only when `predicate` still holds on the latest stored value. */
	async deleteIf(providerId: string, predicate: (current: Credential | undefined) => boolean): Promise<void> {
		await this.enqueue(providerId, async () => {
			this.db.transaction(() => {
				if (predicate(this.stored(providerId))) {
					this.db.query("DELETE FROM credentials WHERE provider_id = $id").run({ id: providerId });
				}
			})();
		});
	}

	/** Optional synchronous cleanup participates in the same SQLite transaction as key deletion. */
	async deleteWithCleanup(providerId: string, cleanup?: () => void): Promise<void> {
		await this.enqueue(providerId, async () => {
			this.db.transaction(() => {
				cleanup?.();
				this.db.query("DELETE FROM credentials WHERE provider_id = $id").run({ id: providerId });
			})();
		});
	}
}
