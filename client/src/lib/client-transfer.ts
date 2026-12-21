/**
 * Client-side settings bundle for transferring server connections, preferences and shortcuts between
 * devices or from stable to canary (both via desktop file mirroring and via manual JSON / clipboard).
 * Conversations and bundled local-server entries are never included.
 */
import { TRANSFER_BACKUP as BACKUP_KEY, backupServers } from "./server-backup";
import { normalizeUrl } from "./api";
import { parseKeybindings } from "./extensions/configuration";
import { uid } from "./format";
import { LocalizedError, t } from "./i18n";
import type { FullPreferenceValues } from "./prefs.svelte";
import type { Server } from "./store-model";

export const TRANSFER_SCHEMA_VERSION = 1;
export const TRANSFER_MAX_BYTES = 2 * 1024 * 1024;
const MAX_SERVERS = 50;
const MAX_TOKEN_LEN = 512;

export interface ClientTransferServer {
	name: string;
	baseUrl: string;
	token?: string;
}

export interface ClientTransferBundle {
	schemaVersion: 1;
	exportedAt: string;
	includesTokens: boolean;
	servers: ClientTransferServer[];
	preferences: FullPreferenceValues;
	language?: string;
	keybindings: Record<string, string>;
}

export interface ClientTransferBackup {
	servers: Server[];
	preferences: FullPreferenceValues;
	language?: string;
	bindings: Record<string, string>;
}

const BACKUP_AT_KEY = "pipaya.transfer.backupAt";

export function buildClientTransfer(opts: {
	servers: readonly Server[];
	preferences: FullPreferenceValues;
	language?: string;
	keybindings: Record<string, string>;
	includeTokens: boolean;
	now?: Date;
}): ClientTransferBundle {
	const servers: ClientTransferServer[] = [];
	const seen = new Set<string>();
	for (const s of opts.servers) {
		if (s.local) continue; // Each channel owns its bundled local server and token.
		const baseUrl = normalizeUrl(s.baseUrl);
		if (!baseUrl || seen.has(baseUrl)) continue;
		seen.add(baseUrl);
		const entry: ClientTransferServer = { name: s.name.slice(0, 80), baseUrl };
		if (opts.includeTokens && s.token) entry.token = s.token;
		servers.push(entry);
	}
	return {
		schemaVersion: TRANSFER_SCHEMA_VERSION,
		exportedAt: (opts.now ?? new Date()).toISOString(),
		includesTokens: opts.includeTokens && servers.some((s) => Boolean(s.token)),
		servers,
		preferences: opts.preferences,
		...(opts.language ? { language: opts.language } : {}),
		keybindings: opts.keybindings,
	};
}

function asRecord(v: unknown): Record<string, unknown> {
	if (!v || typeof v !== "object" || Array.isArray(v)) throw new LocalizedError(t("올바른 설정 파일 형식이 아닙니다"));
	return v as Record<string, unknown>;
}

function safeServerUrl(value: unknown): string {
	if (typeof value !== "string" || value.length > 2048) throw new LocalizedError(t("잘못된 서버 주소"));
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new LocalizedError(t("잘못된 서버 주소"));
	}
	if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) {
		throw new LocalizedError(t("서버 주소에는 자격 증명·query를 넣을 수 없습니다"));
	}
	return url.href.replace(/\/+$/, "");
}

export function parseClientTransfer(input: string | unknown): ClientTransferBundle {
	let parsed: unknown = input;
	if (typeof input === "string") {
		if (new TextEncoder().encode(input).length > TRANSFER_MAX_BYTES) {
			throw new LocalizedError(t("설정 데이터는 최대 2MiB입니다"));
		}
		try {
			parsed = JSON.parse(input);
		} catch {
			throw new LocalizedError(t("JSON 형식을 읽을 수 없습니다"));
		}
	} else {
		if (new TextEncoder().encode(JSON.stringify(input)).length > TRANSFER_MAX_BYTES) {
			throw new LocalizedError(t("설정 데이터는 최대 2MiB입니다"));
		}
	}

	const raw = asRecord(parsed);
	if (raw.schemaVersion !== TRANSFER_SCHEMA_VERSION || !Array.isArray(raw.servers) || raw.servers.length > MAX_SERVERS) {
		throw new LocalizedError(t("지원하지 않는 설정 형식"));
	}

	const urls = new Set<string>();
	const servers: ClientTransferServer[] = [];
	for (const item of raw.servers) {
		const entry = asRecord(item);
		const baseUrl = safeServerUrl(entry.baseUrl);
		if (typeof entry.name !== "string" || entry.name.length > 80 || urls.has(baseUrl)) {
			throw new LocalizedError(t("중복 또는 잘못된 서버"));
		}
		urls.add(baseUrl);
		let token: string | undefined;
		if (entry.token !== undefined && entry.token !== "") {
			if (typeof entry.token !== "string" || entry.token.length > MAX_TOKEN_LEN) {
				throw new LocalizedError(t("잘못된 서버 토큰"));
			}
			token = entry.token;
		}
		servers.push({ name: entry.name, baseUrl, ...(token ? { token } : {}) });
	}

	const preferences = raw.preferences === undefined ? {} : (asRecord(raw.preferences) as FullPreferenceValues);
	const language = typeof raw.language === "string" && raw.language.length <= 32 ? raw.language : undefined;
	const keybindings = raw.keybindings === undefined ? {} : parseKeybindings(raw.keybindings);
	const exportedAt = typeof raw.exportedAt === "string" ? raw.exportedAt : new Date(0).toISOString();

	return {
		schemaVersion: TRANSFER_SCHEMA_VERSION,
		exportedAt,
		includesTokens: servers.some((s) => Boolean(s.token)),
		servers,
		preferences,
		...(language ? { language } : {}),
		keybindings,
	};
}

/** The automatic desktop bridge is never an opt-in credential export, even for older mirrors. */
export function withoutTransferTokens(bundle: ClientTransferBundle): ClientTransferBundle {
	return { ...bundle, includesTokens: false, servers: bundle.servers.map(({ name, baseUrl }) => ({ name, baseUrl })) };
}

const sameUrl = (a: Server, b: ClientTransferServer) => normalizeUrl(a.baseUrl) === normalizeUrl(b.baseUrl);

/** Merge in place: add new servers, update names, and fill missing tokens without dropping existing ones. */
export function mergeTransferServers(held: Server[], incoming: readonly ClientTransferServer[]): number {
	let added = 0;
	for (const s of incoming) {
		const i = held.findIndex((x) => sameUrl(x, s));
		const existing = held[i];
		if (existing) {
			if (s.name) existing.name = s.name;
			// Do not mutate the server object retained by an existing link: it must reconnect.
			if (!existing.token && s.token) held[i] = { ...existing, token: s.token };
		} else {
			held.push({ id: uid(), name: s.name, baseUrl: s.baseUrl, token: s.token ?? "" });
			added++;
		}
	}
	return added;
}

/** Replace remote servers with the incoming list; existing ids and tokens are kept when the incoming entry has no token. */
export function replaceTransferServers(held: readonly Server[], incoming: readonly ClientTransferServer[]): Server[] {
	return incoming.map((s) => {
		const old = held.find((x) => sameUrl(x, s));
		return {
			id: old?.id ?? uid(),
			name: s.name,
			baseUrl: s.baseUrl,
			token: s.token || old?.token || "",
		};
	});
}

export function saveTransferBackup(backup: ClientTransferBackup, now = Date.now()): void {
	try {
		localStorage.setItem(BACKUP_KEY, JSON.stringify({ ...backup, servers: backupServers(backup.servers) }));
		localStorage.setItem(BACKUP_AT_KEY, String(now));
	} catch { /* ignore storage errors */ }
}

export function readTransferBackup(): ClientTransferBackup | null {
	try {
		const raw = localStorage.getItem(BACKUP_KEY);
		if (!raw) return null;
		const parsed = JSON.parse(raw) as ClientTransferBackup;
		if (!parsed || !Array.isArray(parsed.servers)) return null;
		return parsed;
	} catch {
		return null;
	}
}

export function hasTransferBackup(): boolean {
	try {
		return localStorage.getItem(BACKUP_KEY) !== null;
	} catch {
		return false;
	}
}

export function transferBackupAt(): number | null {
	try {
		if (!localStorage.getItem(BACKUP_KEY)) return null;
		const at = Number(localStorage.getItem(BACKUP_AT_KEY));
		return Number.isFinite(at) && at > 0 ? at : null;
	} catch {
		return null;
	}
}
