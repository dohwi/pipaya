import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { Api, DEFAULT_REQUEST_TIMEOUT_MS, sendTimeoutMs } from "../src/lib/api";

/** A server that accepts requests and never answers: a tailnet peer that went silent. */
let server: ReturnType<typeof Bun.serve>;
let open = 0;
beforeAll(() => {
	server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: (req) => {
			open++;
			return new Promise<Response>((resolve) => req.signal.addEventListener("abort", () => (open--, resolve(new Response(null)))));
		},
	});
});
afterAll(() => server.stop(true));

const until = async (ok: () => boolean) => {
	for (let i = 0; i < 100 && !ok(); i++) await Bun.sleep(10);
	return ok();
};

describe("Api.scoped", () => {
	test("cancelling the scope ends every request still waiting on a silent server", async () => {
		const ctl = new AbortController();
		const api = new Api({ baseUrl: `http://127.0.0.1:${server.port}`, token: "t" }).scoped(ctl.signal);
		const pending = [api.listSessions(10), api.health(), api.groups()].map((p) => p.then(() => "done", (e: Error) => e.name));
		expect(await until(() => open === 3)).toBe(true);
		ctl.abort();
		expect(await Promise.all(pending)).toEqual(["AbortError", "AbortError", "AbortError"]);
		expect(await until(() => open === 0)).toBe(true);
	});
	test("a request's own deadline still applies inside a scope", async () => {
		const api = new Api({ baseUrl: `http://127.0.0.1:${server.port}`, token: "t" }).scoped(new AbortController().signal);
		const err = await api.health(AbortSignal.timeout(50)).catch((e: Error) => e.name);
		expect(err).toBe("TimeoutError");
	});
	test("a connection lost while the answer is being read is a network ApiError", async () => {
		const cut = Bun.listen({ port: 0, hostname: "127.0.0.1", socket: { data(s) { s.write("HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n{"); s.flush(); setTimeout(() => s.terminate(), 20); } } });
		const err = await new Api({ baseUrl: `http://127.0.0.1:${cut.port}`, token: "t" }).groups().catch((e) => e);
		cut.stop(true);
		expect(err).toMatchObject({ status: 0, code: "network" });
	});
	test("a scope already cancelled sends nothing", async () => {
		const ctl = new AbortController();
		ctl.abort();
		const before = open;
		const err = await new Api({ baseUrl: `http://127.0.0.1:${server.port}`, token: "t" }).scoped(ctl.signal).groups().catch((e: Error) => e.name);
		expect(err).toBe("AbortError");
		expect(open).toBe(before);
	});
	test("default request timeout turns a hung mutation into a network ApiError instead of hanging forever", async () => {
		const api = new Api({ baseUrl: `http://127.0.0.1:${server.port}`, token: "t" }, undefined, { timeoutMs: 60 });
		const err = await api.patchSession("s1", { closed: true }).catch((e) => e);
		expect(err).toMatchObject({ status: 0, code: "network" });
		expect(await until(() => open === 0)).toBe(true);
	});
	test("fetchFile respects its timeoutMs deadline instead of hanging forever", async () => {
		const api = new Api({ baseUrl: `http://127.0.0.1:${server.port}`, token: "t" });
		const err = await api.fetchFile("s1", "a.bin", undefined, { timeoutMs: 60 }).catch((e) => e);
		expect(err).toMatchObject({ status: 0, code: "network" });
		expect(await until(() => open === 0)).toBe(true);
	});
});

describe("sendTimeoutMs", () => {
	test("keeps 30 s for plain text and scales for large base64 attachments up to 10 min", () => {
		expect(sendTimeoutMs()).toBe(30_000);
		expect(sendTimeoutMs([], [])).toBe(30_000);
		expect(sendTimeoutMs([{ data: "" }], [{ data: "" }])).toBe(30_000);
		// ~15 MB base64 (~11 MB raw) -> 30s + ~103s
		const medium = sendTimeoutMs(undefined, [{ data: "a".repeat(15 * 1024 * 1024) }]);
		expect(medium).toBeGreaterThan(120_000);
		expect(medium).toBeLessThan(150_000);
		// Huge payload caps cleanly at 10 minutes
		expect(sendTimeoutMs(undefined, [{ data: "a".repeat(140 * 1024 * 1024) }])).toBe(10 * 60_000);
	});
});

describe("Api.send progress, cancellation, and clientRequestId", () => {
	const realXhr = globalThis.XMLHttpRequest;
	const installMockXhr = () => {
		const instances: {
			method: string;
			url: string;
			headers: Record<string, string>;
			body: string;
			status: number;
			statusText: string;
			responseText: string;
			aborted: boolean;
			upload: { onprogress?: (e: { lengthComputable: boolean; loaded: number; total: number }) => void; onload?: () => void };
			onload?: () => void;
			onerror?: () => void;
			onabort?: () => void;
		}[] = [];
		globalThis.XMLHttpRequest = class {
			method = "";
			url = "";
			headers: Record<string, string> = {};
			body = "";
			status = 0;
			statusText = "";
			responseText = "";
			aborted = false;
			upload: { onprogress?: (e: { lengthComputable: boolean; loaded: number; total: number }) => void; onload?: () => void } = {};
			onload?: () => void;
			onerror?: () => void;
			onabort?: () => void;
			constructor() { instances.push(this); }
			open(method: string, url: string) { this.method = method; this.url = url; }
			setRequestHeader(k: string, v: string) { this.headers[k] = v; }
			send(body: string) { this.body = body; }
			abort() { this.aborted = true; this.onabort?.(); }
		} as unknown as typeof XMLHttpRequest;
		return instances;
	};

	test("uses XHR when onProgress is passed, reports byte progress, sends clientRequestId, and resolves 202 JSON", async () => {
		const xhrs = installMockXhr();
		try {
			const api = new Api({ baseUrl: "http://srv", token: "tok" });
			const steps: [number, number][] = [];
			const pending = api.send("s1", "hi", "prompt", undefined, [{ name: "a.bin", data: "QUJD" }], {
				clientRequestId: "req-123",
				onProgress: (loaded, total) => steps.push([loaded, total]),
			});
			expect(xhrs).toHaveLength(1);
			const x = xhrs[0]!;
			expect(x.method).toBe("POST");
			expect(x.url).toBe("http://srv/sessions/s1/messages");
			expect(x.headers.Authorization).toBe("Bearer tok");
			expect(JSON.parse(x.body)).toMatchObject({ text: "hi", mode: "prompt", clientRequestId: "req-123" });

			x.upload.onprogress?.({ lengthComputable: true, loaded: 50, total: 100 });
			x.upload.onload?.();
			x.status = 202;
			x.responseText = JSON.stringify({ accepted: "prompt" });
			x.onload?.();

			expect(await pending).toEqual({ accepted: "prompt" });
			expect(steps).toEqual([[50, 100], [100, 100]]);
		} finally {
			globalThis.XMLHttpRequest = realXhr;
		}
	});

	test("aborts XHR upload on caller signal with AbortError and turns network errors into ApiError(0)", async () => {
		const xhrs = installMockXhr();
		try {
			const api = new Api({ baseUrl: "http://srv", token: "tok" });
			const ctl = new AbortController();
			const p1 = api.send("s1", "hi", "steer", undefined, [{ name: "a.bin", data: "QUJD" }], {
				expectedRunId: "before-upload",
				signal: ctl.signal,
				onProgress: () => {},
			});
			expect(JSON.parse(xhrs[0]!.body).expectedRunId).toBe("before-upload");
			ctl.abort();
			expect(xhrs[0]!.aborted).toBe(true);
			await expect(p1).rejects.toHaveProperty("name", "AbortError");

			const p2 = api.send("s1", "hi", "prompt", undefined, [{ name: "a.bin", data: "QUJD" }], {
				onProgress: () => {},
			});
			xhrs[1]!.onerror?.();
			await expect(p2).rejects.toMatchObject({ status: 0, code: "network" });
		} finally {
			globalThis.XMLHttpRequest = realXhr;
		}
	});
});

describe("Api.closeSession", () => {
	test("sends deleteIfEmpty=true by default, returns undefined on 204 and Session on 200", async () => {
		const seen: { method: string; url: string; body: unknown }[] = [];
		const srv = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: async (req) => {
				const u = new URL(req.url);
				seen.push({ method: req.method, url: u.pathname + u.search, body: await req.json() });
				if (u.pathname.endsWith("/empty")) return new Response(null, { status: 204 });
				return Response.json({ id: "used", closed: true });
			},
		});
		try {
			const api = new Api({ baseUrl: `http://127.0.0.1:${srv.port}`, token: "t" });
			expect(await api.closeSession("empty")).toBeUndefined();
			expect(await api.closeSession("used")).toMatchObject({ id: "used", closed: true });
			expect(await api.closeSession("used", false)).toMatchObject({ id: "used", closed: true });
			expect(seen).toEqual([
				{ method: "PATCH", url: "/sessions/empty?deleteIfEmpty=true", body: { closed: true } },
				{ method: "PATCH", url: "/sessions/used?deleteIfEmpty=true", body: { closed: true } },
				{ method: "PATCH", url: "/sessions/used", body: { closed: true } },
			]);
		} finally {
			srv.stop(true);
		}
	});
});

/** Every method of `Api` that takes a caller signal, with the deadline it must get even then. */
const SIGNAL_METHODS: [string, (api: Api, signal: AbortSignal) => Promise<unknown>, number][] = [
	["health", (api, s) => api.health(s), 1234],
	["serverUpdateStatus", (api, s) => api.serverUpdateStatus(s), 90_000],
	["tools", (api, s) => api.tools(s), 1234],
	["extensionSettings", (api, s) => api.extensionSettings(s), 1234],
	["extensionSetting", (api, s) => api.extensionSetting("ext", s), 1234],
	["saveExtensionSettings", (api, s) => api.saveExtensionSettings("ext", { a: 1 }, undefined, undefined, s), 1234],
	["deleteExtension", (api, s) => api.deleteExtension("ext", s), 1234],
	["serverExtensions", (api, s) => api.serverExtensions(s), 1234],
	["callServerExtension", (api, s) => api.callServerExtension("ext", "m", null, null, s), 35_000],
	["serverExtensionUi", (api, s) => api.serverExtensionUi("ext", s), 1234],
	["serverExtensionPanelEvent", (api, s) => api.serverExtensionPanelEvent("ext", {}, s), 35_000],
	["serverExtensionEntries", (api, s) => api.serverExtensionEntries("s1", undefined, undefined, s), 1234],
	["installServerExtension", (api, s) => api.installServerExtension({ id: "e", repo: "r", ref: "main", commit: "c" }, s), 120_000],
	["serverExtensionClient", (api, s) => api.serverExtensionClient("ext", s), 1234],
	["removeServerExtension", (api, s) => api.removeServerExtension("ext", true, s), 60_000],
	["reloadServerExtensions", (api, s) => api.reloadServerExtensions(s), 60_000],
	["extensionRequest", (api, s) => api.extensionRequest("ext", "GET", "/tools", undefined, s), 35_000],
	["clientSettings", (api, s) => api.clientSettings(s), 1234],
	["clientSetting", (api, s) => api.clientSetting("k", s), 1234],
	["putClientSetting", (api, s) => api.putClientSetting("k", 1, 0, "o", s), 1234],
	["voice", (api, s) => api.voice(s), 1234],
	["saveVoice", (api, s) => api.saveVoice({} as never, undefined, s), 1234],
	["testVoice", (api, s) => api.testVoice(s), 70_000],
	["createPairing", (api, s) => api.createPairing(s), 1234],
	["revokePairing", (api, s) => api.revokePairing(s), 1234],
	["locales", (api, s) => api.locales(s), 1234],
	["locale", (api, s) => api.locale("en", s), 1234],
	["saveLocale", (api, s) => api.saveLocale("en", { name: "E", messages: {} }, s), 1234],
	["deleteLocale", (api, s) => api.deleteLocale("en", undefined, s), 1234],
	["subagents", (api, s) => api.subagents(undefined, s), 1234],
	["listDirs", (api, s) => api.listDirs(undefined, false, s), 1234],
	["listFiles", (api, s) => api.listFiles("/w", "q", s), 1234],
	["repos", (api, s) => api.repos(["/w"], s), 1234],
	["schedules", (api, s) => api.schedules(undefined, s), 1234],
	["goals", (api, s) => api.goals(undefined, s), 1234],
	["sessionContext", (api, s) => api.sessionContext("s1", s), 1234],
	["instructionPaths", (api, s) => api.instructionPaths("s1", "/w", s), 1234],
	["previewContext", (api, s) => api.previewContext("/w", s), 1234],
	["skills", (api, s) => api.skills("/w", s), 1234],
	["skillSource", (api, s) => api.skillSource("sk", "/w", s), 1234],
	["mcp", (api, s) => api.mcp(s), 1234],
	["commandFamilies", (api, s) => api.commandFamilies("/w", s), 1234],
	["guard", (api, s) => api.guard(s), 1234],
	["acpProfiles", (api, s) => api.acpProfiles(s), 1234],
	["acpLogin", (api, s) => api.acpLogin("l", s), 1234],
	["templates", (api, s) => api.templates("/w", s), 1234],
	["chatMedia", (api, s) => api.chatMedia("s1", undefined, s), 1234],
	["messageImage", (api, s) => api.messageImage("s1", 1, 0, s), 60_000],
	["searchTranscript", (api, s) => api.searchTranscript("s1", "q", undefined, undefined, s), 1234],
	["recentMessages", (api, s) => api.recentMessages("s1", 10, s), 1234],
	["fetchFile", (api, s) => api.fetchFile("s1", "a.bin", s), 60_000],
	["fetchFileChecked", (api, s) => api.fetchFileChecked("s1", "a.bin", s), 60_000],
	["workspaceTree", (api, s) => api.workspaceTree("s1", {}, s), 1234],
	["workspaceFile", (api, s) => api.workspaceFile("s1", "a.txt", s), 1234],
	["workspaceSaveFile", (api, s) => api.workspaceSaveFile("s1", "a.txt", "x", undefined, s), 1234],
	["workspaceDiff", (api, s) => api.workspaceDiff("s1", "a.txt", undefined, s), 1234],
	["workspaceDiffHunk", (api, s) => api.workspaceDiffHunk("s1", "a.txt", "stage", "", undefined, s), 1234],
];

describe("a caller signal keeps the deadline", () => {
	const canFetch = globalThis.fetch;
	test("every signal-taking method still gets a deadline, slow ones get a longer one", async () => {
		const requested: number[] = [];
		const timeoutSpy = spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
			requested.push(ms);
			return new AbortController().signal;
		});
		const anySpy = spyOn(AbortSignal, "any").mockImplementation(() => new AbortController().signal);
		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }));
		const xml = globalThis.XMLHttpRequest;
		globalThis.XMLHttpRequest = undefined as unknown as typeof XMLHttpRequest; // the plain request path
		try {
			const api = new Api({ baseUrl: "http://srv", token: "t" }, undefined, { timeoutMs: 1234 });
			const wrong: string[] = [];
			for (const [name, call, ms] of SIGNAL_METHODS) {
				requested.length = 0;
				anySpy.mockClear();
				const caller = new AbortController();
				await call(api, caller.signal).catch(() => {});
				if (!anySpy.mock.calls.some(([signals]) => (signals as AbortSignal[]).includes(caller.signal))) wrong.push(`${name}: caller signal dropped`);
				if (!requested.includes(ms)) wrong.push(`${name}: asked for ${requested.join(",")} not ${ms}`);
			}
			expect(wrong).toEqual([]);
		} finally {
			timeoutSpy.mockRestore();
			anySpy.mockRestore();
			fetchSpy.mockRestore();
			globalThis.XMLHttpRequest = xml;
			globalThis.fetch = canFetch;
		}
	});

	test("work that takes minutes is not cut off by the default deadline", async () => {
		const requested: number[] = [];
		const timeoutSpy = spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
			requested.push(ms);
			return new AbortController().signal;
		});
		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }));
		try {
			const api = new Api({ baseUrl: "http://srv", token: "t" }, undefined, { timeoutMs: 1234 });
			await api.updateServer();
			await api.importFromStable();
			expect(requested).toEqual([10 * 60_000, 60_000]);
		} finally {
			timeoutSpy.mockRestore();
			fetchSpy.mockRestore();
		}
	});

	test("a silent server no longer hangs a request that carries a signal", async () => {
		const api = new Api({ baseUrl: `http://127.0.0.1:${server.port}`, token: "t" }, undefined, { timeoutMs: 60 });
		const err = await api.skills("/w", new AbortController().signal).catch((e) => e);
		expect(err).toMatchObject({ status: 0, code: "network" });
		expect(await until(() => open === 0)).toBe(true);
	});

	test("the caller's own abort is still an AbortError, not a deadline", async () => {
		const api = new Api({ baseUrl: `http://127.0.0.1:${server.port}`, token: "t" }, undefined, { timeoutMs: 60_000 });
		const ctl = new AbortController();
		const pending = api.skills("/w", ctl.signal).catch((e: Error) => e.name);
		expect(await until(() => open > 0)).toBe(true);
		ctl.abort();
		expect(await pending).toBe("AbortError");
	});

	test("streams (btw, EventSource) stay without a deadline", async () => {
		const requested: number[] = [];
		const timeoutSpy = spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
			requested.push(ms);
			return new AbortController().signal;
		});
		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((_url, init) => new Promise<Response>((_resolve, reject) => {
			init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
		}));
		try {
			const api = new Api({ baseUrl: "http://srv", token: "t" }, undefined, { timeoutMs: 1234 });
			const ctl = new AbortController();
			const pending = api.btw("s1", "why?", {}, ctl.signal).catch((e: Error) => e.name);
			await Promise.resolve();
			expect(requested).toEqual([]);
			ctl.abort();
			expect(await pending).toBe("AbortError");
		} finally {
			timeoutSpy.mockRestore();
			fetchSpy.mockRestore();
		}
	});

	test("transcribe allows the server's 60 s wait for the speech service plus the upload", async () => {
		const { transcribeTimeoutMs } = (await import("../src/lib/api")) as typeof import("../src/lib/api");
		expect(transcribeTimeoutMs(0)).toBe(90_000);
		expect(transcribeTimeoutMs(1024)).toBe(91_000);
		expect(transcribeTimeoutMs(12 * 1024 * 1024)).toBeGreaterThan(150_000);
		expect(transcribeTimeoutMs(1_000 * 1024 * 1024)).toBe(10 * 60_000);
	});

	test("the option is a default deadline for every request, not only those without a signal", () => {
		expect(DEFAULT_REQUEST_TIMEOUT_MS).toBe(15_000);
	});
});

describe("Api.launch manual retry", () => {
	test("an uncertain launch reuses its requestId on a manual retry only", async () => {
		const real = globalThis.fetch;
		const sent: Record<string, unknown>[] = [];
		let reply: () => Response = () => Response.json({ id: "s1" });
		globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
			sent.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
			return reply();
		}) as unknown as typeof fetch;
		const rid = async (call: () => Promise<unknown>, fails: boolean) => {
			const before = sent.length;
			expect(await call().then(() => false, () => true)).toBe(fails);
			return sent[before]!.requestId as string | undefined;
		};
		const status = (s: number) => (reply = () => new Response(JSON.stringify({ error: { code: "e", message: "m" } }), { status: s }));
		const lost = () => (reply = () => { throw new TypeError("socket hang up"); });
		const ok = () => (reply = () => Response.json({ id: "s1" }));
		try {
			const api = new Api({ baseUrl: "http://srv", token: "t" });
			status(502);
			const fork = await rid(() => api.forkSession("s", 0), true);
			expect(typeof fork).toBe("string");
			expect(await rid(() => api.createSession({ cwd: "x" }), true)).toBeUndefined(); // a first send keeps no key and does not clear one
			expect(await rid(() => api.forkSession("s", 0), true)).toBe(fork);
			lost();
			expect(await rid(() => api.forkSession("s", 0), true)).toBe(fork);
			expect(await rid(() => api.forkSession("s", 1), true)).not.toBe(fork); // another position is another intent
			expect(await rid(() => new Api({ baseUrl: "http://other", token: "t" }).forkSession("s", 0), true)).not.toBe(fork);
			ok();
			expect(await rid(() => api.forkSession("s", 0), false)).toBe(fork);
			expect(await rid(() => api.forkSession("s", 0), false)).not.toBe(fork); // a second fork is a new creation
			status(502);
			const created = await rid(() => api.createSession({ cwd: "x" }, true, true), true); // losing snapshot support must not change the retry key
			expect(await rid(() => api.createSession({ cwd: "x" }, true), true)).toBe(created);
			status(400);
			expect(await rid(() => api.createSession({ cwd: "x" }, true), true)).toBe(created); // this rejection ends the uncertain attempt
			ok();
			const next = await rid(() => api.createSession({ cwd: "x" }, true), false);
			expect(next).not.toBe(created);
			expect(await rid(() => api.createSession({ cwd: "x" }, true), false)).not.toBe(next);
		} finally {
			globalThis.fetch = real;
		}
	});
});
