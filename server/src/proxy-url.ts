import { badRequest } from "./errors.ts";

/**
 * Outbound proxies per account or connection: the address a CLI account or an API connection reaches the internet
 * through, so each can leave from its own IP. Stored as a URL (`http://user:pass@host:port`); the password never goes
 * back to the apps (`maskProxyUrl`), and a save that sends the mask keeps the stored one (`restoreProxyPassword`).
 */

/** What the server's own HTTP client can use (API connections). Bun's fetch has no SOCKS support. */
export const HTTP_PROXY_SCHEMES = ["http", "https"] as const;
/** What an agent CLI can be pointed at through its environment (Codex, Antigravity also speak SOCKS). */
export const ALL_PROXY_SCHEMES = ["http", "https", "socks5", "socks5h"] as const;
export type ProxyScheme = (typeof ALL_PROXY_SCHEMES)[number];

export const PROXY_URL_MAX = 500;
/** Stands in for a stored proxy password in everything the server sends out. */
export const PROXY_PASSWORD_MASK = "********";

const LOOPBACK_NO_PROXY = ["localhost", "127.0.0.1", "::1"];
const PROXY_VARS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"];

interface Parsed { scheme: string; username: string; password: string; host: string }

function parse(raw: string): Parsed | null {
	let u: URL;
	try { u = new URL(raw); } catch { return null; }
	const scheme = u.protocol.replace(/:$/, "").toLowerCase();
	if (!u.hostname || (u.pathname && u.pathname !== "/") || u.search || u.hash) return null;
	return { scheme, username: u.username, password: u.password, host: u.host };
}

const build = (p: Parsed) => `${p.scheme}://${p.username || p.password ? `${p.username}${p.password ? `:${p.password}` : ""}@` : ""}${p.host}`;

/**
 * A proxy address as stored: trimmed, `scheme://[user[:pass]@]host[:port]` with nothing after the host. Empty = none
 * (returns undefined). Throws a 400 for anything else, naming the schemes `allowed`.
 */
export function normalizeProxyUrl(raw: string | null | undefined, allowed: readonly string[] = ALL_PROXY_SCHEMES): string | undefined {
	const s = (raw ?? "").trim();
	if (!s) return undefined;
	if (s.length > PROXY_URL_MAX) throw badRequest(`a proxy address is at most ${PROXY_URL_MAX} characters`);
	if (/\s/.test(s)) throw badRequest("a proxy address has no spaces");
	const p = parse(s);
	if (!p) throw badRequest("the proxy address must look like http://host:port (user:password@ before the host when it needs a login)");
	if (!allowed.includes(p.scheme)) throw badRequest(`this proxy must start with ${allowed.map((a) => `${a}://`).join(", ")}`);
	return build(p);
}

/** The scheme of a stored proxy address (`http`, `socks5` …), or undefined for none or a broken one. */
export function proxyScheme(url: string | undefined): string | undefined {
	return url ? parse(url)?.scheme : undefined;
}

/** What the apps see: the stored address with its password replaced by `PROXY_PASSWORD_MASK`. */
export function maskProxyUrl(url: string | undefined): string | undefined {
	if (!url) return undefined;
	const p = parse(url);
	if (!p) return undefined;
	return build(p.password ? { ...p, password: PROXY_PASSWORD_MASK } : p);
}

/**
 * A saved address that carries the mask keeps the stored password, as long as it still names the same proxy and user.
 * A mask sent for another proxy is refused: the password has to be typed again.
 */
export function restoreProxyPassword(next: string | undefined, previous: string | undefined): string | undefined {
	if (!next) return next;
	const p = parse(next);
	if (!p || decodeURIComponent(p.password) !== PROXY_PASSWORD_MASK) return next;
	const before = previous ? parse(previous) : null;
	if (!before?.password || before.scheme !== p.scheme || before.host !== p.host || before.username !== p.username) {
		throw badRequest("enter the proxy password again (the proxy address or user changed)");
	}
	return build({ ...p, password: before.password });
}

/** Two stored addresses name the same proxy (scheme, host, port and user), password aside. */
export function sameProxy(a: string | undefined, b: string | undefined): boolean {
	if (!a || !b) return !a && !b;
	const pa = parse(a);
	const pb = parse(b);
	return !!pa && !!pb && pa.scheme === pb.scheme && pa.host === pb.host && pa.username === pb.username && pa.password === pb.password;
}

/**
 * The environment of a process that should go out through `url`: every proxy variable (either case) set to it, the
 * inherited ones dropped, and loopback kept direct (the CLIs reach pipaya's own MCP bridge on 127.0.0.1). No `url`
 * leaves the environment as it is (the server's own proxy settings, if any, apply).
 */
export function proxyEnv(url: string | undefined, env: Record<string, string>): Record<string, string> {
	if (!url) return env;
	const out: Record<string, string> = {};
	let noProxy = "";
	for (const [k, v] of Object.entries(env)) {
		const upper = k.toUpperCase();
		if (upper === "NO_PROXY") { noProxy = noProxy ? `${noProxy},${v}` : v; continue; }
		if (PROXY_VARS.includes(upper)) continue;
		out[k] = v;
	}
	for (const name of PROXY_VARS) {
		out[name] = url;
		out[name.toLowerCase()] = url;
	}
	const hosts = [...new Set([...noProxy.split(",").map((h) => h.trim()).filter(Boolean), ...LOOPBACK_NO_PROXY])].join(",");
	out.NO_PROXY = hosts;
	out.no_proxy = hosts;
	return out;
}

/** `fetch` that sends every request through `url` (http/https proxies only: Bun's fetch has no SOCKS). */
export function proxiedFetch(url: string, base: typeof fetch = fetch): typeof fetch {
	const f = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => base(input, { ...init, proxy: url } as RequestInit);
	return Object.assign(f, { preconnect: base.preconnect }) as typeof fetch;
}

/** Services that answer with the caller's public IP as plain text (the second when the first does not answer). */
export const IP_ECHO_URLS = ["https://api.ipify.org", "https://icanhazip.com"];
const CHECK_TIMEOUT_MS = 10_000;
const IP_TEXT = /^[0-9a-f.:]{3,45}$/i;

export type ProxyCheck = { ok: true; ip: string; durationMs: number } | { ok: false; error: string; durationMs: number };

/** A proxy error as shown to the person: never the address itself (it can hold the password). */
function checkError(e: unknown, url: string | undefined): string {
	let m = e instanceof Error ? e.message : String(e);
	if (url) m = m.split(url).join("<proxy>");
	m = m.replace(/[a-z0-9+.-]+:\/\/[^\s/@]*@/gi, (s) => s.replace(/\/\/[^@]*@/, "//***@"));
	return m.slice(0, 200) || "the request failed";
}

/**
 * The public IP the internet sees for requests through `url` (or the server's own way out without one). HTTP(S)
 * proxies are checked with the server's fetch; SOCKS needs `curl`, which reads the address from stdin (never argv).
 */
export async function checkProxy(url: string | undefined, deps: { fetch?: typeof fetch; curl?: (proxy: string, target: string, timeoutMs: number) => Promise<string> } = {}): Promise<ProxyCheck> {
	const started = Date.now();
	const scheme = proxyScheme(url);
	const socks = scheme === "socks5" || scheme === "socks5h";
	let last: unknown = new Error("no answer");
	for (const target of IP_ECHO_URLS) {
		try {
			let text: string;
			if (socks) text = await (deps.curl ?? curlThrough)(url!, target, CHECK_TIMEOUT_MS);
			else {
				const f = url ? proxiedFetch(url, deps.fetch ?? fetch) : (deps.fetch ?? fetch);
				const res = await f(target, { signal: AbortSignal.timeout(CHECK_TIMEOUT_MS), redirect: "error" });
				if (!res.ok) throw new Error(`the IP service answered ${res.status}`);
				text = (await res.text()).slice(0, 100);
			}
			const ip = text.trim();
			if (!IP_TEXT.test(ip)) throw new Error("the IP service gave an unexpected answer");
			return { ok: true, ip, durationMs: Date.now() - started };
		} catch (e) {
			last = e;
			if (e instanceof Error && /proxy|ECONNREFUSED|ConnectionRefused|unable to connect|curl/i.test(e.message)) break; // the proxy itself failed: another IP service will not help
		}
	}
	return { ok: false, error: checkError(last, url), durationMs: Date.now() - started };
}

async function curlThrough(proxy: string, target: string, timeoutMs: number): Promise<string> {
	const curl = Bun.which("curl");
	if (!curl) throw new Error("checking a SOCKS proxy needs curl on the server");
	const config = `proxy = "${proxy.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"\nurl = "${target}"\n`;
	const proc = Bun.spawn([curl, "-sS", "--max-time", String(Math.ceil(timeoutMs / 1000)), "-K", "-"], { stdin: "pipe", stdout: "pipe", stderr: "pipe", windowsHide: true });
	proc.stdin.write(config);
	await proc.stdin.end();
	const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	if (code !== 0) throw new Error(`curl: ${err.trim() || `exit code ${code}`}`);
	return out.slice(0, 100);
}
