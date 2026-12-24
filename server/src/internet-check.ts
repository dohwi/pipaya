import { lookup } from "node:dns/promises";
import { BlockList, connect, isIP } from "node:net";

/**
 * Is this machine on the internet at all? Asked only after a model request has used up its retries on a network failure,
 * whose text cannot tell "this machine is offline" from "that server is down" (see `withUpstreamRetry`).
 */

/** Cloudflare and Google public DNS, by address so that broken DNS alone does not decide. Only a TCP connect, no data. */
export const PUBLIC_ADDRESSES: readonly { host: string; port: number }[] = [
	{ host: "1.1.1.1", port: 443 },
	{ host: "8.8.8.8", port: 443 },
	{ host: "2606:4700:4700::1111", port: 443 },
	{ host: "2001:4860:4860::8888", port: 443 },
];
const CHECK_TIMEOUT_MS = 3_000;
/** Sessions waiting side by side share an "offline" answer this long. "Online" is never reused: it may just have ended. */
const OFFLINE_REUSE_MS = 10_000;

const LOCAL = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16]] as const) LOCAL.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [["::", 127], ["fc00::", 7], ["fe80::", 10]] as const) LOCAL.addSubnet(net, bits, "ipv6");

/** A loopback, LAN or tailnet host, judged by its address or name alone (a name without a dot is a LAN or container name). */
export function isPrivateHost(hostname: string): boolean {
	// Without the zone of an IPv6 address (`fe80::1%eth0`): the range check does not know zones.
	const host = hostname.replace(/^\[|\]$/g, "").replace(/%.*$/, "").replace(/\.$/, "").toLowerCase();
	const family = isIP(host);
	if (family) return LOCAL.check(host, family === 6 ? "ipv6" : "ipv4");
	return !host.includes(".") || /\.(?:localhost|local|lan|home|internal|intranet|corp|home\.arpa|ts\.net)$/.test(host);
}

/** True when the name resolves to a private address. A lookup that fails or takes too long says nothing: false. */
export async function resolvesPrivate(host: string, signal?: AbortSignal): Promise<boolean> {
	if (signal?.aborted) return false;
	const { promise, resolve } = Promise.withResolvers<boolean>();
	const stop = () => resolve(false);
	const timer = setTimeout(stop, CHECK_TIMEOUT_MS);
	signal?.addEventListener("abort", stop, { once: true });
	lookup(host, { all: true }).then((found) => resolve(found.some((a) => isPrivateHost(a.address))), stop);
	try { return await promise; } finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", stop);
	}
}

/** Resolves true once the TCP connection opens, false when it fails or `signal` aborts. Never leaves the socket open. */
export function canConnect(host: string, port: number, signal: AbortSignal): Promise<boolean> {
	return new Promise((resolve) => {
		if (signal.aborted) return resolve(false);
		const socket = connect({ host, port });
		const end = (ok: boolean) => {
			signal.removeEventListener("abort", stop);
			socket.destroy();
			resolve(ok);
		};
		const stop = () => end(false);
		signal.addEventListener("abort", stop, { once: true });
		socket.on("error", stop); // stays on: a late error after destroy must not be unhandled
		socket.once("connect", () => end(true));
	});
}

/** One check at a time for every waiting session; it is cut short once the last of them stops waiting. */
export class InternetCheck {
	private current?: { result: Promise<boolean>; stop: AbortController; users: number };
	private offlineAt = Number.NEGATIVE_INFINITY;

	constructor(
		private readonly reach: typeof canConnect = canConnect,
		private readonly timeoutMs = CHECK_TIMEOUT_MS,
		private readonly now: () => number = () => performance.now(),
	) {}

	async online(signal?: AbortSignal): Promise<boolean> {
		if (signal?.aborted || this.now() - this.offlineAt < OFFLINE_REUSE_MS) return false;
		const check = (this.current ??= this.start());
		check.users++;
		const { promise: left, resolve } = Promise.withResolvers<boolean>();
		const leave = () => resolve(false);
		signal?.addEventListener("abort", leave, { once: true });
		try { return await Promise.race([check.result, left]); } finally {
			signal?.removeEventListener("abort", leave);
			if (--check.users === 0) {
				check.stop.abort();
				if (this.current === check) this.current = undefined;
			}
		}
	}

	private start() {
		const stop = new AbortController();
		const { promise: result, resolve } = Promise.withResolvers<boolean>();
		const timer = setTimeout(() => finish(false), this.timeoutMs);
		const finish = (ok: boolean) => {
			clearTimeout(timer);
			if (!ok && !stop.signal.aborted) this.offlineAt = this.now();
			resolve(ok);
			stop.abort(); // the slower connects
		};
		stop.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
		const tries = PUBLIC_ADDRESSES.map(async ({ host, port }) => { if (await this.reach(host, port, stop.signal)) finish(true); });
		void Promise.allSettled(tries).then(() => { if (!stop.signal.aborted) finish(false); });
		return { result, stop, users: 0 };
	}
}

/** How a model request waits out an internet outage (`UpstreamRetryOptions.network`). */
export interface NetworkWait {
	online: (signal?: AbortSignal) => Promise<boolean>;
	resolvesPrivate: (host: string, signal?: AbortSignal) => Promise<boolean>;
	/** Whether the connection's requests leave through a proxy of its own: the hop that failed may be that proxy, so no wait. */
	proxied?: (provider: string) => boolean;
	/** Pause between two checks. */
	checkEveryMs: number;
	/** Longest one request waits, counted from its first wait and including the retries between outages. Retries already begun run to their end. */
	maxWaitMs: number;
	now: () => number;
	/** What the limit belongs to besides the model: a new value (the next run) starts a new one. */
	run?: () => unknown;
}

const shared = new InternetCheck();

export const DEFAULT_NETWORK_WAIT: NetworkWait = {
	// Behind a proxy set in the environment, direct connects may be blocked while requests get through: never call that offline.
	online: async (signal) => Object.entries(process.env).some(([name, value]) => value && /^https?_proxy$/i.test(name)) || shared.online(signal),
	resolvesPrivate,
	checkEveryMs: 15_000,
	maxWaitMs: 6 * 3_600_000,
	now: () => performance.now(),
};
