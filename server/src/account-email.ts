import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { Credential } from "@earendil-works/pi-ai";

const key = (providerId: string) => `account_email:${providerId}`;
const FETCH_TIMEOUT_MS = 5000;

/** The email claim of a JWT access token (OpenAI puts it under its own profile claim), without verifying anything: it is only shown. */
export function emailFromJwt(token: string): string | undefined {
	const part = token.split(".")[1];
	if (!part) return undefined;
	try {
		const claims = JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;
		const profile = claims["https://api.openai.com/profile"] as { email?: unknown } | undefined;
		const email = typeof claims.email === "string" ? claims.email : typeof profile?.email === "string" ? profile.email : undefined;
		return email && email.length <= 320 ? email : undefined;
	} catch {
		return undefined;
	}
}

/** Anthropic's tokens are opaque, so ask its profile endpoint (the one Claude Code uses). Any failure just means no email is shown. */
async function anthropicEmail(access: string): Promise<string | undefined> {
	try {
		const res = await fetch("https://api.anthropic.com/api/oauth/profile", {
			headers: { authorization: `Bearer ${access}`, "anthropic-beta": "oauth-2025-04-20", accept: "application/json" },
			signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
			redirect: "error",
		});
		if (!res.ok) return undefined;
		const data = (await res.json()) as { account?: { email?: unknown } };
		const email = data.account?.email;
		return typeof email === "string" && email.length <= 320 ? email : undefined;
	} catch {
		return undefined;
	}
}

/** The account's email for a signed-in (OAuth) credential, if the provider reveals one. API keys carry no account. */
export async function lookupEmail(providerId: string, credential: Credential | undefined): Promise<string | undefined> {
	if (!credential || credential.type !== "oauth") return undefined;
	const access = typeof credential.access === "string" ? credential.access : "";
	const fromToken = emailFromJwt(access);
	if (fromToken) return fromToken;
	if (providerId === "anthropic" && access) return anthropicEmail(access);
	return undefined;
}

const fingerprint = (data: string) => createHash("sha256").update(data).digest("hex");

/** An email belongs only to the exact stored credential that was used to look it up. */
export class AccountEmails {
	private tried = new Map<string, { revision: string; result: Promise<string | undefined> }>();

	constructor(private db: Database, private lookup = lookupEmail) {}

	private snapshot(id: string): string | undefined {
		return (this.db.query("SELECT data FROM credentials WHERE provider_id = ?").get(id) as { data: string } | null)?.data;
	}

	private known(id: string, revision: string): string | undefined {
		const row = this.db.query("SELECT data FROM settings WHERE key = ?").get(key(id)) as { data: string } | null;
		if (!row) return undefined;
		try {
			const value = JSON.parse(row.data);
			return value?.revision === revision && typeof value.email === "string" ? value.email : undefined;
		} catch { return undefined; }
	}

	/** Synchronous final read for a combined response, after all other providers finished their work. */
	current(id: string): string | undefined {
		const raw = this.snapshot(id);
		return raw ? this.known(id, fingerprint(raw)) : undefined;
	}

	clear(id: string) {
		this.tried.delete(id);
		this.db.query("DELETE FROM settings WHERE key = ?").run(key(id));
	}

	/** `expected` is the credential returned by SDK login; don't backfill a replacement on its behalf. */
	async backfill(id: string, expected?: Credential): Promise<string | undefined> {
		const raw = this.snapshot(id);
		if (!raw || (expected && JSON.stringify(expected) !== raw)) return undefined;
		const credential = JSON.parse(raw) as Credential;
		if (credential.type !== "oauth") return undefined;
		const revision = fingerprint(raw);
		const known = this.known(id, revision);
		if (known) return known;
		let pending = this.tried.get(id);
		if (!pending || pending.revision !== revision) {
			const result = this.lookup(id, credential).catch(() => undefined).then((email) => {
				return this.db.transaction(() => {
					// No await between checking the current credential and writing its email.
					if (this.tried.get(id) !== pending || this.snapshot(id) !== raw) return undefined;
					if (email) this.db.query("INSERT INTO settings (key, data) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET data = excluded.data").run(key(id), JSON.stringify({ email, revision }));
					return email;
				})();
			});
			pending = { revision, result };
			this.tried.set(id, pending);
		}
		const email = await pending.result;
		return this.tried.get(id) === pending && this.snapshot(id) === raw ? email : undefined;
	}
}
