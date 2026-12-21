import type { Server } from "./store-model";

/** Only the live server list owns credentials. Recovery copies still use the legacy Server shape. */
export function backupServers(servers: readonly Server[]): Server[] {
	return servers.map(({ id, name, baseUrl, local }) => ({ id, name, baseUrl, token: "", ...(local ? { local } : {}) }));
}

function sameAddress(a: string, b: string): boolean {
	try {
		return new URL(a).href.replace(/\/+$/, "") === new URL(b).href.replace(/\/+$/, "");
	} catch {
		return false;
	}
}

/** A rollback must not replace a rotated token or resurrect a forgotten one, even from an older backup. */
export function restoreServers(backup: readonly Server[], current: readonly Server[]): Server[] {
	return backupServers(backup).map((server) => {
		const held = current.find((s) => s.id === server.id && sameAddress(s.baseUrl, server.baseUrl));
		return { ...server, token: held?.token ?? "" };
	});
}

export const SERVER_LIST = "pipaya.servers";
export const TRANSFER_BACKUP = "pipaya.transfer.backup";
export const CONFIG_BACKUP = "pipaya.extensions.configuration-backup";

/** Scrub just the server entries in pre-upgrade copies. Do not touch unrelated settings named `token`. */
export function serverBackupValue(key: string, value: string): string | null {
	const config = key === CONFIG_BACKUP || key.startsWith(`${CONFIG_BACKUP}.`);
	if (key !== SERVER_LIST && key !== TRANSFER_BACKUP && !config) return value;
	try {
		const parsed = JSON.parse(value);
		const servers = key === SERVER_LIST ? parsed : config ? parsed?.app?.servers : parsed?.servers;
		if (!Array.isArray(servers)) return null;
		let changed = false;
		for (const server of servers) {
			if (!server || typeof server !== "object") return null;
			if (server.token !== "") {
				server.token = "";
				changed = true;
			}
		}
		return changed ? JSON.stringify(parsed) : value;
	} catch {
		return null;
	}
}
