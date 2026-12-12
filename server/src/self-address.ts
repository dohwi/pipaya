/**
 * Where an agent's commands reach this server, so it can change settings through the HTTP API (pipaya-usage skill) on
 * every install: the desktop app picks its port and data folder itself, so guessing `127.0.0.1:8787` and `~/.pipaya`
 * fails there. Only the address and the token FILE's path are given; the token itself never enters a child's
 * environment (the file is readable by the same user anyway, and reading it stays an explicit step).
 */
let hints: (() => Record<string, string>) | null = null;

/** Set once the server knows its address (app.ts). `tokenFile` is null when the token came from `PIPAYA_TOKEN`. */
export function setSelfAddress(url: () => string, tokenFile: string | null): void {
	hints = () => ({ PIPAYA_URL: url(), ...(tokenFile ? { PIPAYA_TOKEN_FILE: tokenFile } : {}) });
}

export function selfAddressEnv(): Record<string, string> {
	try {
		return hints?.() ?? {};
	} catch {
		return {};
	}
}
