import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import type { AcpAgentKind } from "./profiles.ts";

/**
 * Who a profile is signed in as, read from the files the official CLI keeps in the profile's folder. Only identity
 * fields are taken (email, organisation, plan); tokens are never returned, logged or kept. A JWT's payload is decoded
 * locally for its claims, without verifying it: this labels an account, it never authorises anything.
 *
 *  - Claude Code: `<CLAUDE_CONFIG_DIR>/.claude.json` → `oauthAccount.{emailAddress, organizationUuid, organizationName}`
 *    (an older build kept it in `.config.json`); the plan from `.credentials.json` → `claudeAiOauth.subscriptionType`
 *    (+ `rateLimitTier` for Max 5x / 20x).
 *  - Codex: `<CODEX_HOME>/auth.json` → `tokens.id_token` claims `email` (or the `…/profile` claim's), plan from
 *    `https://api.openai.com/auth` → `chatgpt_plan_type`.
 *  - Antigravity: its Google token file `<gemini dir>/antigravity-cli/antigravity-oauth-token` (written there when the
 *    CLI keeps its login in a file, as on a server), `id_token` claims `email` when `email_verified`. A login kept in a
 *    desktop keyring is not readable here: the account is then unknown.
 */
export interface AcpAccount {
	email: string;
	/** Claude: the organisation the login belongs to (two logins are the same account only in the same one). */
	organization?: string;
	organizationId?: string;
	/** The plan as the CLI wrote it last ("max_20x", "pro", "plus" …); not live billing. */
	plan?: string;
}

/** `.claude.json` keeps per-project history and can grow large; anything bigger than this is not read. */
const MAX_BYTES = 32 * 1024 * 1024;

/**
 * What was taken from each file, by its size and time: the profile list reads every folder on each request and
 * `.claude.json` grows with the CLI's history. Only the picked identity fields are kept, never the file.
 */
const cache = new Map<string, { sig: string; value: AcpAccount | null }>();

/** Reads a JSON file of the profile's folder, or undefined (missing, too big, not JSON). */
function readJson(path: string): Record<string, unknown> | undefined {
	let fd: number | undefined;
	try {
		const before = lstatSync(path);
		if (!before.isFile() || before.size > MAX_BYTES) return undefined;
		// Refuse leaf symlinks and open nonblocking even if the path is swapped for a FIFO after lstat.
		fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		const file = fstatSync(fd);
		if (!file.isFile() || file.size > MAX_BYTES || before.dev !== file.dev || before.ino !== file.ino) return undefined;
		const buffer = Buffer.alloc(file.size + 1);
		let bytes = 0;
		while (bytes < buffer.length) {
			const n = readSync(fd, buffer, bytes, buffer.length - bytes, null);
			if (!n) break;
			bytes += n;
		}
		// A concurrent grow or truncate is retried on the next request, not parsed as a complete file.
		if (bytes !== file.size) return undefined;
		const v: unknown = JSON.parse(buffer.toString("utf8", 0, bytes));
		return isRecord(v) ? v : undefined;
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

/** The files `pick` reads, by size and change time ("" for a missing one). */
function signature(paths: string[]): string {
	return paths.map((p) => {
		try {
			const s = lstatSync(p);
			return s.isFile() ? `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}` : "";
		} catch {
			return "";
		}
	}).join("|");
}

function cached(key: string, paths: string[], pick: () => AcpAccount | null): AcpAccount | null {
	const sig = signature(paths);
	const hit = cache.get(key);
	if (hit && hit.sig === sig) return hit.value;
	const value = pick();
	if (cache.size > 200) cache.clear();
	cache.set(key, { sig, value });
	return value;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const rec = (v: unknown): Record<string, unknown> | undefined => (isRecord(v) ? v : undefined);
/** Something that looks like an email (an account name is shown as the profile's name: never show a random string). */
const email = (v: unknown): string | undefined => {
	const s = str(v);
	return s && s.length <= 254 && /^[^\s@]+@[^\s@]+$/.test(s) ? s : undefined;
};

/** A private display hint, not an identity or a unique slug. Never include the domain or a plus-address tag. */
export function accountDisplayAlias(agent: AcpAgentKind, hint: string): string | undefined {
	const addr = email(hint);
	if (!addr) return undefined;
	const raw = addr.slice(0, addr.indexOf("@")).split("+", 1)[0]!;
	if (!/^[a-z0-9._-]{1,48}$/i.test(raw)) return undefined;
	const local = raw.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
	return local ? `${agent}-${local}` : undefined;
}

/** The claims of a JWT (its middle part), without checking the signature. */
export function jwtClaims(token: unknown): Record<string, unknown> | undefined {
	if (typeof token !== "string" || token.length > 64 * 1024) return undefined;
	const parts = token.split(".");
	if (parts.length !== 3 || !parts[1] || !/^[\w-]+$/.test(parts[1])) return undefined;
	try {
		return rec(JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")));
	} catch {
		return undefined;
	}
}

export function claudeAccount(dir: string): AcpAccount | null {
	const state = readJson(join(dir, ".claude.json")) ?? readJson(join(dir, ".config.json"));
	const acct = rec(state?.oauthAccount);
	const mail = email(acct?.emailAddress);
	if (!mail) return null;
	const oauth = rec(readJson(join(dir, ".credentials.json"))?.claudeAiOauth);
	const plan = claudePlan(oauth?.subscriptionType, oauth?.rateLimitTier);
	const org = str(acct?.organizationName);
	const orgId = str(acct?.organizationUuid);
	return { email: mail, ...(org ? { organization: org } : {}), ...(orgId ? { organizationId: orgId } : {}), ...(plan ? { plan } : {}) };
}

/** "max" + a tier like "default_claude_max_20x" → "max_20x"; the tier never names a plan on its own. */
export function claudePlan(subscription: unknown, tier: unknown): string | undefined {
	const plan = str(subscription)?.toLowerCase();
	if (!plan) return undefined;
	const x = typeof tier === "string" ? /(?:^|_)max_(\d+x)$/i.exec(tier.trim())?.[1] : undefined;
	return plan === "max" && x ? `max_${x.toLowerCase()}` : plan;
}

export function codexAccount(dir: string): AcpAccount | null {
	const tokens = rec(readJson(join(dir, "auth.json"))?.tokens);
	const claims = jwtClaims(tokens?.id_token ?? tokens?.idToken);
	if (!claims) return null;
	const mail = email(claims.email) ?? email(rec(claims["https://api.openai.com/profile"])?.email);
	if (!mail) return null;
	const plan = str(rec(claims["https://api.openai.com/auth"])?.chatgpt_plan_type)?.toLowerCase();
	return { email: mail, ...(plan ? { plan } : {}) };
}

/** Where Antigravity keeps a file-stored login under a gemini folder. */
export const AGY_TOKEN_FILE = join("antigravity-cli", "antigravity-oauth-token");

export function agyAccount(geminiDirs: string[]): AcpAccount | null {
	for (const dir of geminiDirs) {
		const raw = readJson(join(dir, AGY_TOKEN_FILE));
		if (!raw) continue;
		// the current shape is `{ auth_method, token: {...}, id_token }`; an older one is the bare token
		const token = rec(raw.token) ?? raw;
		const claims = jwtClaims(raw.id_token ?? token.id_token);
		if (claims) {
			if (!["accounts.google.com", "https://accounts.google.com"].includes(String(claims.iss))) continue;
			const mail = claims.email_verified === true ? email(claims.email) : undefined;
			if (mail) return { email: mail };
			continue;
		}
		// newer CLIs keep no id_token, only the email it carried (`id_token_email`); a label, never a credential
		const kept = email(raw.id_token_email);
		if (kept) return { email: kept };
	}
	return null;
}

/** The account a profile folder is signed in as, if the CLI's files tell it. */
export function readAccount(agent: AcpAgentKind, dir: string, geminiDirs: string[] = []): AcpAccount | null {
	try {
		if (agent === "copilot" || agent === "opencode" || agent === "pi") return null;
		if (agent === "claude") return cached(`claude:${dir}`, [".claude.json", ".config.json", ".credentials.json"].map((f) => join(dir, f)), () => claudeAccount(dir));
		if (agent === "codex") return cached(`codex:${dir}`, [join(dir, "auth.json")], () => codexAccount(dir));
		return cached(`agy:${geminiDirs.join("\n")}`, geminiDirs.map((d) => join(d, AGY_TOKEN_FILE)), () => agyAccount(geminiDirs));
	} catch {
		return null;
	}
}

/** Two profiles are signed in as the same account: same email (any case), and the same organisation when both say one. */
export function sameAccount(a: AcpAccount, b: AcpAccount): boolean {
	return a.email.toLowerCase() === b.email.toLowerCase() && (!a.organizationId || !b.organizationId || a.organizationId === b.organizationId);
}
