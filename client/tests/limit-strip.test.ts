import { beforeEach, expect, test } from "bun:test";

const store = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
	getItem: (k: string) => store.get(k) ?? null,
	setItem: (k: string, v: string) => void store.set(k, v),
	removeItem: (k: string) => void store.delete(k),
};

const { accountTiles, activeAccounts, familyLabel, inUseAccounts, parseExtensionLimits, parseLimitAlertAt, parseLimitStripMode, planLabel, limitAlerts, limitTiles, rememberView, sanitizeViewMemory, tileIds, viewMemory } = await import("../src/lib/limit-strip");
type LimitAccount = import("../src/lib/limit-strip").LimitAccount;

const acct = (tile: string, profileId: string, used: number[], extra: Partial<LimitAccount> = {}): LimitAccount => ({
	key: `acp-${tile}\0${profileId}`,
	name: profileId,
	tile,
	source: "acp",
	agent: tile,
	profileId,
	status: "ok",
	windows: used.map((u, i) => ({ label: i ? "Weekly" : "5-hour", usedPercent: u, windowMinutes: i ? 10080 : 300, resetsAt: 1000 + i })),
	...extra,
});

beforeEach(() => store.clear());

test("tiles: one per CLI in first-seen order, the tightest window of every account, hidden ones left out", () => {
	const tiles = limitTiles([acct("codex", "a", [10, 50]), acct("alpha", "b", [0, 0]), acct("codex", "c", [95, 20])]);
	expect(tiles.map((x) => [x.id, x.label, x.remaining, x.tone, x.accounts.length])).toEqual([
		["codex", "Codex", 5, "danger", 2],
		["alpha", "Alpha", 100, "ok", 1],
	]);
	expect(limitTiles([acct("codex", "a", [10])], ["codex"])).toEqual([]);
});

test("account tiles: a meter per account with its own tightest window, keyed by the account; one account is the tile itself", () => {
	const [codex, alpha] = limitTiles([acct("codex", "a", [10, 50]), acct("alpha", "b", [0, 0]), acct("codex", "c", [95, 20]), acct("codex", "d", [], { status: "auth", windows: [] })]);
	const per = accountTiles(codex!);
	expect(per.map((x) => [x.id, x.label, x.remaining, x.tone, x.window ? "w" : "", x.accounts.map((a) => a.profileId)])).toEqual([
		["acp-codex\0a", "Codex", 50, "ok", "w", ["a"]],
		["acp-codex\0c", "Codex", 5, "danger", "w", ["c"]],
		["acp-codex\0d", "Codex", null, "none", "", ["d"]],
	]);
	expect(accountTiles(alpha!)).toEqual([alpha!]);
});

test("account tiles: usable accounts first in the server's order, then the used-up ones, then those without a reading", () => {
	const [codex] = limitTiles([acct("codex", "none", [], { status: "auth", windows: [] }), acct("codex", "out", [10, 100]), acct("codex", "b", [50, 50]), acct("codex", "a", [90, 20])]);
	expect(accountTiles(codex!).map((x) => x.accounts[0]!.profileId)).toEqual(["b", "a", "out", "none"]);
});

test("account tiles: the account in use leads its CLI's usable ones; a used-up one in use still sinks", () => {
	const [codex] = limitTiles([acct("codex", "a", [10, 20]), acct("codex", "out", [10, 100]), acct("codex", "b", [50, 50])]);
	const ids = (active: string[]) => accountTiles(codex!, new Set(active)).map((x) => x.accounts[0]!.profileId);
	expect(ids(["acp-codex\0b"])).toEqual(["b", "a", "out"]);
	expect(ids(["acp-codex\0out"])).toEqual(["a", "b", "out"]);
	expect(ids([])).toEqual(["a", "b", "out"]);
});

test("active accounts: per CLI the open chat's account, else the latest open chat's; closed and API chats do not count", () => {
	const s = (id: string, provider: string, model: string, updatedAt: number, closed = false) => ({ id, provider, model, updatedAt, closed });
	const sessions = [
		s("1", "acp-claude", "p1/opus", 300),
		s("2", "acp-claude", "p2", 100),
		s("3", "acp-claude", "p3/sonnet", 900, true),
		s("4", "acp-codex", "x1/gpt-5", 50),
		s("5", "acp-codex", "x2", 80),
		s("6", "anthropic", "claude-opus", 999),
		s("7", "acp-agy", "", 999),
	];
	expect([...activeAccounts(sessions, "2")].sort()).toEqual(["acp-claude\0p2", "acp-codex\0x2"]);
	expect([...activeAccounts(sessions, null)].sort()).toEqual(["acp-claude\0p1", "acp-codex\0x2"]);
	expect([...activeAccounts([], "1")]).toEqual([]);
});

test("tiles: an account without numbers is a tile with no value, never 0%", () => {
	const [tile] = limitTiles([acct("alpha", "a", [], { status: "error" })]);
	expect(tile!.remaining).toBeNull();
	expect(tile!.tone).toBe("none");
});

test("tiles: an extension source keeps its own label", () => {
	const ext = acct("ext:example.relay\0Relay · Alpha", "x", [70], { source: "example.relay", provider: "Relay · Alpha", key: "ext:example.relay\0x" });
	expect(limitTiles([ext])[0]!.label).toBe("Relay · Alpha");
	// a CLI tile takes the server's name for it, else its id capitalised
	expect(limitTiles([acct("alpha", "a", [1])], [], new Map([["acp-alpha", "Alpha CLI"]]))[0]!.label).toBe("Alpha CLI");
	expect(tileIds([ext, acct("alpha", "a", [1])])).toEqual([{ id: "ext:example.relay\0Relay · Alpha", label: "Relay · Alpha" }, { id: "alpha", label: "Alpha" }]);
	// an extension naming its provider like a CLI still gets its own tile, apart from the CLI's
	const spoof = parseExtensionLimits("example.relay", [{ id: "s", provider: "alpha", windows: [{ label: "5-hour", usedPercent: 99 }] }]);
	expect(limitTiles([acct("alpha", "a", [10]), ...spoof]).map((x) => [x.label, x.remaining])).toEqual([["Alpha", 90], ["alpha", 1]]);
});

test("an extension marks its account in use: only a literal true counts, and it leads its tile next to the CLIs' own", () => {
	const raw = [
		{ id: "a", provider: "P", inUse: false, windows: [{ label: "5-hour", usedPercent: 10 }] },
		{ id: "b", provider: "P", inUse: true, windows: [{ label: "5-hour", usedPercent: 50 }] },
		{ id: "c", provider: "P", inUse: "yes", windows: [{ label: "5-hour", usedPercent: 20 }] },
		{ id: "d", provider: "P", inUse: 1, windows: [{ label: "5-hour", usedPercent: 30 }] },
		{ id: "e", provider: "P", windows: [{ label: "5-hour", usedPercent: 40 }] },
	];
	const ext = parseExtensionLimits("example.relay", raw);
	expect(ext.map((a) => a.inUse === true)).toEqual([false, true, false, false, false]);
	expect(ext.filter((a) => "inUse" in a).map((a) => a.profileId)).toEqual(["b"]);
	const cli = new Set(["acp-claude\0p1"]);
	const active = inUseAccounts(cli, ext);
	expect([...active].sort()).toEqual(["acp-claude\0p1", "ext:example.relay\0b"]);
	expect([...inUseAccounts(new Set(), [])]).toEqual([]);
	// the marked one comes first; the rest keep the order the extension gave
	const [tile] = limitTiles(ext);
	expect(accountTiles(tile!, active).map((x) => x.id)).toEqual(["ext:example.relay\0b", "ext:example.relay\0a", "ext:example.relay\0c", "ext:example.relay\0d", "ext:example.relay\0e"]);
	// a used-up account stays behind the usable ones even when marked in use
	const spent = parseExtensionLimits("example.relay", [{ id: "x", provider: "P", windows: [{ label: "5-hour", usedPercent: 10 }] }, { id: "y", provider: "P", inUse: true, windows: [{ label: "5-hour", usedPercent: 100 }] }]);
	expect(accountTiles(limitTiles(spent)[0]!, inUseAccounts(new Set(), spent)).map((x) => x.id)).toEqual(["ext:example.relay\0x", "ext:example.relay\0y"]);
});

test("alerts: once per window until it fills up again, never when off", () => {
	const seen = new Map<string, number | null>();
	const low = [acct("alpha", "a", [95])];
	expect(limitAlerts(low, 0, seen)).toEqual([]);
	expect(limitAlerts(low, 10, seen)).toEqual([]); // first reading of the account: already low is old news
	expect(limitAlerts(low, 10, seen)).toEqual([]);
	expect(limitAlerts([acct("alpha", "b", [10])], 10, seen)).toEqual([]); // a new account too
	expect(limitAlerts([acct("alpha", "b", [92])], 10, seen).map((x) => x.remaining)).toEqual([8]); // crosses later: warns
	expect(limitAlerts([acct("alpha", "a", [50])], 10, seen)).toEqual([]);
	expect(limitAlerts(low, 10, seen).map((x) => x.remaining)).toEqual([5]);
	expect(limitAlerts(low, 10, seen)).toEqual([]); // same window, same reset
	const jitter = [acct("alpha", "a", [95])];
	jitter[0]!.windows[0]!.resetsAt = 1000 + 30_000;
	expect(limitAlerts(jitter, 10, seen)).toEqual([]); // the reset read a few seconds apart is the same window
	// a new window (new reset time) that is low again warns again
	const next = [acct("alpha", "a", [96])];
	next[0]!.windows[0]!.resetsAt = 1000 + 5 * 3600_000;
	expect(limitAlerts(next, 10, seen).length).toBe(1);
	// back up (with margin) clears it; low again later warns again
	expect(limitAlerts([acct("alpha", "a", [50])], 10, seen)).toEqual([]);
	expect(limitAlerts([acct("alpha", "a", [95])], 10, seen).length).toBe(1);
});

test("alerts: an extension's readings never raise the app's toast", () => {
	const seen = new Map<string, number | null>();
	const ext = (used: number) => parseExtensionLimits("example.relay", [{ id: "s", provider: "P", windows: [{ label: "5-hour", usedPercent: used, resetsAt: Date.now() + used * 3600_000 }] }]);
	limitAlerts(ext(10), 10, seen);
	expect(limitAlerts(ext(95), 10, seen)).toEqual([]);
	expect(limitAlerts(ext(99), 10, seen)).toEqual([]);
});

test("alerts: hovering right at the line does not re-arm (5-point margin)", () => {
	const seen = new Map<string, number | null>();
	limitAlerts([acct("alpha", "a", [50])], 10, seen);
	expect(limitAlerts([acct("alpha", "a", [91])], 10, seen).length).toBe(1);
	expect(limitAlerts([acct("alpha", "a", [88])], 10, seen)).toEqual([]); // 12% left: above the line, within the margin
	expect(limitAlerts([acct("alpha", "a", [91])], 10, seen)).toEqual([]);
});

test("prefs parse falsy and junk values to the defaults", () => {
	expect(parseLimitStripMode(undefined)).toBe("auto");
	expect(parseLimitStripMode("off")).toBe("off");
	expect(parseLimitStripMode(false)).toBe("auto");
	expect(parseLimitAlertAt(0)).toBe(0);
	expect(parseLimitAlertAt(null)).toBe(10);
	expect(parseLimitAlertAt("20")).toBe(10);
	expect(parseLimitAlertAt(30)).toBe(30);
});

test("view memory: per server, sanitized, bounded, the latest server kept last", () => {
	expect(viewMemory("s1")).toEqual({ strip: 0, sheet: 0, open: [] });
	rememberView("s1", { strip: 120.6 });
	rememberView("s1", { sheet: 40 });
	expect(viewMemory("s1")).toEqual({ strip: 121, sheet: 40, open: [] });
	expect(viewMemory("s2").open).toEqual([]);
	expect(sanitizeViewMemory({ a: { strip: -5, sheet: NaN, open: [1, "x", "y".repeat(300)] }, b: null, c: "z" })).toEqual({ a: { strip: 0, sheet: 0, open: ["x"] } });
	expect(sanitizeViewMemory([1, 2])).toEqual({});
	for (let i = 0; i < 30; i++) rememberView(`srv${i}`, { sheet: i });
	const all = sanitizeViewMemory(JSON.parse(store.get("pipaya.limits.view")!));
	expect(Object.keys(all).length).toBe(20);
	expect(all.srv29!.sheet).toBe(29);
	expect(all.s1).toBeUndefined();
});

test("family label: CLI for the app's own, the shared tile prefix for an extension, else its name, else its id", () => {
	expect(familyLabel("acp", ["Claude", "Codex"])).toBe("CLI");
	expect(familyLabel("example.relay", ["Relay · Alpha", "Relay · Beta"], "Relay Feed")).toBe("Relay");
	expect(familyLabel("x.relay", ["Relay · Alpha", "Other · Beta"], "Relay")).toBe("Relay");
	expect(familyLabel("x.relay", ["Alpha"], "  ")).toBe("x.relay");
	expect(familyLabel("x.relay", ["Alpha"])).toBe("x.relay");
	expect(familyLabel("x.relay", [], "Relay")).toBe("Relay");
});

test("pi SDK subscriptions: their own tiles named by the provider, under one PI SDK family, and they warn like the CLIs", async () => {
	const { piAccounts } = await import("../src/lib/limit-strip");
	const readings = new Map([
		["pi-anthropic\0anthropic", { profileId: "anthropic", agent: "anthropic", label: "me@example.com", provider: "Anthropic", status: "ok" as const, windows: [{ label: "5-hour", usedPercent: 80, windowMinutes: 300 }] }],
		["pi-openai-codex\0openai-codex", { profileId: "openai-codex", agent: "openai-codex", label: "", provider: "", status: "error" as const, windows: [] }],
	]);
	const accounts = piAccounts(readings);
	expect(accounts.map((a) => [a.key, a.tile, a.name, a.provider, a.source])).toEqual([
		["pi-anthropic\0anthropic", "pi:anthropic", "me@example.com", "Anthropic", "pi"],
		// no name from the server: the provider id, never an empty label
		["pi-openai-codex\0openai-codex", "pi:openai-codex", "openai-codex", "openai-codex", "pi"],
	]);
	// a CLI with the same maker keeps its own tile
	const cli = acct("claude", "p1", [10]);
	const tiles = limitTiles([cli, ...accounts]);
	expect(tiles.map((t) => [t.id, t.label])).toEqual([["claude", "Claude"], ["pi:anthropic", "Anthropic"], ["pi:openai-codex", "openai-codex"]]);
	expect(tiles[1]!.remaining).toBe(20);
	expect(familyLabel("pi", ["Anthropic", "OpenAI Codex"])).toBe("PI SDK");
	const seen = new Map<string, number | null>();
	expect(limitAlerts(accounts, 30, seen)).toEqual([]); // first reading
	const lower = piAccounts(new Map([["pi-anthropic\0anthropic", { ...readings.get("pi-anthropic\0anthropic")!, windows: [{ label: "5-hour", usedPercent: 95, windowMinutes: 300 }] }]]));
	expect(limitAlerts(lower, 30, new Map([...seen])).length).toBe(0); // already under the line at first sight
	const fresh = new Map<string, number | null>();
	limitAlerts(piAccounts(new Map([["pi-anthropic\0anthropic", { ...readings.get("pi-anthropic\0anthropic")!, windows: [{ label: "5-hour", usedPercent: 50, windowMinutes: 300 }] }]])), 30, fresh);
	expect(limitAlerts(lower, 30, fresh).map((x) => x.remaining)).toEqual([5]);
});

test("extension amounts: kept when sound, upper-cased; a bad one is dropped, never the window", async () => {
	const { parseAmount } = await import("../src/lib/limit-strip");
	expect(parseAmount({ used: 18.75, limit: 150, currency: "usd", extra: 1 })).toEqual({ used: 18.75, limit: 150, currency: "USD" });
	expect(parseAmount({ used: 0, limit: 1 })).toEqual({ used: 0, limit: 1 });
	for (const bad of [null, 0, "1/2", [], { used: -1, limit: 1 }, { used: 1, limit: 0 }, { used: 1, limit: Number.POSITIVE_INFINITY }, { used: "1", limit: 2 }, { used: 1, limit: 2, currency: "dollars" }, { used: 1, limit: 2, currency: 5 }, { used: Number.NaN, limit: 2 }]) {
		expect(parseAmount(bad)).toBeUndefined();
	}
	const [a] = parseExtensionLimits("example.relay", [{ id: "m", provider: "Mistral", windows: [
		{ label: "Monthly", usedPercent: 12.5, amount: { used: 18.75, limit: 150, currency: "USD" } },
		{ label: "API monthly", usedPercent: 98, amount: { used: "x", limit: 15 } },
	] }]);
	expect(a!.windows.map((w) => [w.label, w.amount])).toEqual([["Monthly", { used: 18.75, limit: 150, currency: "USD" }], ["API monthly", undefined]]);
	expect("amount" in a!.windows[1]!).toBe(false);
});

test("plan names are optional, bounded for extensions and preserve branding", () => {
	const plans = ["  pro_200 ", "AI Ultra", " ", 42, "x".repeat(80)];
	const accounts = parseExtensionLimits("example.relay", plans.map((plan, i) => ({ id: String(i), provider: "P", plan })));
	expect(accounts.map((a) => planLabel(a.plan))).toEqual(["Pro 200", "AI Ultra", "", "", "X" + "x".repeat(39)]);
	expect(planLabel("unknown")).toBe("");
	expect(planLabel("max")).toBe("Max");
});

test("valid short extension ids never inherit built-in families, labels or alerts", () => {
	for (const id of ["pi", "acp"]) {
		const seen = new Map<string, number | null>();
		const sample = (usedPercent: number) => parseExtensionLimits(id, [{ id: "one", provider: "Third party", windows: [{ label: "5-hour", usedPercent }] }]);
		const account = sample(25)[0]!;
		expect(account.source).toBe(`ext:${id}`);
		expect(familyLabel(account.source, ["Third party"], "App")).toBe("App");
		expect(familyLabel(account.source, [])).toBe(id);
		limitAlerts(sample(25), 10, seen);
		expect(limitAlerts(sample(99), 10, seen)).toEqual([]);
	}
});
