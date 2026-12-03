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
		const row = this.db.query("SELECT data FROM credentials WHERE provider_id = $id").get({ id: providerId }) as {
			data: string;
		} | null;
		const credential = row ? (JSON.parse(row.data) as Credential) : undefined;
		return credential && !unsupportedCredential(providerId, credential) ? credential : undefined;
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
				if (unsupportedCredential(providerId, updated)) throw new Error("GitHub Enterprise sign-in is not supported");
				this.db
					.query("INSERT INTO credentials (provider_id, data) VALUES ($id, $data) ON CONFLICT(provider_id) DO UPDATE SET data = $data")
					.run({ id: providerId, data: JSON.stringify(updated) });
				return updated;
			}
			return this.read(providerId);
		});
	}

	async delete(providerId: string): Promise<void> {
		return this.deleteWithCleanup(providerId);
	}

	/** Atomically delete a credential inside the per-provider queue only when `predicate` still holds on the latest stored value. */
	async deleteIf(providerId: string, predicate: (current: Credential | undefined) => boolean): Promise<void> {
		await this.enqueue(providerId, async () => {
			this.db.transaction(() => {
				const row = this.db.query("SELECT data FROM credentials WHERE provider_id = $id").get({ id: providerId }) as { data: string } | null;
				const current = row ? (JSON.parse(row.data) as Credential) : undefined;
				if (predicate(current)) {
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
