/**
 * "Connect by QR": the link a PC shows as a QR code and a phone opens.
 *
 *   pipaya://connect?u=<server address>&c=<one-time code>[&n=<name>]
 *
 * The link never contains the access token. `c` is a code that works once for two minutes
 * (server/src/pairing.ts); the phone trades it for the token by calling the server.
 */
import { normalizeUrl, serverAddress } from "./api";
import { PRODUCT_NAME } from "./release-channel";

/** The scheme this build's links open with (the canary app has its own, so both apps can be installed side by side). */
export const PAIRING_SCHEME = `${PRODUCT_NAME}:`;
/** Any build reads a link made by either channel: a code shown by a stable PC still connects a canary phone. */
const ACCEPTED_SCHEMES = new Set(["pipaya:", "pipaya-canary:"]);
export const PAIRING_HOST = "connect";

export interface PairingLink {
	baseUrl: string;
	code: string;
	name: string;
}

export function buildPairingLink(baseUrl: string, code: string, name = ""): string {
	const q = new URLSearchParams({ u: baseUrl, c: code });
	if (name.trim()) q.set("n", name.trim().slice(0, 40));
	return `${PAIRING_SCHEME}//${PAIRING_HOST}?${q}`;
}

/** Parse a scanned or opened link. Returns null for anything that is not a connection link. */
export function parsePairingLink(input: string): PairingLink | null {
	let url: URL;
	try {
		url = new URL(input.trim());
	} catch {
		return null;
	}
	if (!ACCEPTED_SCHEMES.has(url.protocol) || url.hostname !== PAIRING_HOST) return null;
	const u = url.searchParams.get("u") ?? "";
	const code = url.searchParams.get("c") ?? "";
	if (!u || code.length < 8 || code.length > 128) return null;
	if (!serverAddress(u)) return null;
	const baseUrl = normalizeUrl(u);
	return { baseUrl, code, name: (url.searchParams.get("n") ?? "").slice(0, 40) };
}

/**
 * Exchange the code for the access token. Throws an Error with a message fit to show.
 * `deviceName` is what this device is called in the server's list of paired devices.
 */
export async function redeemPairing(link: PairingLink, deviceName?: string, timeoutMs = 8000): Promise<string> {
	const ctl = new AbortController();
	const timer = setTimeout(() => ctl.abort(), timeoutMs);
	try {
		const res = await fetch(`${link.baseUrl}/pairing/redeem`, {
			method: "POST",
			redirect: "error",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ code: link.code, ...(deviceName ? { name: deviceName } : {}) }),
			signal: ctl.signal,
		});
		if (res.status === 403) throw new PairingError("expired");
		if (res.status === 429) throw new PairingError("throttled");
		if (res.status === 404) throw new PairingError("unsupported");
		if (!res.ok) throw new PairingError("failed");
		const body = (await res.json()) as { token?: unknown };
		if (typeof body.token !== "string" || !body.token) throw new PairingError("failed");
		return body.token;
	} catch (e) {
		if (e instanceof PairingError) throw e;
		throw new PairingError((e as Error)?.name === "AbortError" ? "timeout" : "unreachable");
	} finally {
		clearTimeout(timer);
	}
}

export type PairingFailure = "expired" | "throttled" | "unsupported" | "failed" | "timeout" | "unreachable";
export class PairingError extends Error {
	constructor(readonly reason: PairingFailure) {
		super(reason);
	}
}

/**
 * Addresses a phone can actually reach. `localhost`/`127.0.0.1` on the PC mean nothing on another device,
 * so a QR built from them would connect the phone to itself.
 */
export function isLoopbackUrl(baseUrl: string): boolean {
	try {
		const host = new URL(baseUrl).hostname.replace(/^\[|\]$/g, "").toLowerCase();
		return host === "localhost" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host) || host === "0.0.0.0";
	} catch {
		return false;
	}
}

/** A private LAN address does not itself encrypt HTTP. Keep loopback and typical Tailscale addresses quiet. */
export function isPlainHttpOnOpenNetwork(baseUrl: string): boolean {
	const url = serverAddress(baseUrl);
	if (url?.protocol !== "http:" || isLoopbackUrl(url.href)) return false;
	const host = url.hostname;
	if (host.endsWith(".localhost") || host.endsWith(".ts.net") || host.startsWith("[fd7a:115c:a1e0:")) return false;
	const tailscale = /^100\.(\d+)\.\d+\.\d+$/.exec(host);
	return !tailscale || Number(tailscale[1]) < 64 || Number(tailscale[1]) > 127;
}
