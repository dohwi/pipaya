import { describe, expect, test } from "bun:test";
import { createAssistantMessageEventStream, type Credential, type MutableModels, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import {
	observeModels,
	observeOptions,
	parseAnthropicHeaders,
	parseAnthropicUsage,
	parseCodexHeaders,
	parseCodexRateLimitEvent,
	parseCodexUsage,
	ProviderLimits,
	type ProviderLimitsDeps,
} from "../src/provider-limits.ts";

const NOW = 1_800_000_000_000;
const anthropic = { provider: "anthropic", baseUrl: "https://api.anthropic.com" };
const codex = { provider: "openai-codex", baseUrl: "https://chatgpt.com/backend-api" };
const oauth = (extra: object = {}): Credential => ({ type: "oauth", access: "tok", refresh: "r", expires: NOW + 3600_000, ...extra }) as Credential;

describe("parsers", () => {
	test("Anthropic headers: utilization fraction to percent, reset epoch seconds to ms, junk skipped", () => {
		const w = parseAnthropicHeaders({
			"Anthropic-Ratelimit-Unified-5h-Utilization": "0.25",
			"anthropic-ratelimit-unified-5h-reset": "1800003600",
			"anthropic-ratelimit-unified-7d-utilization": "0",
			"anthropic-ratelimit-unified-7d_opus-utilization": "nope",
			"anthropic-ratelimit-unified-7d_sonnet-utilization": "-1",
			"anthropic-ratelimit-unified-status": "allowed",
		});
		expect(w).toEqual([
			{ id: "five_hour", label: "5-hour", usedPercent: 25, windowMinutes: 300, resetsAt: 1_800_003_600_000 },
			// an explicit 0 is a reading (fully left), never dropped as falsy
			{ id: "seven_day", label: "Weekly", usedPercent: 0, windowMinutes: 10_080, resetsAt: null },
		]);
		expect(parseAnthropicHeaders({})).toEqual([]);
		expect(parseAnthropicHeaders({ "anthropic-ratelimit-unified-5h-utilization": "42" })[0]!.usedPercent).toBe(42);
	});

	test("Codex headers: plan windows with reset-after, a feature's own limit on the bare headers is ignored", () => {
		const r = parseCodexHeaders({
			"x-codex-primary-used-percent": "12.5",
			"x-codex-primary-window-minutes": "300",
			"x-codex-primary-reset-after-seconds": "600",
			"x-codex-secondary-used-percent": "0",
			"x-codex-secondary-window-minutes": "10080",
			"x-codex-secondary-reset-at": "1800100000",
			"x-codex-plan-type": "Pro",
		}, NOW);
		expect(r.plan).toBe("pro");
		expect(r.windows).toEqual([
			{ id: "primary", label: "5-hour", usedPercent: 12.5, windowMinutes: 300, resetsAt: NOW + 600_000 },
			{ id: "secondary", label: "Weekly", usedPercent: 0, windowMinutes: 10_080, resetsAt: 1_800_100_000_000 },
		]);
		expect(parseCodexHeaders({ "x-codex-active-limit": "codex_imagegen", "x-codex-primary-used-percent": "80", "x-codex-primary-window-minutes": "1440" }).windows).toEqual([]);
		// a disabled slot (0 minutes) is no window
		expect(parseCodexHeaders({ "x-codex-primary-used-percent": "0", "x-codex-primary-window-minutes": "0" }).windows).toEqual([]);
		expect(parseCodexHeaders({}).windows).toEqual([]);
	});

	test("Codex usage endpoint: plan windows, extra metered limits grouped, null rate_limit is unavailable", () => {
		const r = parseCodexUsage({
			plan_type: "plus",
			rate_limit: {
				primary_window: { used_percent: 40, limit_window_seconds: 18_000, reset_after_seconds: 60 },
				secondary_window: { used_percent: 5, limit_window_seconds: 604_800, reset_at: 1_800_500_000 },
			},
			additional_rate_limits: [{ limit_name: "GPT-5 Codex Spark", metered_feature: "codex_spark", rate_limit: { primary_window: { used_percent: 1, limit_window_seconds: 18_000 } } }, { limit_name: "x" }],
		}, NOW);
		expect(r.status).toBe("ok");
		expect(r.plan).toBe("plus");
		expect(r.windows.map((w) => [w.id, w.label, w.group, w.usedPercent, w.resetsAt])).toEqual([
			["primary", "5-hour", undefined, 40, NOW + 60_000],
			["secondary", "Weekly", undefined, 5, 1_800_500_000_000],
			["codex-spark:primary", "5-hour", "GPT-5 Codex Spark", 1, null],
		]);
		expect(parseCodexUsage({ rate_limit: null }).status).toBe("unavailable");
		expect(parseCodexUsage("junk").status).toBe("unavailable");
	});

	test("Codex rate-limit stream event; other events are not readings", () => {
		const e = parseCodexRateLimitEvent({ type: "codex.rate_limits", plan_type: "pro", rate_limits: { primary: { used_percent: 3, window_minutes: 300, reset_after_seconds: 10 } } }, NOW);
		expect(e?.windows).toEqual([{ id: "primary", label: "5-hour", usedPercent: 3, windowMinutes: 300, resetsAt: NOW + 10_000 }]);
		expect(parseCodexRateLimitEvent({ type: "response.output_text.delta", delta: "hi" })).toBeUndefined();
		expect(parseCodexRateLimitEvent(null)).toBeUndefined();
	});

	test("Anthropic usage endpoint: utilization already in percent; null windows skipped", () => {
		const r = parseAnthropicUsage({ five_hour: { utilization: 61, resets_at: "2027-01-15T10:00:00Z" }, seven_day: { utilization: 0, resets_at: null }, seven_day_opus: null });
		expect(r.status).toBe("ok");
		expect(r.windows.map((w) => [w.id, w.usedPercent, w.resetsAt])).toEqual([["five_hour", 61, Date.parse("2027-01-15T10:00:00Z")], ["seven_day", 0, null]]);
		expect(parseAnthropicUsage({}).status).toBe("unavailable");
	});
});

function limits(over: Partial<ProviderLimitsDeps> & { creds?: Record<string, Credential | undefined>; token?: string | (() => never); baseUrls?: Record<string, string> } = {}) {
	let now = NOW;
	const calls: { url: string; headers: Record<string, string> }[] = [];
	const creds = over.creds ?? { anthropic: oauth(), "openai-codex": oauth({ accountId: "acc-1" }) };
	const baseUrls = over.baseUrls ?? { anthropic: anthropic.baseUrl, "openai-codex": codex.baseUrl };
	let answer: (url: string) => Response | Promise<Response> = (url) =>
		Response.json(url.includes("anthropic") ? { five_hour: { utilization: 10 } } : { rate_limit: { primary_window: { used_percent: 20, limit_window_seconds: 18_000 } } });
	const deps: ProviderLimitsDeps = {
		models: () => ({
			getProviders: () => Object.entries(baseUrls).map(([id, baseUrl]) => ({ id, name: id === "anthropic" ? "Anthropic" : "OpenAI Codex", baseUrl, auth: { oauth: {} } })) as never,
			getAuth: (async () => {
				if (typeof over.token === "function") over.token();
				return { auth: { apiKey: over.token ?? "fresh-token" } };
			}) as never,
		}),
		credential: async (id) => creds[id],
		fetch: (async (url: string, init: RequestInit) => {
			calls.push({ url, headers: init.headers as Record<string, string> });
			return answer(url);
		}) as unknown as typeof fetch,
		now: () => now,
		afterUseMs: 5,
		...over,
	};
	const pl = new ProviderLimits(deps);
	return { pl, calls, tick: (ms: number) => { now += ms; }, setAnswer: (f: typeof answer) => { answer = f; } };
}

describe("ProviderLimits", () => {
	test("reads the usage endpoint with the registry's token and the account id; caches; force has a floor", async () => {
		const { pl, calls, tick } = limits();
		const a = await pl.read("anthropic");
		expect(a.status).toBe("ok");
		expect(a.windows[0]!.usedPercent).toBe(10);
		expect(calls[0]!.url).toBe("https://api.anthropic.com/api/oauth/usage");
		expect(calls[0]!.headers.authorization).toBe("Bearer fresh-token");
		expect(calls[0]!.headers["anthropic-beta"]).toBe("oauth-2025-04-20");
		const c = await pl.read("openai-codex");
		expect(c.windows[0]!.label).toBe("5-hour");
		expect(calls[1]!.url).toBe("https://chatgpt.com/backend-api/wham/usage");
		expect(calls[1]!.headers["chatgpt-account-id"]).toBe("acc-1");
		await pl.read("anthropic");
		await pl.read("anthropic", true); // within the force floor
		expect(calls.length).toBe(2);
		tick(11_000);
		await pl.read("anthropic", true);
		expect(calls.length).toBe(3);
	});

	test("a chat reading wins over a pending usage response, including an error at the same clock tick", async () => {
		for (const status of [200, 500]) {
			const { pl, setAnswer } = limits();
			const events: string[] = [];
			pl.listen(id => events.push(id));
			setAnswer(() => {
				pl.observeHeaders(anthropic, { "anthropic-ratelimit-unified-5h-utilization": "0.6" });
				return Response.json({ five_hour: { utilization: 10 } }, { status });
			});
			const result = await pl.read("anthropic");
			expect(result.windows[0]?.usedPercent).toBe(60);
			expect(pl.cached("anthropic")).toBe(result);
			expect(events).toEqual(["anthropic"]);
		}
	});

	test("a newer chat window wins without dropping endpoint-only windows on first load or refresh", async () => {
		const { pl, setAnswer, tick } = limits();
		for (const weekly of [75, 0]) {
			setAnswer(() => {
				pl.observeHeaders(anthropic, { "anthropic-ratelimit-unified-5h-utilization": "0.6" });
				return Response.json({ five_hour: { utilization: 10 }, seven_day: { utilization: weekly } });
			});
			const result = await pl.read("anthropic", true);
			expect(result.windows.map(w => [w.id, w.usedPercent])).toEqual([["five_hour", 60], ["seven_day", weekly]]);
			expect(pl.cached("anthropic")).toBe(result);
			tick(11_000);
		}
	});

	test("concurrent reads share one request", async () => {
		const { pl, calls } = limits();
		const [x, y] = await Promise.all([pl.read("anthropic"), pl.read("anthropic")]);
		expect(x).toBe(y);
		expect(calls.length).toBe(1);
	});

	test("401 is auth, 500 and network errors are error, without the token in the text; errors retry sooner", async () => {
		const { pl, setAnswer, tick, calls } = limits();
		setAnswer(() => new Response("no", { status: 401 }));
		expect((await pl.read("anthropic")).status).toBe("auth");
		tick(31_000);
		setAnswer(() => { throw new Error("connect failed Bearer fresh-token-abcdefgh"); });
		const e = await pl.read("anthropic");
		expect(e.status).toBe("error");
		expect(e.error).not.toContain("fresh-token");
		tick(31_000);
		setAnswer(() => new Response("{", { status: 200 }));
		expect((await pl.read("anthropic")).error).toBe("invalid response");
		expect(calls.length).toBe(3);
	});

	test("no OAuth login (API key or none) or a failed token refresh is auth, nothing is sent", async () => {
		const { pl, calls } = limits({ creds: { anthropic: { type: "api_key", key: "k" } as Credential } });
		expect((await pl.read("anthropic")).status).toBe("auth");
		expect((await pl.signedIn()).map((p) => p.id)).toEqual([]);
		const r = limits({ token: () => { throw new Error("refresh failed"); } });
		expect((await r.pl.read("anthropic")).status).toBe("auth");
		expect(calls.length + r.calls.length).toBe(0);
	});

	test("only official hosts are listed and observed: a proxy that took the provider id is not", async () => {
		const { pl, calls } = limits({ baseUrls: { anthropic: "https://my-proxy.example/v1", "openai-codex": codex.baseUrl } });
		expect((await pl.signedIn()).map((p) => p.id)).toEqual(["openai-codex"]);
		pl.observeHeaders({ provider: "anthropic", baseUrl: "https://my-proxy.example/v1" }, { "anthropic-ratelimit-unified-5h-utilization": "0.5" });
		expect(pl.cached("anthropic")).toBeUndefined();
		pl.observeHeaders({ provider: "openai", baseUrl: "https://api.openai.com/v1" }, { "x-codex-primary-used-percent": "5" });
		expect(pl.cached("openai")).toBeUndefined();
		expect(calls.length).toBe(0);
		// asked directly (a background re-read after the id was taken over): still nothing sent
		expect((await pl.read("anthropic")).status).toBe("unavailable");
		expect(calls.length).toBe(0);
	});

	test("response headers update the reading and tell listeners only on change; a later header-only window keeps the others", async () => {
		const { pl, tick } = limits();
		const heard: string[] = [];
		pl.listen((id) => heard.push(id));
		pl.observeHeaders(anthropic, { "anthropic-ratelimit-unified-5h-utilization": "0.1", "anthropic-ratelimit-unified-7d-utilization": "0.3" });
		pl.observeHeaders(anthropic, { "anthropic-ratelimit-unified-5h-utilization": "0.1", "anthropic-ratelimit-unified-7d-utilization": "0.3" });
		expect(heard).toEqual(["anthropic"]);
		tick(1000);
		pl.observeHeaders(anthropic, { "anthropic-ratelimit-unified-5h-utilization": "0.2" });
		expect(heard).toEqual(["anthropic", "anthropic"]);
		expect(pl.cached("anthropic")!.windows.map((w) => [w.id, w.usedPercent])).toEqual([["five_hour", 20], ["seven_day", 30]]);
		// fresh from headers: a read within the TTL asks nothing
		const r = await pl.read("anthropic");
		expect(r.checkedAt).toBe(NOW + 1000);
	});

	test("a response without limits (Codex WebSocket) asks the endpoint shortly after, once, only with interest and OAuth", async () => {
		const { pl, calls } = limits();
		pl.observeHeaders(codex, {});
		await Bun.sleep(20);
		expect(calls.length).toBe(0); // nobody looks at limits
		pl.noteInterest();
		pl.observeHeaders(codex, {});
		pl.observeEvent(codex, { type: "response.created" });
		await Bun.sleep(30);
		expect(calls.length).toBe(1);
		const api = limits({ creds: { "openai-codex": { type: "api_key", key: "k" } as Credential } });
		api.pl.noteInterest();
		api.pl.observeHeaders(codex, {});
		await Bun.sleep(30);
		expect(api.calls.length).toBe(0);
		pl.stop();
	});

	test("forget drops the old login's numbers and says so; stop ends background work", async () => {
		const { pl } = limits();
		const heard: string[] = [];
		pl.listen((id) => heard.push(id));
		await pl.read("anthropic");
		pl.forget("anthropic");
		expect(pl.cached("anthropic")).toBeUndefined();
		pl.forget("anthropic"); // nothing left: silent
		expect(heard).toEqual(["anthropic", "anthropic"]);
		pl.stop();
		pl.observeHeaders(anthropic, { "anthropic-ratelimit-unified-5h-utilization": "0.5" });
		expect(pl.cached("anthropic")).toBeUndefined();
	});

	test("a listener that throws never breaks a reading", async () => {
		const { pl } = limits();
		pl.listen(() => { throw new Error("boom"); });
		pl.observeHeaders(anthropic, { "anthropic-ratelimit-unified-5h-utilization": "0.5" });
		expect(pl.cached("anthropic")!.windows[0]!.usedPercent).toBe(50);
	});
});

describe("observing chat requests", () => {
	test("observeOptions passes headers and events to the observer and on to the caller's hooks; a throwing observer is ignored", async () => {
		const seen: string[] = [];
		const opts = observeOptions<SimpleStreamOptions>({ onResponse: () => { seen.push("caller-response"); }, onProviderStreamEvent: () => { seen.push("caller-event"); } }, () => ({
			observeHeaders: () => { seen.push("headers"); throw new Error("x"); },
			observeEvent: () => { seen.push("event"); },
		}));
		await opts.onResponse!({ status: 200, headers: {} }, {} as never);
		await opts.onProviderStreamEvent!({}, {} as never);
		expect(seen).toEqual(["headers", "caller-response", "event", "caller-event"]);
		const bare = observeOptions<SimpleStreamOptions>(undefined, () => undefined);
		await bare.onResponse!({ status: 200, headers: {} }, {} as never);
	});

	test("observeModels hooks only the limit providers' requests and leaves everything else alone", async () => {
		const got: (object | undefined)[] = [];
		const stream = () => { const s = createAssistantMessageEventStream(); s.end({ role: "assistant" } as never); return s; };
		const base = {
			marker: 1,
			getModel(this: { marker: number }) { return this.marker; },
			streamSimple: (_m: unknown, _c: unknown, o?: object) => { got.push(o); return stream(); },
			stream: (_m: unknown, _c: unknown, o?: object) => { got.push(o); return stream(); },
		} as unknown as MutableModels;
		const heard: string[] = [];
		const models = observeModels(base, () => ({ observeHeaders: (m) => { heard.push(m.provider); }, observeEvent: () => {} }));
		expect(models.getModel("x", "y")).toBe(1 as never); // `this` stays the target
		expect(models.getModel).toBe(models.getModel);
		const mine = { onResponse: () => {} };
		await models.completeSimple({ provider: "openrouter" } as never, {} as never, mine);
		expect(got[0]).toBe(mine);
		await models.completeSimple({ provider: "anthropic", baseUrl: anthropic.baseUrl } as never, {} as never);
		await (got[1] as { onResponse: (r: object, m: object) => void }).onResponse({ status: 200, headers: {} }, anthropic);
		await models.complete({ provider: "openai-codex" } as never, {} as never);
		expect(typeof (got[2] as { onProviderStreamEvent?: unknown }).onProviderStreamEvent).toBe("function");
		expect(heard).toEqual(["anthropic"]);
	});
});
