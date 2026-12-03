import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpProfiles } from "../src/acp/profiles.ts";
import { AcpTools, cleanEnv } from "../src/acp/tools.ts";

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "pipaya-acp-tools-")); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A release server for the Antigravity download: manifest + payload. */
function release(payload: Uint8Array, sha512 = createHash("sha512").update(payload).digest("hex")) {
	const calls: string[] = [];
	const fetcher = (async (url: string | URL) => {
		calls.push(String(url));
		if (String(url).includes("/manifests/")) return Response.json({ version: "9.9.9", url: "https://example.com/cli_linux_x64", sha512 });
		return new Response(payload);
	}) as typeof fetch;
	return { fetcher, calls };
}

describe("AcpTools", () => {
	test.skipIf(process.platform === "win32")("downloads Antigravity from its release manifest and checks the SHA-512", async () => {
		const body = new TextEncoder().encode("#!/bin/sh\necho agy\n");
		const { fetcher, calls } = release(body);
		const tools = new AcpTools(join(dir, "ok"), { fetch: fetcher });
		expect(tools.installed("agy")).toBe(false);
		await tools.install("agy");
		expect(tools.installed("agy")).toBe(true);
		expect(readFileSync(tools.agyBinary()!, "utf8")).toContain("echo agy");
		expect(calls[0]).toMatch(/\/manifests\/linux_(amd64|arm64)(_musl)?\.json$|\/manifests\/darwin_/);
		expect(existsSync(join(dir, "ok", "staging"))).toBe(false);
	});

	test("a payload that does not match its checksum is refused and nothing is installed", async () => {
		const { fetcher } = release(new TextEncoder().encode("evil"), "0".repeat(128));
		const tools = new AcpTools(join(dir, "bad"), { fetch: fetcher });
		await expect(tools.install("agy")).rejects.toThrow(/checksum/);
		expect(tools.installed("agy")).toBe(false);
		expect(tools.error("agy")).toMatch(/checksum/);
		expect(tools.installing("agy")).toBe(false);
	});

	test("concurrent installs of one agent share a single run", async () => {
		let manifests = 0;
		const body = new TextEncoder().encode("x");
		const sha512 = createHash("sha512").update(body).digest("hex");
		const fetcher = (async (url: string | URL) => {
			if (String(url).includes("/manifests/")) { manifests++; await Bun.sleep(30); return Response.json({ url: "https://example.com/a", sha512 }); }
			return new Response(body);
		}) as typeof fetch;
		const tools = new AcpTools(join(dir, "once"), { fetch: fetcher });
		const a = tools.install("agy");
		expect(tools.installing("agy")).toBe(true);
		await Promise.all([a, tools.install("agy")]);
		expect(manifests).toBe(1);
	});

	test("a manifest that is not an https download is refused", async () => {
		const fetcher = (async () => Response.json({ url: "http://example.com/a", sha512: "00" })) as unknown as typeof fetch;
		await expect(new AcpTools(join(dir, "http"), { fetch: fetcher }).install("agy")).rejects.toThrow(/malformed/);
	});

	test("JS adapters run on the server's own Bun, and nothing they start inherits BUN_BE_BUN", async () => {
		const tools = new AcpTools(join(dir, "runner"), { bunPath: process.execPath });
		const r = tools.runner();
		expect(r.env).toEqual({ BUN_BE_BUN: "1" });
		expect(r.prefix).toContain("--no-env-file");
		const script = join(dir, "child.cjs");
		// a child spawned without an explicit env, the CommonJS way and the Bun way
		writeFileSync(script, `const { spawnSync } = require("node:child_process"); const sh = ["sh", "-c", "printf %s \\"\${BUN_BE_BUN:-unset}\\""];
process.stdout.write(spawnSync(sh[0], sh.slice(1)).stdout.toString() + "," + Bun.spawnSync(sh).stdout.toString());`);
		const proc = Bun.spawnSync([r.command, ...r.prefix, script], { env: { ...process.env, ...r.env } });
		expect(proc.stdout.toString()).toBe("unset,unset");
		expect(cleanEnv({ PIPAYA_TOKEN: "x", BUN_BE_BUN: "1", HOME: "/h" })).toEqual({ HOME: "/h" });
	});
});

describe("AcpProfiles with server-installed CLIs", () => {
	test("an installed adapter is started on Bun with the profile's folder; a missing one says it is not installed", () => {
		const db = new Database(":memory:", { strict: true });
		db.exec("CREATE TABLE settings (key TEXT PRIMARY KEY, data TEXT NOT NULL)");
		const data = join(dir, "data");
		const tools = new AcpTools(join(data, "acp-tools"), { bunPath: "/opt/bun" });
		const profiles = new AcpProfiles(db, data, [], tools);
		profiles.set([{ id: "c1", label: "C", agent: "claude", enabled: true }]);
		const view = profiles.view(profiles.get("c1")!);
		if (!view.setup.installed) expect(() => profiles.launch("c1")).toThrow(/not installed yet/);

		const script = join(data, "acp-tools", "node_modules", "@agentclientprotocol", "claude-agent-acp", "dist", "index.js");
		mkdirSync(join(script, ".."), { recursive: true });
		writeFileSync(script, "");
		const launch = profiles.launch("c1");
		expect(launch.command).toBe("/opt/bun");
		expect(launch.args.slice(-1)).toEqual([script]);
		expect(launch.env.BUN_BE_BUN).toBe("1");
		expect(launch.env.CLAUDE_CONFIG_DIR).toBe(join(data, "acp-profiles", "c1"));
		expect(profiles.loginCommand(profiles.get("c1")!).args.slice(-4)).toEqual(["--cli", "auth", "login", "--claudeai"]);
		expect(profiles.view(profiles.get("c1")!).setup.installed).toBe(true);
	});
});
