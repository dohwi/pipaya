import { connect } from "node:net";

/** POST over a bare TCP connection, so a test can hang up while the server is still working on the answer. */
export async function leavingPost(base: string, path: string, opts: { token: string; body?: string | Uint8Array; contentType?: string }): Promise<{ leave: () => void; received: () => string }> {
	const { hostname, port } = new URL(base);
	const socket = connect(Number(port), hostname);
	await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
	socket.on("error", () => {});
	let received = "";
	socket.on("data", (d) => { received += d; });
	const body = typeof opts.body === "string" ? Buffer.from(opts.body) : Buffer.from(opts.body ?? "{}");
	socket.write(`POST ${path} HTTP/1.1\r\nHost: ${hostname}\r\nAuthorization: Bearer ${opts.token}\r\nContent-Type: ${opts.contentType ?? "application/json"}\r\nContent-Length: ${body.length}\r\n\r\n`);
	socket.write(body);
	return { leave: () => socket.destroy(), received: () => received };
}

/** Waits for `ok` (checked every 25 ms); false when it did not happen within `ms`. */
export async function within(ms: number, ok: () => boolean): Promise<boolean> {
	for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(25)) if (ok()) return true;
	return ok();
}
