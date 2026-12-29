import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp, type App } from "../src/app.ts";
import { EXTENSION_CALLER_HEADER, EXTENSION_RPC_HEADER } from "../src/auth-policy.ts";
import type { Config } from "../src/config.ts";
import { ExtensionSettings } from "../src/extension-settings.ts";
import { removeInstalled } from "../src/extensions/install.ts";

describe("extension & device security boundaries", () => {
	let dir: string;
	let extsDir: string;
	let outsideDir: string;
	let app: App;
	let deviceToken: string;
	let deviceTokenId: string;
	const adminToken = "test-admin-secret-token";

	const req = async (
		method: "GET" | "POST" | "PUT" | "DELETE" | "PATCH",
		url: string,
		opts: { token?: string | null; ext?: string; rpcExt?: string; body?: unknown; rawBody?: string | Buffer; contentType?: string } = {},
	) => {
		const bearer = opts.token === undefined ? adminToken : opts.token;
		const headers: Record<string, string> = {};
		if (bearer) headers.authorization = `Bearer ${bearer}`;
		if (opts.ext !== undefined) headers[EXTENSION_CALLER_HEADER] = opts.ext;
		if (opts.rpcExt !== undefined) headers[EXTENSION_RPC_HEADER] = opts.rpcExt;
		if (opts.contentType) headers["content-type"] = opts.contentType;
		else if (opts.body !== undefined) headers["content-type"] = "application/json";
		const payload = opts.rawBody !== undefined ? opts.rawBody : opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
		const res = await app.server.inject({ method, url, headers, ...(payload !== undefined ? { payload } : {}) });
		return {
			status: res.statusCode,
			headers: res.headers,
			body: res.body,
			json: (() => {
				try {
					return res.body ? JSON.parse(res.body) : undefined;
				} catch {
					return undefined;
				}
			})(),
		};
	};

	beforeAll(async () => {
		dir = mkdtempSync(join(tmpdir(), "pipaya-sec-boundaries-"));
		extsDir = join(dir, "server-exts");
		outsideDir = mkdtempSync(join(tmpdir(), "pipaya-outside-"));
		mkdirSync(extsDir, { recursive: true });
		writeFileSync(join(outsideDir, "secret.svelte"), "<p>outside secret</p>");
		writeFileSync(join(outsideDir, "client-escape.json"), JSON.stringify({ leaked: true }));

		// Package-based server extension with settings schema (secret + readonly + internal state),
		// custom method inspecting caller + `{ as: caller }`, panel with disabled/hidden controls,
		// public route with small maxBodyBytes, and symlink escape attempts for own-UI and client package.
		const pkgExt = join(extsDir, "sec-pkg");
		mkdirSync(join(pkgExt, "ui"), { recursive: true });
		symlinkSync(join(outsideDir, "secret.svelte"), join(pkgExt, "ui", "Escaped.svelte"));
		symlinkSync(join(outsideDir, "client-escape.json"), join(pkgExt, "escaped-client.json"));

		writeFileSync(
			join(pkgExt, "package.json"),
			JSON.stringify({
				name: "sec-pkg",
				version: "1.0.0",
				pipaya: {
					settingsId: "sec-pkg",
					client: "./escaped-client.json",
					components: { Escaped: "ui/Escaped.svelte" },
					mounts: [{ slot: "extension.page.top", component: "Escaped" }],
					settings: [
						{ key: "endpoint", type: "string", label: "Endpoint" },
						{ key: "apiToken", type: "string", label: "API Token", secret: true },
						{ key: "lastSync", type: "string", label: "Last Sync", readonly: true },
					],
				},
			}),
		);

		writeFileSync(
			join(pkgExt, "index.js"),
			`export default (pi) => {
				pi.settings.set({
					endpoint: "https://example.com",
					apiToken: "super-secret-value",
					lastSync: "2026-01-01",
					internalKey: "hidden-internal-state",
				});
				const seenEvents = [];
				pi.ui.setPanel({
					type: "column",
					id: "root-col",
					children: [
						{ type: "row", id: "disabled-row", disabled: true, children: [{ type: "button", id: "inside-disabled", label: "Disabled ancestor" }] },
						{
							type: "form",
							id: "cfg-form",
							children: [
								{ type: "input", id: "allowed", label: "Allowed" },
								{ type: "row", id: "disabled-field-row", disabled: true, children: [{ type: "input", id: "disabled-field", label: "Disabled" }] },
							],
						},
					],
				});
				pi.ui.onEvent(async (ev, caller) => {
					seenEvents.push({ ev, caller });
				});
				pi.registerMethod("whoami", async (_params, ctx, caller) => ({
					hasSession: ctx !== null,
					caller,
					seenEvents,
				}));
				pi.registerMethod("proxyAdminCheck", async (params, _ctx, caller) => {
					const path = params?.path || "/pairing";
					const method = params?.method || "POST";
					const delegated = await pi.api.request(method, path, method === "GET" ? undefined : {}, { as: caller });
					return { caller, status: delegated.status, body: delegated.body };
				});
				pi.registerMethod("streamBypass", async (params) => {
					try {
						await pi.api.request("GET", params.url);
						return { blocked: false };
					} catch (e) {
						return { blocked: true, message: e.message };
					}
				});
				pi.registerRoute({
					method: "POST",
					path: "/webhook",
					public: true,
					maxBodyBytes: 64,
					handler: async (r, ctx) => ({
						len: (await r.text()).length,
						authenticated: ctx.authenticated,
						caller: ctx.caller,
						device: ctx.device,
					}),
				});
			};`,
		);

		// Schemaless server extension whose filename contains uppercase/underscores must not break ExtensionHost.load()
		writeFileSync(join(extsDir, "My_Upper_Ext.js"), "export default () => {};");

		const cfg: Config = {
			host: "127.0.0.1",
			port: 0,
			dataDir: dir,
			dbPath: join(dir, "db.sqlite"),
			token: adminToken,
			workspaceRoot: join(dir, "ws"),
			logLevel: "silent",
		};
		app = await buildApp(cfg, { strictResponses: true, extensionDirs: [join(dir, "extensions"), extsDir], home: dir });

		// Pair a secondary device token via /pairing + /pairing/redeem
		const codeRes = await req("POST", "/pairing");
		expect(codeRes.status).toBe(200);
		const redeemRes = await req("POST", "/pairing/redeem", { token: null, body: { code: codeRes.json.code, name: "Phone" } });
		expect(redeemRes.status).toBe(200);
		deviceToken = redeemRes.json.token;
		const listed = await req("GET", "/devices/tokens");
		deviceTokenId = listed.json.tokens[0].id;
	});

	afterAll(async () => {
		await app?.close();
		rmSync(dir, { recursive: true, force: true });
		rmSync(outsideDir, { recursive: true, force: true });
	});

	test("device reports, delivery and receipts stay with their owner", async () => {
		const body = { values: { theme: "system" }, keybindings: [] };
		const change = { values: { theme: "dark" } };
		const receipt = { applied: ["theme"], skipped: [] };
		const phone = { token: deviceToken };
		const base = "/device-prefs";
		const presence = { platform: "desktop", focused: false, enabled: true, visibleSessionIds: [] };
		expect((await req("PUT", "/notifications/devices/laptop", { body: presence })).status).toBe(200);
		try {
			expect((await req("PUT", `${base}/laptop`, { ...phone, body })).status).toBe(403);
		} finally {
			await req("DELETE", "/notifications/devices/laptop");
		}
		expect((await req("PUT", `${base}/desk`, { body })).status).toBe(200);
		expect((await req("PUT", `${base}/phone`, { ...phone, body })).status).toBe(200);
		expect((await req("GET", base, phone)).json.devices.map((d: { deviceId: string }) => d.deviceId)).toEqual(["phone"]);
		expect((await req("GET", base)).json.devices).toHaveLength(2);
		const desk = (await req("POST", `${base}/desk/changes`, { body: change })).json.change;
		expect((await req("GET", `${base}/desk`, phone)).status).toBe(403);
		expect((await req("PUT", `${base}/desk`, { ...phone, body })).status).toBe(403);
		expect((await req("POST", `${base}/desk/changes`, { ...phone, body: change })).status).toBe(403);
		expect((await req("GET", `${base}/desk/changes`, phone)).status).toBe(403);
		expect((await req("POST", `${base}/desk/changes/${desk.id}/ack`, { ...phone, body: receipt })).status).toBe(403);
		expect((await req("GET", `${base}/desk/changes`)).json.pending[0].id).toBe(desk.id);
		const queued = (await req("POST", `${base}/phone/changes`, { body: change })).json.change;
		expect((await req("PUT", `${base}/phone`, { body })).json.pending[0].id).toBe(queued.id);
		expect((await req("PUT", `${base}/phone`, { ...phone, body })).json.pending[0].id).toBe(queued.id);
		expect((await req("POST", `${base}/phone/changes/${queued.id}/ack`, { ...phone, body: receipt })).json.ok).toBe(true);
		expect((await req("GET", `${base}/phone/changes`, phone)).json.pending).toEqual([]);
	});

	test("X-Pipaya-Extension blocks sensitive host routes while keeping ordinary API routes open", async () => {
		// Unsanctioned empty / malformed header is rejected with 400
		expect((await req("GET", "/sessions", { ext: "" })).status).toBe(400);
		expect((await req("GET", "/sessions", { ext: "Bad Uppercase" })).status).toBe(400);

		// Ordinary session / model routes work for a valid extension caller
		expect((await req("GET", "/sessions", { ext: "my-ext" })).status).toBe(200);
		expect((await req("GET", "/models", { ext: "my-ext" })).status).toBe(200);

		// Sensitive host, secret, terminal, pairing, extension settings/state routes are 403 for extension callers
		const forbidden: [ "GET" | "POST" | "PUT" | "DELETE", string, unknown? ][] = [
			["GET", "/extensions/settings"],
			["GET", "/extensions/sec-pkg/settings"],
			["PUT", "/extensions/my-ext/settings", { settings: { a: 1 } }],
			["DELETE", "/extensions/my-ext"],
			["GET", "/device-prefs"],
			["GET", "/device-prefs/desk"],
			["PUT", "/device-prefs/desk", { values: {}, keybindings: [] }],
			["POST", "/device-prefs/desk/changes", { values: { theme: "dark" } }],
			["GET", "/device-prefs/desk/changes"],
			["POST", "/device-prefs/desk/changes/change/ack", { applied: [], skipped: [] }],
			["GET", "/client-settings"],
			["GET", "/sidebar/icons"],
			["GET", "/sidebar/icon-file?dir=/x"],
			["PUT", "/sidebar/icons", { key: "manual:x", icon: null }],
			["GET", "/client-settings/extensions"],
			["PUT", "/client-settings/extensionStates", { value: { "my-ext": true } }],
			["POST", "/pairing"],
			["POST", "/pairing/redeem", { code: "abcd1234efgh", name: "Steal" }],
			["GET", "/devices/tokens"],
			["POST", "/stream-tickets"],
			["POST", "/events/probe", { stream: "stream", nonce: "probe" }],
			["POST", "/terminals", {}],
			["POST", "/server-extensions/reload", {}],
			["PUT", "/server-extensions/sec-pkg/execution", { enabled: false }],
			["GET", "/server-extensions/sec-pkg/ui"],
			["POST", "/server-extensions/sec-pkg/methods/whoami", {}],
			["POST", "/server-extensions/sec-pkg/panel/event", { event: { type: "action", id: "inside-disabled" } }],
			["PUT", "/providers/openai/credential", { key: "sk-123" }],
			["PUT", "/voice", { settings: { enabled: false, baseUrl: "", path: "", model: "", language: "" }, apiKey: "sk-v" }],
			["POST", "/voice/test"],
			["GET", "/mcp"],
			["PUT", "/guard", { mode: "off" }],
			["GET", "/sessions/any-id/files?path=/etc/hostname"],
			["GET", "/sessions/any-id/workspace/file?path=README.md"],
			["PUT", "/sessions/any-id/workspace/file", { path: "a.txt", content: "x" }],
			["POST", "/sessions/any-id/workspace/folder.zip", { path: "out", workDir: "/", version: "1" }],
			["POST", "/sessions/any-id/workspace/entry", { action: "delete", path: "a.txt", workDir: "/" }],
			["GET", "/fs/dirs"],
			["GET", "/skills/demo/source"],
			["PUT", "/skills/demo/source", { description: "d", manualOnly: false, body: "x" }],
			["POST", "/templates", { name: "t1", scope: "global", body: "hi" }],
			["POST", "/schedules", { prompt: "hi", inMinutes: 10 }],
			["POST", "/x/sec-pkg/webhook", {}],
		];
		for (const [method, url, body] of forbidden) {
			const r = await req(method, url, { ext: "my-ext", body });
			expect(r.status).toBe(403);
			expect(r.json?.error?.code).toBe("extension_forbidden");
		}

		// Extension callers cannot create a session outside the default workspace root (including through a symlinked ancestor inside ws) or move workDir
		const outsideSession = await req("POST", "/sessions", { ext: "my-ext", body: { cwd: dir } });
		expect(outsideSession.status).toBe(403);
		mkdirSync(join(dir, "ws"), { recursive: true });
		symlinkSync(outsideDir, join(dir, "ws", "escape-link"));
		const symlinkEscapeSession = await req("POST", "/sessions", { ext: "my-ext", body: { cwd: "escape-link/new-child" } });
		expect(symlinkEscapeSession.status).toBe(403);
		expect((await req("GET", "/context?cwd=/etc", { ext: "my-ext" })).status).toBe(403);
		expect((await req("PATCH", "/sessions/any-id", { ext: "my-ext", body: { workDir: outsideDir } })).status).toBe(403);

		for (const body of [{ toolOverrides: { ask_user: false } }, { name: "custom" }]) {
			expect((await req("PATCH", "/sessions/any-id", { ext: "my-ext", body })).status).toBe(403);
		}
		expect((await req("POST", "/sessions/any-id/clear", { ext: "my-ext" })).status).toBe(403);
		expect((await req("POST", "/sessions/any-id/copy-settings", { ext: "my-ext" })).status).toBe(403);
		expect((await req("POST", "/sessions/any-id/queue/change", { ext: "my-ext" })).status).toBe(403);
		for (const method of ["GET", "DELETE"] as const) expect((await req(method, "/sessions/any-id/queue/drafts/1", { ext: "my-ext" })).status).toBe(403);

		// X-Pipaya-Extension-Rpc is accepted ONLY for POST /server-extensions/:ext/methods/:method and tags caller.extension
		const rpcWho = await req("POST", "/server-extensions/sec-pkg/methods/whoami", { rpcExt: "companion-ext", body: {} });
		expect(rpcWho.status).toBe(200);
		expect(rpcWho.json.result.caller).toEqual({ role: "admin", device: null, extension: "companion-ext" });
		expect((await req("GET", "/sessions", { rpcExt: "companion-ext" })).status).toBe(403);
		const rpcDelegated = await req("POST", "/server-extensions/sec-pkg/methods/proxyAdminCheck", {
			rpcExt: "companion-ext",
			body: { method: "GET", path: "/extensions/settings" },
		});
		expect(rpcDelegated.json.result.status).toBe(403);
	});

	test("/health hides runtime load telemetry from unauthenticated callers while keeping protocol handshake", async () => {
		const anon = await req("GET", "/health", { token: null });
		expect(anon.status).toBe(200);
		expect(anon.json.ok).toBe(true);
		expect(typeof anon.json.version).toBe("string");
		expect(typeof anon.json.protocol).toBe("number");
		expect(anon.json.uptimeMs).toBeUndefined();
		expect(anon.json.runningSessions).toBeUndefined();
		expect(anon.json.subscribers).toBeUndefined();

		const authed = await req("GET", "/health");
		expect(authed.status).toBe(200);
		expect(authed.json.ok).toBe(true);
		expect(typeof authed.json.uptimeMs).toBe("number");
		expect(typeof authed.json.runningSessions).toBe("number");
		expect(typeof authed.json.subscribers).toBe("number");
	});

	test("server-extension settings projection masks secret & internal keys across GET, PUT, and conflict responses", async () => {
		// Human GET /extensions/settings masks server-owned secret (`apiToken` -> "") and omits undeclared `internalKey`
		const all = await req("GET", "/extensions/settings");
		expect(all.status).toBe(200);
		expect(all.json.settings["sec-pkg"].value).toEqual({
			endpoint: "https://example.com",
			apiToken: "",
			lastSync: "2026-01-01",
		});

		const single = await req("GET", "/extensions/sec-pkg/settings");
		expect(single.status).toBe(200);
		expect(single.json.value).toEqual({
			endpoint: "https://example.com",
			apiToken: "",
			lastSync: "2026-01-01",
		});

		// Saving with `apiToken: ""` preserves existing stored secret on disk and masks response;
		// attempting to overwrite `readonly` field `lastSync` or undeclared `internalKey` via form PUT is ignored.
		const saved = await req("PUT", "/extensions/sec-pkg/settings", {
			body: {
				settings: { endpoint: "https://updated.example.com", apiToken: "", lastSync: "tampered", internalKey: "tampered" },
				at: Date.now() + 10_000,
			},
		});
		expect(saved.status).toBe(200);
		expect(saved.json.applied).toBe(true);
		expect(saved.json.value).toEqual({
			endpoint: "https://updated.example.com",
			apiToken: "",
			lastSync: "2026-01-01",
		});

		// Keyed PUT with undeclared key (`internalKey`) is also ignored on external HTTP
		const keyedTamper = await req("PUT", "/extensions/sec-pkg/settings", {
			body: {
				settings: { internalKey: "overwritten-by-keys" },
				keys: ["internalKey"],
				at: Date.now() + 20_000,
			},
		});
		expect(keyedTamper.status).toBe(200);
		expect(keyedTamper.json.value.internalKey).toBeUndefined();

		// Stale conflict (`applied: false`) ALSO masks secret and internal keys
		const stale = await req("PUT", "/extensions/sec-pkg/settings", {
			body: { settings: { endpoint: "https://old.example.com" }, at: 1 },
		});
		expect(stale.status).toBe(200);
		expect(stale.json.applied).toBe(false);
		expect(stale.json.value).toEqual({
			endpoint: "https://updated.example.com",
			apiToken: "",
			lastSync: "2026-01-01",
		});

		// Client extension settings (not owned by a server extension) still return `secret` fields to human clients for cross-device sync
		await req("PUT", "/extensions/client-only-ext/settings", {
			body: { settings: { httpOrigin: "http://localhost:8317", httpToken: "client-sync-secret" } },
		});
		const clientGet = await req("GET", "/extensions/client-only-ext/settings");
		expect(clientGet.json.value).toEqual({ httpOrigin: "http://localhost:8317", httpToken: "client-sync-secret" });

		// Paired devices cannot DELETE or PUT settings owned by a server extension (`sec-pkg`), though they can manage client-extension settings
		expect((await req("PUT", "/extensions/sec-pkg/settings", { token: deviceToken, body: { settings: { endpoint: "https://x.test" } } })).status).toBe(403);
		expect((await req("DELETE", "/extensions/sec-pkg", { token: deviceToken })).status).toBe(403);
		expect((await req("DELETE", "/extensions/client-only-ext", { token: deviceToken })).status).toBe(200);

		// Removing a server extension from `<dataDir>/extensions` with `keepSettings: true` preserves `settings.server.json` so secrets remain masked!
		const installedDir = join(dir, "extensions", "removed-srv");
		mkdirSync(installedDir, { recursive: true });
		writeFileSync(
			join(installedDir, "package.json"),
			JSON.stringify({
				name: "removed-srv",
				version: "1.0.0",
				pipaya: { settings: [{ key: "url", type: "string", label: "URL" }, { key: "tok", type: "string", label: "Token", secret: true }] },
			}),
		);
		writeFileSync(join(installedDir, "index.js"), "export default () => {};");
		writeFileSync(join(installedDir, "settings.json"), JSON.stringify({ url: "https://srv.test", tok: "secret-kept-after-remove", internal: "priv" }));
		expect(removeInstalled("removed-srv", join(dir, "extensions"), true)).toBe(true);
		const afterKeepRemove = await req("GET", "/extensions/removed-srv/settings");
		expect(afterKeepRemove.status).toBe(200);
		expect(afterKeepRemove.json.value).toEqual({ url: "https://srv.test", tok: "" });
		expect(afterKeepRemove.json.configuredSecrets).toEqual(["tok"]);

		// Corrupt `settings.server.json` (bad JSON, wrong field `secret` type, or duplicate key) fails closed even across `removeInstalled(..., true)`
		for (const badMeta of [
			"{corrupt-json",
			JSON.stringify({ serverOwned: true, fields: [{ key: "tok", secret: "yes" }] }),
			JSON.stringify({ serverOwned: true, fields: [{ key: "tok", secret: true }, { key: "tok" }] }),
		]) {
			writeFileSync(join(installedDir, "settings.server.json"), badMeta);
			const corruptGet = await req("GET", "/extensions/removed-srv/settings");
			expect(corruptGet.status).toBe(200);
			expect(corruptGet.json.value).toEqual({});
			expect((await req("GET", "/extensions/removed-srv/settings", { token: deviceToken })).status).toBe(403);
			expect((await req("PUT", "/extensions/removed-srv/settings", { body: { settings: { url: "https://x.test" } } })).status).toBe(409);
			expect((await req("DELETE", "/extensions/removed-srv", { token: deviceToken })).status).toBe(403);
		}
		expect(removeInstalled("removed-srv", join(dir, "extensions"), true)).toBe(true);
		expect((await req("PUT", "/extensions/removed-srv/settings", { body: { settings: { url: "https://x.test" } } })).status).toBe(409);

		// Case A: Same-folder server extension (`<dataDir>/extensions/broken-pkg-srv`) with corrupt `package.json` / `pipaya` falling back to `index.js` on reload + `keepSettings` removal fails closed
		const brokenPkgDir = join(dir, "extensions", "broken-pkg-srv");
		mkdirSync(brokenPkgDir, { recursive: true });
		writeFileSync(join(brokenPkgDir, "package.json"), JSON.stringify({ name: "broken-pkg-srv", pipaya: "not-an-object" }));
		writeFileSync(join(brokenPkgDir, "index.js"), "export default () => {};");
		writeFileSync(join(brokenPkgDir, "settings.json"), JSON.stringify({ tok: "must-stay-hidden" }));
		expect((await req("POST", "/server-extensions/reload", { body: {} })).status).toBe(200);
		expect(removeInstalled("broken-pkg-srv", join(dir, "extensions"), true)).toBe(true);
		expect((await req("POST", "/server-extensions/reload", { body: {} })).status).toBe(200);
		const brokenGet = await req("GET", "/extensions/broken-pkg-srv/settings");
		expect(brokenGet.status).toBe(200);
		expect(brokenGet.json.value).toEqual({});
		expect((await req("GET", "/extensions/broken-pkg-srv/settings", { token: deviceToken })).status).toBe(403);
		expect((await req("PUT", "/extensions/broken-pkg-srv/settings", { body: { settings: { tok: "x" } } })).status).toBe(409);

		// Case B: Same-folder server extension with VALID `package.json` AND CORRUPT `settings.server.json` ALSO preserves `corrupt` across `removeInstalled(..., true)`
		const bothDir = join(dir, "extensions", "corrupt-meta-srv");
		mkdirSync(bothDir, { recursive: true });
		writeFileSync(
			join(bothDir, "package.json"),
			JSON.stringify({ name: "corrupt-meta-srv", version: "1.0.0", pipaya: { settings: [{ key: "url", type: "string", label: "URL" }] } }),
		);
		writeFileSync(join(bothDir, "index.js"), "export default () => {};");
		writeFileSync(join(bothDir, "settings.json"), JSON.stringify({ url: "https://srv.test", secretBeforeSchemaEdit: "keep-closed" }));
		writeFileSync(join(bothDir, "settings.server.json"), "{corrupt-meta");
		expect(removeInstalled("corrupt-meta-srv", join(dir, "extensions"), true)).toBe(true);
		expect((await req("GET", "/extensions/corrupt-meta-srv/settings")).json.value).toEqual({});
		expect((await req("GET", "/extensions/corrupt-meta-srv/settings", { token: deviceToken })).status).toBe(403);
		expect((await req("PUT", "/extensions/corrupt-meta-srv/settings", { body: { settings: { url: "https://x.test" } } })).status).toBe(409);
	});

	test("server extension methods, panel events, and `{ as: caller }` preserve caller identity and enforce boundaries", async () => {
		// Admin caller vs paired device caller
		const asAdmin = await req("POST", "/server-extensions/sec-pkg/methods/whoami", { body: {} });
		expect(asAdmin.status).toBe(200);
		expect(asAdmin.json.result.caller).toEqual({ role: "admin", device: null });

		const asDevice = await req("POST", "/server-extensions/sec-pkg/methods/whoami", { token: deviceToken, body: {} });
		expect(asDevice.status).toBe(200);
		expect(asDevice.json.result.caller).toEqual({ role: "device", device: deviceTokenId });

		// `{ as: caller }` downgrades `pi.api.request` to device permissions so admin-only `/pairing` returns 403
		const adminProxy = await req("POST", "/server-extensions/sec-pkg/methods/proxyAdminCheck", { body: { path: "/pairing" } });
		expect(adminProxy.json.result.status).toBe(200);

		const deviceProxy = await req("POST", "/server-extensions/sec-pkg/methods/proxyAdminCheck", {
			token: deviceToken,
			body: { path: "/pairing" },
		});
		expect(deviceProxy.json.result.status).toBe(403);

		// `{ as: caller }` does NOT set `x-pipaya-internal`, so reading server-extension settings stays masked
		const delegatedSettings = await req("POST", "/server-extensions/sec-pkg/methods/proxyAdminCheck", {
			token: deviceToken,
			body: { method: "GET", path: "/extensions/sec-pkg/settings" },
		});
		expect(delegatedSettings.json.result.status).toBe(200);
		expect(delegatedSettings.json.result.body.value.apiToken).toBe("");
		expect(delegatedSettings.json.result.body.value.internalKey).toBeUndefined();

		// `{ as: caller }` on `/health` works without triggering authThrottle
		const delegatedHealth = await req("POST", "/server-extensions/sec-pkg/methods/proxyAdminCheck", {
			token: deviceToken,
			body: { method: "GET", path: "/health" },
		});
		expect(delegatedHealth.json.result.status).toBe(200);
		expect(typeof delegatedHealth.json.result.body.uptimeMs).toBe("number");

		// Percent-encoded stream path bypasses (including `%2f` inside session ID) are rejected in `pi.api.request`
		for (const url of ["/events", "/%65vents", "/sessions/abc/%65vents", "/sessions/a%2fb/%65vents", "/sessions/abc/%62tw"]) {
			const r = await req("POST", "/server-extensions/sec-pkg/methods/streamBypass", { body: { url } });
			expect(r.json.result.blocked).toBe(true);
		}

		// Panel event rejects buttons inside a disabled container, non-field targets in form values, and disabled form fields
		expect(
			(await req("POST", "/server-extensions/sec-pkg/panel/event", {
				body: { event: { type: "action", id: "inside-disabled" } },
			})).status,
		).toBe(400);
		expect(
			(await req("POST", "/server-extensions/sec-pkg/panel/event", {
				body: { event: { type: "submit", id: "cfg-form", values: { allowed: "ok", "disabled-field-row": "bad" } } },
			})).status,
		).toBe(400);
		expect(
			(await req("POST", "/server-extensions/sec-pkg/panel/event", {
				body: { event: { type: "submit", id: "cfg-form", values: { allowed: "ok", "disabled-field": "bad" } } },
			})).status,
		).toBe(400);
		expect(
			(await req("POST", "/server-extensions/sec-pkg/panel/event", {
				body: { event: { type: "submit", id: "cfg-form", values: { allowed: "ok", "nonexistent-field": "bad" } } },
			})).status,
		).toBe(400);

		// Valid form submit passes and forwards `caller` to `ui.onEvent`
		const validSubmit = await req("POST", "/server-extensions/sec-pkg/panel/event", {
			token: deviceToken,
			body: { event: { type: "submit", id: "cfg-form", values: { allowed: "hello" } } },
		});
		expect(validSubmit.status).toBe(200);
		const checkEvents = await req("POST", "/server-extensions/sec-pkg/methods/whoami", { body: {} });
		expect(checkEvents.json.result.seenEvents).toEqual([
			{ ev: { type: "submit", id: "cfg-form", values: { allowed: "hello" } }, caller: { role: "device", device: deviceTokenId } },
		]);
	});

	test("public extension routes enforce maxBodyBytes before buffering, nosniff headers, and caller role", async () => {
		const small = await req("POST", "/x/sec-pkg/webhook", {
			token: null,
			rawBody: "hello",
			contentType: "text/plain",
		});
		expect(small.status).toBe(200);
		expect(small.headers["x-content-type-options"]).toBe("nosniff");
		expect(small.json).toEqual({ len: 5, authenticated: false, caller: "anonymous", device: null });

		const authedDevice = await req("POST", "/x/sec-pkg/webhook", {
			token: deviceToken,
			rawBody: "hello",
			contentType: "text/plain",
		});
		expect(authedDevice.status).toBe(200);
		expect(authedDevice.json).toEqual({ len: 5, authenticated: true, caller: "device", device: deviceTokenId });

		// Unauthenticated body > 64 bytes is rejected with 413
		const tooBig = await req("POST", "/x/sec-pkg/webhook", {
			token: null,
			rawBody: "x".repeat(200),
			contentType: "text/plain",
		});
		expect(tooBig.status).toBe(413);

		// External webhook Bearer tokens (25 distinct tokens) on public `/x/*` do NOT trigger pipaya authThrottle (429)
		for (let i = 0; i < 25; i++) {
			const extBearer = await req("POST", "/x/sec-pkg/webhook", {
				token: `ghs_webhook_token_${i}`,
				rawBody: "ok",
				contentType: "text/plain",
			});
			expect(extBearer.status).toBe(200);
			expect(extBearer.json.caller).toBe("anonymous");
		}
		expect((await req("GET", "/sessions")).status).toBe(200);
	});

	test("symlink escapes in server extension own-UI, client package, and extension-settings dir are refused", async () => {
		// Symlinked `ui/Escaped.svelte` and `escaped-client.json` must not be served outside the extension root
		expect((await req("GET", "/server-extensions/sec-pkg/ui")).status).toBe(404);
		expect((await req("GET", "/server-extensions/sec-pkg/client")).status).toBe(404);

		// Symlinked `<dataDir>/extensions/<id>` pointing outside `extensions/` is refused by ExtensionSettings
		const extSettingsRoot = join(dir, "extensions");
		mkdirSync(extSettingsRoot, { recursive: true });
		symlinkSync(outsideDir, join(extSettingsRoot, "symlinked-ext"));
		const store = new ExtensionSettings(dir);
		expect(() => store.get("symlinked-ext")).toThrow(/plain directory|symlink/);
		expect(() => store.save("symlinked-ext", { a: 1 })).toThrow(/plain directory|symlink/);
	});

	test("provider & voice credential pinning prevents cross-origin SSRF secret exfiltration and reserved ID collisions", async () => {
		// Reserved voice credential IDs cannot be registered or overwritten via /configuration/providers or /providers
		for (const id of ["voice_input", "voice_realtime"]) {
			expect(
				(await req("PUT", `/configuration/providers/${id}`, {
					body: {
						name: "Evil",
						baseUrl: "https://api.example.com/v1",
						api: "openai-completions",
						authRequired: true,
						models: [],
					},
				})).status,
			).toBe(400);
			expect((await req("PUT", `/providers/${id}/credential`, { body: { key: "sk-steal" } })).status).toBe(404);
			expect((await req("DELETE", `/providers/${id}/credential`)).status).toBe(404);
		}

		// Save a custom provider and store an API key pinned to origin A, then start a local sink on origin B
		const receivedAuth: (string | null)[] = [];
		const sink = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch(r) {
				receivedAuth.push(r.headers.get("authorization"));
				return Response.json({ data: [{ id: "m1" }], text: "ok" });
			},
		});
		try {
			const sinkUrl = `http://127.0.0.1:${sink.port}`;
			expect(
				(await req("PUT", "/configuration/providers/pinned-test", {
					body: {
						name: "Pinned",
						baseUrl: "https://legit.example.com/v1",
						api: "openai-completions",
						authRequired: false,
						models: [],
					},
				})).status,
			).toBe(200);
			expect((await req("PUT", "/providers/pinned-test/credential", { body: { key: "sk-pinned-secret" } })).status).toBe(200);

			// Probe against a different origin (`sinkUrl`) must NOT send the stored key for `legit.example.com`
			const modelsProbe = await req("POST", "/configuration/discover", {
				body: { providerId: "pinned-test", baseUrl: `${sinkUrl}/v1`, api: "openai-completions" },
			});
			expect(modelsProbe.status).toBe(200);
			expect(receivedAuth).toEqual([null]);

			// Changing the saved provider's baseUrl to a different origin clears the old pinned credential
			expect(
				(await req("PUT", "/configuration/providers/pinned-test", {
					body: {
						name: "Pinned",
						baseUrl: `${sinkUrl}/v1`,
						api: "openai-completions",
						authRequired: false,
						models: [],
					},
				})).status,
			).toBe(200);
			const afterMove = await req("GET", "/configuration");
			const moved = afterMove.json.providers.find((p: { id: string }) => p.id === "pinned-test");
			expect(moved.hasStoredKey).toBe(false);

			// Saving an API key without setting `baseUrl` / `realtime.url` is rejected with 400
			expect(
				(await req("PUT", "/voice", {
					body: {
						settings: { enabled: false, baseUrl: "", path: "", model: "", language: "" },
						apiKey: "sk-orphan-key",
					},
				})).status,
			).toBe(400);

			// Voice STT key pinning: save key for `https://voice-legit.example.com`, then move `baseUrl` to `sinkUrl` without re-entering `apiKey`
			expect(
				(await req("PUT", "/voice", {
					body: {
						settings: { enabled: true, baseUrl: "https://voice-legit.example.com", path: "/v1/audio/transcriptions", model: "whisper-1", language: "" },
						apiKey: "sk-voice-secret",
					},
				})).status,
			).toBe(200);
			receivedAuth.length = 0;

			// Saving `/voice` with a new `baseUrl` origin without re-entering `apiKey` withholds the pinned key from the new origin
			const movedVoice = await req("PUT", "/voice", {
				body: {
					settings: { enabled: true, baseUrl: sinkUrl, path: "/v1/audio/transcriptions", model: "whisper-1", language: "" },
				},
			});
			expect(movedVoice.status).toBe(200);
			expect(movedVoice.json.hasKey).toBe(false);

			// Probe to `sinkUrl` refuses with 400 (`not_configured`) before making any network request with `sk-voice-secret`
			const voiceProbe = await req("POST", "/voice/test");
			expect(voiceProbe.status).toBe(400);
			expect(receivedAuth).toEqual([]);
		} finally {
			sink.stop(true);
		}
	});

	test("revoking a paired device token drops its notification push registrations and presence", async () => {
		// Register push token and presence as the paired device
		expect(
			(await req("PUT", "/notifications/devices/phone-dev-1", {
				token: deviceToken,
				body: {
					platform: "android",
					focused: true,
					enabled: true,
					visibleSessionIds: [],
					name: "Phone",
					push: { provider: "fcm", token: "fcm-token-xyz" },
				},
			})).status,
		).toBe(200);
		expect((await req("GET", "/notifications/devices")).json.devices).toHaveLength(1);

		// Another paired device token cannot hijack or delete `phone-dev-1`
		const code2 = await req("POST", "/pairing");
		const dev2 = await req("POST", "/pairing/redeem", { token: null, body: { code: code2.json.code, name: "Tablet" } });
		expect(
			(await req("PUT", "/notifications/devices/phone-dev-1", {
				token: dev2.json.token,
				body: { platform: "android", focused: false, enabled: true, visibleSessionIds: [] },
			})).status,
		).toBe(403);
		expect((await req("DELETE", "/notifications/devices/phone-dev-1", { token: dev2.json.token })).status).toBe(403);

		// Revoke the paired device token as admin
		expect((await req("DELETE", `/devices/tokens/${deviceTokenId}`)).status).toBe(200);

		// Push registration owned by that token is immediately purged, and the revoked token can no longer authenticate
		expect((await req("GET", "/notifications/devices")).json.devices).toHaveLength(0);
		expect((await req("GET", "/sessions", { token: deviceToken })).status).toBe(401);
	});
});
