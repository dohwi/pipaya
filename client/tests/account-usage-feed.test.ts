import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { compileModule } from "svelte/compiler";

/** The real module with its runes compiled (svelte), its imports stubbed: only the feed's logic is under test. */
async function load() {
	const ts = await Bun.file(resolve(import.meta.dir, "../src/lib/account-limit-view.svelte.ts")).text();
	const js = new Bun.Transpiler({ loader: "ts" }).transformSync(ts);
	const compiled = compileModule(js, { generate: "client", filename: "account-limit-view.svelte.js" }).js.code;
	await mkdir(resolve(import.meta.dir, "../node_modules/.cache"), { recursive: true });
	// inside the client so `svelte/internal/client` resolves from node_modules
	const dir = await mkdtemp(join(resolve(import.meta.dir, "../node_modules/.cache"), "usage-feed-"));
	const stubs = `
		export class ApiError extends Error { constructor(status) { super("x"); this.status = status; } }
		export const t = (s) => s;`;
	await writeFile(join(dir, "stubs.mjs"), stubs);
	const code = compiled.replace(/from\s+["']\.\/(api|i18n)["']/g, `from "${join(dir, "stubs.mjs")}"`).replace(/^import\s+(type\s+)?\{[^}]*\}\s+from\s+["']\.\/account-limits["'];?$/m, "");
	await writeFile(join(dir, "feed.mjs"), code);
	const mod = await import(join(dir, "feed.mjs"));
	const stubMod = await import(join(dir, "stubs.mjs"));
	return { mod, ApiError: stubMod.ApiError, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

const row = (profileId: string, used: number) => ({ agent: "claude", profileId, status: "ok", windows: [{ label: "5-hour", usedPercent: used, windowMinutes: 300 }] });

test("UsageFeed: one read at a time, a later ask runs once after it (forced wins), failures keep the last numbers", async () => {
	const { mod, ApiError, cleanup } = await load();
	try {
		const calls: boolean[] = [];
		let answer: () => Promise<unknown[]> = async () => [row("a", 10)];
		const api = { baseUrl: "http://s1", acpUsage: (force: boolean) => { calls.push(force); return answer(); } };
		const feed = mod.usageFeedOf(api);
		expect(mod.usageFeedOf({ ...api })).toBe(feed); // one feed per address
		const first = feed.fetch();
		expect(feed.loading).toBe(true);
		void feed.fetch();
		void feed.fetch(true);
		void feed.fetch();
		await first;
		await feed.fetch();
		await new Promise((r) => setTimeout(r, 0));
		expect(calls).toEqual([false, true, false]);
		expect(feed.readings.get("acp-claude\0a").windows[0].usedPercent).toBe(10);
		expect(feed.loading).toBe(false);
		expect(feed.refreshing).toBe(false);

		answer = async () => { throw new ApiError(404); };
		await feed.fetch();
		expect(feed.problem).toBe("서버 업데이트 필요");
		expect(feed.readings.size).toBe(1); // still the last numbers, never "nothing"
		expect(feed.loading).toBe(false); // not the first read: no spinner over known numbers

		answer = async () => [row("a", 0)];
		await feed.fetch(true);
		expect(feed.problem).toBe("");
		expect(feed.readings.get("acp-claude\0a").windows[0].usedPercent).toBe(0);

		// usageChanged refetches only a server someone already looks at
		const other = { baseUrl: "http://s2", acpUsage: () => { calls.push(true); return Promise.resolve([]); } };
		const before = calls.length;
		mod.usageChanged(other);
		expect(calls.length).toBe(before);
		mod.usageChanged(api);
		await new Promise((r) => setTimeout(r, 0));
		expect(calls.length).toBe(before + 1);
	} finally {
		await cleanup();
	}
});

test("a queued manual refresh waits for its own result, not the previous cached response", async () => {
	const { mod, cleanup } = await load();
	try {
		let finish!: (rows: unknown[]) => void;
		const pending = new Promise<unknown[]>(resolve => { finish = resolve; });
		const feed = new mod.UsageFeed({ acpUsage: (force: boolean) => force ? pending : Promise.resolve([row("a", 50)]) });
		void feed.fetch();
		let done = false;
		const retry = feed.fetch(true).then(() => { done = true; });
		await new Promise(r => setTimeout(r, 0));
		expect(done).toBe(false);
		expect(feed.refreshing).toBe(true);
		finish([row("a", 0)]);
		await retry;
		expect(feed.readings.get("acp-claude\0a").windows[0].usedPercent).toBe(0);
	} finally {
		await cleanup();
	}
});

test("UsageFeed pi: its own feed per server, its own route, an old server's 404 is no subscriptions; changes route by id", async () => {
	const { mod, ApiError, cleanup } = await load();
	try {
		const calls: string[] = [];
		let pi: () => Promise<unknown[]> = async () => [{ agent: "anthropic", profileId: "anthropic", status: "ok", windows: [] }];
		const api = {
			baseUrl: "http://s3",
			acpUsage: () => { calls.push("acp"); return Promise.resolve([]); },
			providerUsage: (force: boolean) => { calls.push(force ? "pi!" : "pi"); return pi(); },
		};
		const feed = mod.usageFeedOf(api, "pi");
		expect(feed).not.toBe(mod.usageFeedOf(api));
		await feed.fetch();
		expect([...feed.readings.keys()]).toEqual(["pi-anthropic\0anthropic"]);
		pi = async () => { throw new ApiError(404); };
		await feed.fetch(true);
		expect(feed.readings.size).toBe(0);
		expect(feed.problem).toBe("");
		pi = async () => { throw new ApiError(0); };
		await feed.fetch();
		expect(feed.problem).toBe("서버 연결 확인");
		const before = calls.length;
		mod.usageChanged(api, "pi:anthropic");
		await new Promise((r) => setTimeout(r, 0));
		expect(calls.slice(before)).toEqual(["pi"]);
		mod.usageChanged(api, "claude-1");
		await new Promise((r) => setTimeout(r, 0));
		expect(calls.slice(before)).toEqual(["pi", "acp"]);
	} finally {
		await cleanup();
	}
});
