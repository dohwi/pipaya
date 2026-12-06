import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OAuthCredential } from "@earendil-works/pi-ai";
import { buildApp, type App } from "../src/app.ts";
import { EXTENSION_CALLER_HEADER } from "../src/auth-policy.ts";
import type { ModelRegistry } from "../src/models.ts";
import { echoProviderBody } from "./support/openai-upstream.ts";

let dir: string;
let app: App;
const api = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: object, asExtension = false) => app.server.inject({
	method, url, payload,
	headers: { authorization: "Bearer test-token", ...(asExtension ? { [EXTENSION_CALLER_HEADER]: "test-extension" } : {}) },
});
const id = "openai";
const sub = { type: "oauth" as const, access: `h.${Buffer.from(JSON.stringify({ email: "private@example.com" })).toString("base64url")}.s`, refresh: "fixture", expires: Date.now() + 600_000 };
let finishLogin: () => void;
let loginEntered: Promise<void>;
let sdkLogin: () => Promise<OAuthCredential>;

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), "pipaya-provider-login-"));
	app = await buildApp({ host: "127.0.0.1", port: 0, dataDir: dir, dbPath: join(dir, "db.sqlite"), token: "test-token", workspaceRoot: dir, logLevel: "silent" }, { strictResponses: true, home: dir });
	const { models } = (app.sessions as unknown as { registry: ModelRegistry }).registry;
	const provider = models.getProvider(id)!;
	models.setProvider({ ...provider, auth: { ...provider.auth, oauth: { ...provider.auth.oauth!, login: () => sdkLogin() } } });
});

afterAll(async () => {
	await app.close();
	rmSync(dir, { recursive: true, force: true });
});

const start = async () => {
	const r = await api("POST", `/providers/${id}/login`, { type: "oauth" });
	expect(r.statusCode).toBe(200);
	return r.json().id as string;
};
const state = async (login: string) => (await api("GET", `/logins/${login}`)).json();
const providerInfo = async (asExtension = false) => (await api("GET", "/providers", undefined, asExtension)).json().providers.find((p: { id: string }) => p.id === id);

function delayLogin() {
	const entered = Promise.withResolvers<void>();
	const done = Promise.withResolvers<void>();
	loginEntered = entered.promise;
	finishLogin = () => done.resolve();
	sdkLogin = async () => { entered.resolve(); await done.promise; return sub; };
}

describe("provider login HTTP lifecycle", () => {
	test("the UI can read a signed-in email, but a server-api client extension cannot", async () => {
		sdkLogin = async () => sub;
		const login = await start();
		expect(await state(login)).toMatchObject({ status: "done" });
		expect(await providerInfo()).toMatchObject({ storedCredential: "oauth", accountEmail: "private@example.com" });
		const ext = await providerInfo(true);
		expect(ext).toMatchObject({ storedCredential: "oauth" });
		expect(ext).not.toHaveProperty("accountEmail");
	});

	test("the combined catalog revalidates an email if another provider delays the response", async () => {
		sdkLogin = async () => sub;
		expect(await state(await start())).toMatchObject({ status: "done" });
		expect(await providerInfo()).toHaveProperty("accountEmail");
		const { models } = (app.sessions as unknown as { registry: ModelRegistry }).registry;
		const original = models.checkAuth.bind(models);
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		// Assigned, not spyOn: the registry is the concurrency gate's Proxy, which spyOn does not reach through.
		const had = Object.hasOwn(models, "checkAuth");
		const prev = models.checkAuth;
		models.checkAuth = async (provider, options) => {
			if (provider === "anthropic") { entered.resolve(); await gate.promise; }
			return original(provider, options);
		};
		const check = { mockRestore: () => { if (had) models.checkAuth = prev; else delete (models as Partial<typeof models>).checkAuth; } };
		const response = providerInfo();
		try {
			await entered.promise;
			await Bun.sleep(0); // let the undelayed providers finish while Anthropic holds the combined response
			expect((await api("DELETE", `/providers/${id}/credential`)).statusCode).toBe(200);
			gate.resolve();
			expect(await response).not.toHaveProperty("accountEmail");
		} finally {
			gate.resolve();
			check.mockRestore();
		}
	});

	test("SDK errors in an OAuth flow are replaced by a safe polling message", async () => {
		sdkLogin = async () => { throw new Error("synthetic upstream response details"); };
		const login = await start();
		const status = await state(login);
		expect(status).toMatchObject({ status: "error", error: "subscription sign-in failed; try again" });
		expect(JSON.stringify(status)).not.toContain("synthetic upstream response details");
	});

	for (const method of ["DELETE", "PUT"] as const) {
		test(`${method} credential prevents an in-flight SDK login from restoring OAuth`, async () => {
			delayLogin();
			const login = await start();
			await loginEntered;
			const changed = await api(method, `/providers/${id}/credential`, method === "PUT" ? { key: "fixture key" } : undefined);
			expect(changed.statusCode).toBe(200);
			finishLogin();
			expect(await state(login)).toMatchObject({ status: "cancelled" });
			const info = await providerInfo();
			expect(info.storedCredential).toBe(method === "PUT" ? "api_key" : null);
			expect(info).not.toHaveProperty("accountEmail");
		});
	}

	test("shadowing a provider with a custom endpoint invalidates its pending login", async () => {
		delayLogin();
		const login = await start();
		await loginEntered;
		expect((await api("PUT", `/configuration/providers/${id}`, echoProviderBody("http://127.0.0.1:1/v1", "Custom"))).statusCode).toBe(200);
		finishLogin();
		expect(await state(login)).toMatchObject({ status: "cancelled" });
		expect(await providerInfo()).toMatchObject({ storedCredential: null, builtin: false });
	});
});
