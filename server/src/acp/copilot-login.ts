import { randomUUID } from "node:crypto";

const PAGE = "https://github.com/login/device";
const MAX_BYTES = 1024 * 1024;

/** Copilot SDK stdio transport. One outstanding call, no host tools, no raw CLI diagnostics in errors. */
async function* frames(stdout: ReadableStream<Uint8Array>) {
	let pending = Buffer.alloc(0);
	for await (const chunk of stdout.values({ preventCancel: true })) {
		pending = Buffer.concat([pending, chunk]);
		for (;;) {
			const end = pending.indexOf("\r\n\r\n");
			if (end > 4096 || (end < 0 && pending.length > 4096)) throw new Error("invalid header");
			if (end < 0) break;
			const size = Number(/^Content-Length: *(\d+)\r?$/im.exec(pending.toString("ascii", 0, end))?.[1]);
			if (!size || size > MAX_BYTES) throw new Error("invalid length");
			const next = end + 4 + size;
			if (pending.length < next) break;
			const message = JSON.parse(pending.toString("utf8", end + 4, next));
			pending = pending.subarray(next);
			yield message;
		}
	}
}

/** The CLI owns the OAuth exchange and any unsaved credential until its connection closes. */
export async function copilotLogin(stdin: Bun.FileSink, stdout: ReadableStream<Uint8Array>, ui: {
	running(): boolean;
	challenge(url: string, code: string): void;
	consent(): Promise<boolean>;
}) {
	const replies = frames(stdout);
	let sequence = 0;
	const call = async (method: string, params: object = {}) => {
		if (!ui.running()) throw new Error("closed");
		const id = ++sequence;
		const body = JSON.stringify({ jsonrpc: "2.0", id, method, params });
		stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
		await stdin.flush();
		for (;;) {
			const { done, value } = await replies.next();
			if (done || !ui.running() || value.jsonrpc !== "2.0") throw new Error("closed");
			if (value.id === undefined && typeof value.method === "string") continue;
			if (value.id !== id || value.error || !("result" in value)) throw new Error("RPC failed");
			return value.result;
		}
	};
	const { protocolVersion } = await call("connect", { supportedTaskKinds: [] });
	if (protocolVersion !== 4) return "Incompatible Copilot CLI; update Copilot CLI and Pipaya";
	const accounts = await call("account.list");
	if (!Array.isArray(accounts)) throw new Error("invalid accounts");
	const { flowId } = await call("account.authenticate.begin", { kind: "gitHub", method: "device-code" });
	if (!flowId || typeof flowId !== "string") throw new Error("missing flow");
	const advance = "account.authenticate.advance";
	const device = await call(advance, { flowId });
	if (device.kind !== "device-code" || device.verificationUri !== PAGE || typeof device.userCode !== "string" || !/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(device.userCode)) throw new Error("invalid challenge");
	ui.challenge(PAGE, device.userCode);
	let step = await call(advance, { flowId });
	if (step.kind === "plaintext-consent-required") {
		if (!await ui.consent()) return "Copilot needs an unlocked credential store or a private managed profile";
		step = await call(advance, { flowId, allowPlaintext: true });
	}
	if (step.kind !== "completed") return "GitHub authorization did not complete; start sign-in again";
	const accountId = step.account.accountId;
	if (!accountId || typeof accountId !== "string") throw new Error("missing account");
	// Saving another account does not change the default. Only a session can select it.
	if (accounts.length) {
		const sessionId = randomUUID();
		const { servers } = await call("mcp.discover");
		const created = await call("session.create", {
			sessionId, enableConfigDiscovery: false, tools: { availableTools: [] },
			mcp: { disabledServers: ["github-mcp-server", ...servers.map((s: { name: string }) => s.name)] },
			skills: { enabled: false }, hooks: { enableRepositoryHooks: false, enableHostHooks: false },
			github: { fetchManagedSettings: true }, extensions: { enabled: false },
		});
		if (created.sessionId !== sessionId) throw new Error("unexpected session");
		try { await call("session.account.setActive", { sessionId, accountId }); }
		finally {
			try { await call("session.detach", { sessionId }); }
			finally { await call("session.delete", { sessionId }); }
		}
	}
	await replies.return(undefined);
	return undefined;
}
