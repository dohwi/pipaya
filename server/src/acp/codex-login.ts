const DEVICE_PAGE = "https://auth.openai.com/codex/device";

/** Codex app-server uses newline-delimited JSON, without requiring a jsonrpc field on replies. */
export async function codexLogin(stdin: Bun.FileSink, stdout: ReadableStream<Uint8Array>, ui: {
	running(): boolean;
	challenge(url: string, code: string): void;
}) {
	const send = async (method: string, params: object, id?: number) => {
		if (!ui.running()) throw new Error("closed");
		stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params, id })}\n`);
		await stdin.flush();
	};
	await send("initialize", { clientInfo: { name: "pipaya", version: "1" } }, 1);
	let initialized = false;
	let loginId: string | undefined;
	let tail = "";
	const decoder = new TextDecoder();
	for await (const chunk of stdout.values({ preventCancel: true })) {
		const lines = (tail + decoder.decode(chunk, { stream: true })).split("\n");
		tail = lines.pop()!;
		if (tail.length > 1024 * 1024) throw new Error("oversized reply");
		for (const line of lines) {
			if (!ui.running()) throw new Error("closed");
			if (!line.trim()) continue;
			const msg = JSON.parse(line);
			if (msg.method !== undefined) {
				// account/updated may reflect a previous login. Only our own completion is definitive.
				if (loginId && msg.id === undefined && msg.method === "account/login/completed" && msg.params?.loginId === loginId) {
					return msg.params.success === true ? undefined : "Codex authorization did not complete; start sign-in again";
				}
				continue;
			}
			if (msg.error || !msg.result) throw new Error("request failed");
			if (!initialized && msg.id === 1) {
				initialized = true;
				await send("initialized", {});
				await send("account/login/start", { type: "chatgptDeviceCode" }, 2);
			} else if (initialized && !loginId && msg.id === 2) {
				const result = msg.result;
				if (result.type !== "chatgptDeviceCode" || typeof result.loginId !== "string" || !result.loginId ||
					result.verificationUrl !== DEVICE_PAGE || typeof result.userCode !== "string" || !/^[A-Z0-9]{4}-[A-Z0-9]{4,6}$/.test(result.userCode)) throw new Error("invalid challenge");
				loginId = result.loginId;
				ui.challenge(DEVICE_PAGE, result.userCode);
			}
		}
	}
	throw new Error("closed before approval");
}
