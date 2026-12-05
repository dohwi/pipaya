import { expect, spyOn, test } from "bun:test";
import { Api, isExtensionForbiddenClientPath } from "../src/lib/api";

test("ACP settings and mode use the contract endpoints and bodies", async () => {
	const requests: { url: string; method?: string; body: unknown }[] = [];
	const fetch = spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
		requests.push({ url: String(input), method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
		return Response.json(String(input).endsWith("/acp/mode") ? { ok: true } : {
			profiles: [], agents: [], sessionMode: init?.method === "GET" ? "chat" : "terminal",
		});
	}) as typeof globalThis.fetch);
	try {
		const api = new Api({ baseUrl: "http://example.test", token: "test" });
		expect((await api.acpProfiles()).sessionMode).toBe("chat");
		expect((await api.setAcpSettings("terminal")).sessionMode).toBe("terminal");
		expect(await api.setAcpMode("s / 1", "plan")).toEqual({ ok: true });
		expect(requests).toEqual([
			{ url: "http://example.test/acp/profiles", method: "GET", body: undefined },
			{ url: "http://example.test/acp/settings", method: "PUT", body: { sessionMode: "terminal" } },
			{ url: "http://example.test/sessions/s%20%2F%201/acp/mode", method: "POST", body: { modeId: "plan" } },
		]);
		expect(isExtensionForbiddenClientPath("PUT", "/acp/settings")).toBe(true);
		expect(isExtensionForbiddenClientPath("POST", "/sessions/s1/acp/mode")).toBe(true);
	} finally {
		fetch.mockRestore();
	}
});

test("checking a profile again posts to its check endpoint, closed to extensions", async () => {
	const requests: { url: string; method?: string }[] = [];
	const fetch = spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
		requests.push({ url: String(input), method: init?.method });
		return Response.json({ profiles: [], agents: [], sessionMode: "chat" });
	}) as typeof globalThis.fetch);
	try {
		await new Api({ baseUrl: "http://example.test", token: "test" }).checkAcpProfile("a b");
		expect(requests).toEqual([{ url: "http://example.test/acp/profiles/a%20b/check", method: "POST" }]);
		expect(isExtensionForbiddenClientPath("POST", "/acp/profiles/a/check")).toBe(true);
	} finally {
		fetch.mockRestore();
	}
});
