import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildApp, type App } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import { ECHO_MODEL, echoProviderBody, startEchoUpstream, type EchoUpstream } from "./support/openai-upstream.ts";

let app: App;
let dir: string;
let ws: string;
let upstream: EchoUpstream;
const FALLBACK = { id: "echo-fallback", name: "Echo fallback", contextWindow: 8192, maxTokens: 1024, reasoning: false, vision: false };
const SELECTED = { ...ECHO_MODEL, id: "echo-selected", name: "Echo selected" };
const IMAGE_MODEL = { id: "echo-image", name: "Echo image", contextWindow: 4096, maxTokens: 1024, reasoning: false, vision: false, imageGeneration: true };

const api = async (method: any, url: string, payload?: unknown) => {
	const r = await app.server.inject({
		method,
		url,
		headers: { authorization: "Bearer test-token", ...(payload !== undefined ? { "content-type": "application/json" } : {}) },
		...(payload !== undefined ? { payload: JSON.stringify(payload) } : {}),
	});
	return { status: r.statusCode, json: r.body ? r.json() : undefined };
};

/** A model instruction file: strict YAML frontmatter first, then the body the model sees. */
const instructionFile = (path: string, models: string[], body: string) => {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `---\nmodels: [${models.map((m) => `'${m}'`).join(", ")}]\n---\n${body}`);
};

/** The system message the upstream actually received. */
const systemOf = (r: { body: any }): string | undefined => r.body?.messages?.find((m: any) => m.role === "system")?.content;

const chatRequests = (model?: string) =>
	upstream.requests.filter((r) => r.path.endsWith("/chat/completions") && (!model || r.body?.model === model));

/** Only the session agent's own requests: helper calls (titles, summaries) carry a different system prompt. */
const mainRequests = (model?: string) => chatRequests(model).filter((r) => systemOf(r)?.includes("Environment: home cwd="));

/** The system prompt the given turn sent to `model`; each turn text is unique, so older turns never match. */
const systemFor = (text: string, model?: string) => {
	const req = mainRequests(model).filter((r) => JSON.stringify(r.body.messages ?? []).includes(text)).at(-1);
	if (!req) throw new Error(`no chat request for ${model ?? "any model"} in the turn ${JSON.stringify(text)}`);
	return systemOf(req)!;
};

let failPrimary = false;
let intercept: Parameters<typeof startEchoUpstream>[0];
beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), "pipaya-fallback-"));
	ws = join(dir, "ws");
	mkdirSync(ws, { recursive: true });
	upstream = startEchoUpstream(async (body) => {
		if (intercept) return intercept(body);
		if (failPrimary && body?.model === ECHO_MODEL.id) {
			return Response.json(
				{ error: { message: "upstream stream closed with zero output", type: "server_error", code: "internal_server_error" } },
				{ status: 502 },
			);
		}
		return undefined;
	});
	const cfg: Config = { host: "0.0.0.0", port: 0, dataDir: dir, dbPath: join(dir, "db.sqlite"), token: "test-token", workspaceRoot: ws, logLevel: "silent" };
	app = await buildApp(cfg, { strictResponses: true, home: join(dir, "home") });
	expect((await api("PUT", "/configuration/providers/echo", { ...echoProviderBody(upstream.baseUrl), models: [ECHO_MODEL, SELECTED, FALLBACK, IMAGE_MODEL] })).status).toBe(200);
	expect((await api("PUT", "/configuration/defaults", { provider: "echo", model: ECHO_MODEL.id })).status).toBe(200);
	expect((await api("PUT", "/configuration/delegate", { roles: "any", policy: "defined", models: [], maxConcurrent: 4, maxCalls: 12, maxTurns: 30 })).status).toBe(200);
});

afterAll(async () => {
	await app.close();
	upstream.stop();
	rmSync(dir, { recursive: true, force: true });
});

async function untilIdle(id: string) {
	for (let i = 0; i < 600; i++) {
		if (!(await api("GET", `/sessions/${id}/status`)).json.running) return;
		await Bun.sleep(20);
	}
	throw new Error("never idle");
}

describe("fallback model", () => {
	test("validates settings, rejects unknown or image models, and blocks deleting a provider in use", async () => {
		expect((await api("GET", "/fallback-model")).json).toEqual({ settings: { model: null }, defaults: { model: null } });
		expect((await api("PUT", "/fallback-model", { model: { provider: "echo", model: "nope" } })).status).toBe(400);
		expect((await api("PUT", "/fallback-model", { model: { provider: "echo", model: IMAGE_MODEL.id } })).status).toBe(400);
		expect((await api("PUT", "/fallback-model", {})).status).toBe(400);

		const saved = await api("PUT", "/fallback-model", { model: { provider: "echo", model: FALLBACK.id } });
		expect(saved.status).toBe(200);
		expect(saved.json.settings.model).toEqual({ provider: "echo", model: FALLBACK.id });

		const del = await api("DELETE", "/configuration/providers/echo");
		expect(del.status).toBe(409);
		expect(del.json.error.inUse.some((r: { role: string }) => r.role === "fallback")).toBe(true);

		expect((await api("PUT", "/fallback-model", { model: null })).json.settings.model).toBeNull();
	});

	const requestModels = () => upstream.requests.filter((r) => r.path.endsWith("/chat/completions")).map((r) => r.body.model);
	const unavailable = () => Response.json({ error: { message: "rate limit exceeded", type: "rate_limit_error" } }, { status: 429 });

	test("a healthy call stays on A; a failed call after a completed tool switches immediately to B, ahead of fallback", async () => {
		const cwd = join(ws, "running-selection");
		const rules = join(cwd, ".agents", "models", "primary.md");
		instructionFile(rules, [ECHO_MODEL.id], "RUNNING-ORIGINAL");
		instructionFile(join(dirname(rules), "selected.md"), [SELECTED.id], "RUNNING-SELECTED");
		const id = (await api("POST", "/sessions", { cwd })).json.id as string;
		await api("PUT", "/fallback-model", { model: { provider: "echo", model: FALLBACK.id } });
		const events: unknown[] = [];
		const off = app.bus.subscribe((e) => {
			if (e.type === "run_retrying" || e.type === "run_model_switched") events.push(e.data);
		}, id);
		upstream.requests.length = 0;
		intercept = async (body) => {
			if (body.model !== ECHO_MODEL.id) return;
			if (body.messages.at(-1).role === "tool") return unavailable();
			instructionFile(rules, [ECHO_MODEL.id], "RUNNING-EDITED");
			await api("PATCH", `/sessions/${id}`, { model: SELECTED.id });
		};
		try {
			await api("POST", `/sessions/${id}/messages`, { text: "!ls {}" });
			await untilIdle(id);
			expect(requestModels()).toEqual([ECHO_MODEL.id, ECHO_MODEL.id, SELECTED.id]);
			const prompts = chatRequests().map(systemOf);
			expect(prompts[0]).toContain("RUNNING-ORIGINAL");
			expect(prompts[1]).toBe(prompts[0]);
			expect(prompts[2]).toContain("RUNNING-SELECTED");
			expect(prompts[2]).not.toContain("RUNNING-ORIGINAL");
			expect(events).toEqual([{ provider: "echo", model: ECHO_MODEL.id, target: { provider: "echo", model: SELECTED.id } }]);
			const msgs = (await api("GET", `/sessions/${id}/messages`)).json.messages;
			expect(msgs.filter((m: any) => m.role === "toolResult")).toHaveLength(1);
			expect(msgs.at(-1).message).toMatchObject({ stopReason: "stop", model: SELECTED.id });
			expect((await api("GET", `/sessions/${id}`)).json.model).toBe(SELECTED.id);
		} finally {
			off();
			intercept = undefined;
			await api("PUT", "/fallback-model", { model: null });
		}
	});

	for (const midstream of [false, true]) test(`switch during ${midstream ? "mid-stream" : "pre-reply"} backoff wakes immediately; B gets its own budget`, async () => {
		const id = (await api("POST", "/sessions", { cwd: ws })).json.id as string;
		const notices: any[] = [];
		const off = app.bus.subscribe((e) => {
			if (e.type === "run_retrying") notices.push(e.data);
		}, id);
		upstream.requests.length = 0;
		let failB = true;
		intercept = (body) => {
			if (body.model === ECHO_MODEL.id && !midstream) return unavailable();
			if (body.model === SELECTED.id && failB) {
				failB = false;
				return unavailable();
			}
		};
		try {
			await api("POST", `/sessions/${id}/messages`, { text: midstream ? "!drop retry on B" : "retry on B" });
			for (let i = 0; i < 300 && !notices.length; i++) await Bun.sleep(10);
			expect(notices[0]).toMatchObject({ model: ECHO_MODEL.id, attempt: 1 });
			expect(!!notices[0].restart).toBe(midstream);
			if (!midstream) await api("POST", `/sessions/${id}/messages`, { text: "queued while waiting", mode: "steer" });
			const start = Date.now();
			await api("PATCH", `/sessions/${id}`, { model: SELECTED.id });
			while (requestModels().length < 2 && Date.now() - start < 1500) await Bun.sleep(10);
			expect(requestModels()).toEqual([ECHO_MODEL.id, SELECTED.id]);
			await untilIdle(id);
			expect(notices[1]).toMatchObject({ model: SELECTED.id, attempt: 1, maxRetries: 6 });
			if (midstream) expect(requestModels()).toEqual([ECHO_MODEL.id, SELECTED.id, SELECTED.id]);
			else {
				expect(requestModels()).toEqual([ECHO_MODEL.id, SELECTED.id, SELECTED.id, SELECTED.id]);
				expect(upstream.requests[1]!.body.messages).toEqual(upstream.requests[0]!.body.messages);
				expect(JSON.stringify(upstream.requests[3]!.body.messages)).toContain("queued while waiting");
			}
		} finally {
			off();
			intercept = undefined;
		}
	}, { timeout: 15_000 });

	test("the last selection wins, even when only the provider differs from the failing call", async () => {
		await api("PUT", "/configuration/providers/other", echoProviderBody(upstream.baseUrl, "Other"));
		const id = (await api("POST", "/sessions", { cwd: ws })).json.id as string;
		upstream.requests.length = 0;
		intercept = async () => {
			intercept = undefined;
			await api("PATCH", `/sessions/${id}`, { model: SELECTED.id });
			await api("PATCH", `/sessions/${id}`, { provider: "other", model: ECHO_MODEL.id });
			return unavailable();
		};
		await api("POST", `/sessions/${id}/messages`, { text: "switch twice" });
		await untilIdle(id);
		expect(requestModels()).toEqual([ECHO_MODEL.id, ECHO_MODEL.id]);
		const msgs = (await api("GET", `/sessions/${id}/messages`)).json.messages;
		expect(msgs.at(-1).message).toMatchObject({ provider: "other", model: ECHO_MODEL.id, stopReason: "stop" });
	});

	test("stopping during retry cancels the run, even if the selection changes afterwards", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws })).json.id as string;
		upstream.requests.length = 0;
		let waiting = false;
		const off = app.bus.subscribe((e) => { if (e.type === "run_retrying") waiting = true; }, id);
		intercept = unavailable;
		try {
			await api("POST", `/sessions/${id}/messages`, { text: "stop me" });
			for (let i = 0; i < 300 && !waiting; i++) await Bun.sleep(10);
			expect(waiting).toBe(true);
			expect((await api("POST", `/sessions/${id}/abort`)).json.aborted).toBe(true);
			await api("PATCH", `/sessions/${id}`, { model: SELECTED.id });
			await untilIdle(id);
			expect(requestModels()).toEqual([ECHO_MODEL.id]);
			const finished = app.bus.history({ sessionId: id, after: 0, limit: 100 }).find(e => e.type === "run_finished");
			expect(finished?.data).toMatchObject({ status: "aborted" });
		} finally {
			off();
			intercept = undefined;
		}
	});

	test("a permanent refusal is not sent to a new model", async () => {
		const id = (await api("POST", "/sessions", { cwd: ws })).json.id as string;
		upstream.requests.length = 0;
		intercept = async () => {
			await api("PATCH", `/sessions/${id}`, { model: SELECTED.id });
			return Response.json({ error: { message: "invalid request", type: "invalid_request_error" } }, { status: 400 });
		};
		try {
			await api("POST", `/sessions/${id}/messages`, { text: "permanent error" });
			await untilIdle(id);
			expect(requestModels()).toEqual([ECHO_MODEL.id]);
		} finally { intercept = undefined; }
	});

	test("a model picked during a reply is switched to when every key of the old connection cools down meanwhile", async () => {
		const body = { ...echoProviderBody(upstream.baseUrl, "Keyed"), authRequired: true, keys: [{ key: "sk-test-first-000000" }, { key: "sk-test-second-00000" }] };
		expect((await api("PUT", "/configuration/providers/keyed", body)).status).toBe(200);
		const create = async () => (await api("POST", "/sessions", { cwd: ws, provider: "keyed", model: ECHO_MODEL.id })).json.id as string;
		const id = await create();
		const other = await create();
		upstream.requests.length = 0;
		intercept = async (b) => {
			// Refused for good, so both keys cool down for minutes: longer than any backoff waits.
			if (JSON.stringify(b.messages).includes("use up the keys")) return Response.json({ error: { message: "invalid api key", type: "authentication_error" } }, { status: 401 });
			if (b.model !== ECHO_MODEL.id) return;
			await api("PATCH", `/sessions/${id}`, { provider: "echo", model: SELECTED.id });
			await api("POST", `/sessions/${other}/messages`, { text: "use up the keys" });
			await untilIdle(other);
		};
		try {
			await api("POST", `/sessions/${id}/messages`, { text: "!ls {}" });
			await untilIdle(id);
			// `id`'s first reply, the other session on each key, then `id` again: its second call never reached the keyed connection.
			expect(requestModels()).toEqual([ECHO_MODEL.id, ECHO_MODEL.id, ECHO_MODEL.id, SELECTED.id]);
			const last = (await api("GET", `/sessions/${id}/messages`)).json.messages.at(-1).message;
			expect(last).toMatchObject({ stopReason: "stop", provider: "echo", model: SELECTED.id });
		} finally { intercept = undefined; }
	});

	test("a manual selection during the fallback countdown wins over the configured fallback", async () => {
		await api("PUT", "/fallback-model", { model: { provider: "echo", model: FALLBACK.id } });
		const id = (await api("POST", "/sessions", { cwd: ws })).json.id as string;
		upstream.requests.length = 0;
		failPrimary = true;
		const off = app.bus.subscribe((e) => {
			if (e.type === "run_retrying" && (e.data as { reason?: string }).reason?.includes(FALLBACK.id)) {
				void api("PATCH", `/sessions/${id}`, { model: SELECTED.id });
			}
		}, id);
		try {
			await api("POST", `/sessions/${id}/messages`, { text: "prefer selection" });
			await untilIdle(id);
			expect(requestModels()).toEqual([ECHO_MODEL.id, ECHO_MODEL.id, ECHO_MODEL.id, SELECTED.id]);
		} finally {
			off();
			failPrimary = false;
			await api("PUT", "/fallback-model", { model: null });
		}
	}, { timeout: 15_000 });

	test("switches to the fallback model after repeated zero-output failures without changing the session model", async () => {
		expect((await api("PUT", "/fallback-model", { model: { provider: "echo", model: FALLBACK.id } })).status).toBe(200);
		const id = (await api("POST", "/sessions", { cwd: ws })).json.id as string;
		upstream.requests.length = 0;
		failPrimary = true;

		// DEFAULT_UPSTREAM_RETRY caps zero-output at 2 retries (2s + 4s) + 1s fallback delay (~7s total).
		await api("POST", `/sessions/${id}/messages`, { text: "recover via fallback" });
		await untilIdle(id);

		const reqModels = upstream.requests.filter((r) => r.path.endsWith("/chat/completions")).map((r) => r.body.model);
		expect(reqModels).toEqual([ECHO_MODEL.id, ECHO_MODEL.id, ECHO_MODEL.id, FALLBACK.id]);

		const msgs = (await api("GET", `/sessions/${id}/messages`)).json.messages as any[];
		const assistant = msgs.filter((m) => m.role === "assistant").map((m) => m.message);
		expect(assistant).toHaveLength(1);
		expect(assistant[0].stopReason).toBe("stop");
		expect(assistant[0].model).toBe(FALLBACK.id);
		expect(JSON.stringify(assistant[0].content)).toContain("Echo: recover via fallback");

		// The session still keeps its primary model and uses it on the next turn once healthy again.
		expect((await api("GET", `/sessions/${id}`)).json.model).toBe(ECHO_MODEL.id);
		failPrimary = false;
		upstream.requests.length = 0;
		await api("POST", `/sessions/${id}/messages`, { text: "back to primary" });
		await untilIdle(id);
		expect(upstream.requests.filter((r) => r.path.endsWith("/chat/completions")).map((r) => r.body.model)).toEqual([ECHO_MODEL.id]);
	}, { timeout: 20_000 });

	test("subagent delegate falls back on repeated zero-output failures too", async () => {
		expect((await api("PUT", "/fallback-model", { model: { provider: "echo", model: FALLBACK.id } })).status).toBe(200);
		const cwd = join(ws, "child-fallback");
		instructionFile(join(cwd, ".agents", "models", "a.md"), [ECHO_MODEL.id], "CHILD-A");
		instructionFile(join(cwd, ".agents", "models", "b.md"), [FALLBACK.id], "CHILD-B");
		const id = (await api("POST", "/sessions", { cwd })).json.id as string;
		upstream.requests.length = 0;
		failPrimary = true;
		await api("PATCH", `/sessions/${id}`, { model: FALLBACK.id });
		await api("PUT", "/configuration/delegate", { roles: "any", policy: "allowlist", models: [`echo/${ECHO_MODEL.id}`], maxConcurrent: 4, maxCalls: 12, maxTurns: 30 });
		// Parent runs on FALLBACK (so parent succeeds), and `!delegate` calls ECHO_MODEL which fails with zero-output and falls back to FALLBACK.
		await api("POST", `/sessions/${id}/messages`, { text: `!delegate {"role":"explore","task":"check files","model":"echo/${ECHO_MODEL.id}"}` });
		await untilIdle(id);

		const msgs = (await api("GET", `/sessions/${id}/messages`)).json.messages as any[];
		const toolRes = msgs.find((m) => m.role === "toolResult")?.message;
		expect(toolRes?.isError).toBe(false);
		expect(toolRes?.details?.model).toBe(`echo/${FALLBACK.id}`);
		expect(JSON.stringify(toolRes?.content)).toContain("Echo: check files");
		const attempts = chatRequests().map(systemOf).filter(prompt => prompt?.includes("You work for another agent"));
		expect(attempts[0]).toContain("CHILD-A");
		expect(attempts.at(-1)).toContain("CHILD-B");
		expect(attempts.at(-1)).not.toContain("CHILD-A");
		failPrimary = false;
	}, { timeout: 20_000 });

	test("model instructions follow the actual target: primary, fallback, reselection and delegate", async () => {
		const proj = join(ws, "instructions-targets");
		const models = join(proj, ".agents", "models");
		mkdirSync(models, { recursive: true });
		writeFileSync(join(proj, "AGENTS.md"), "PROJECT-COMMON-RULES");
		instructionFile(join(models, "common.md"), ["*"], "MODEL-COMMON-RULES");
		instructionFile(join(models, "primary.md"), [ECHO_MODEL.id], "PRIMARY-ONLY-RULES");
		instructionFile(join(models, "fallback.md"), [FALLBACK.id], "FALLBACK-ONLY-RULES");
		instructionFile(join(models, "selected.md"), [SELECTED.id], "SELECTED-ONLY-RULES");
		const id = (await api("POST", "/sessions", { cwd: proj })).json.id as string;
		/** Every send starts from a clean request log, so "last request for X" is this turn. */
		const send = async (text: string) => {
			upstream.requests.length = 0;
			expect((await api("POST", `/sessions/${id}/messages`, { text })).status).toBe(202);
			await untilIdle(id);
		};
		expect((await api("PUT", "/fallback-model", { model: { provider: "echo", model: FALLBACK.id } })).status).toBe(200);
		try {
			// The primary gets the common files plus its own body, and nothing of the other models.
			await send("primary target");
			const primary = systemFor("primary target", ECHO_MODEL.id);
			for (const text of ["PROJECT-COMMON-RULES", "MODEL-COMMON-RULES", "PRIMARY-ONLY-RULES"]) expect(primary).toContain(text);
			expect(primary).not.toContain("FALLBACK-ONLY-RULES");
			expect(primary).not.toContain("SELECTED-ONLY-RULES");
			// The context API renders the very prompt the upstream received.
			expect((await api("GET", `/sessions/${id}/context`)).json.effectiveSystemPrompt).toBe(primary);

			// The fallback carries its own body, never the failing primary's; the session keeps its model.
			failPrimary = true;
			await send("fallback target");
			const fallback = systemFor("fallback target", FALLBACK.id);
			expect(fallback).toContain("MODEL-COMMON-RULES");
			expect(fallback).toContain("FALLBACK-ONLY-RULES");
			expect(fallback).not.toContain("PRIMARY-ONLY-RULES");
			// The failed attempts in the same turn were still addressed to the primary target.
			expect(systemFor("fallback target", ECHO_MODEL.id)).toContain("PRIMARY-ONLY-RULES");
			expect((await api("GET", `/sessions/${id}`)).json.model).toBe(ECHO_MODEL.id);

			// Healthy again: the primary is restored, with its own instructions.
			failPrimary = false;
			await send("primary restored");
			const restored = systemFor("primary restored", ECHO_MODEL.id);
			expect(restored).toContain("PRIMARY-ONLY-RULES");
			expect(restored).not.toContain("FALLBACK-ONLY-RULES");

			// Switching the selection switches the instructions, and switching back restores them.
			expect((await api("PATCH", `/sessions/${id}`, { model: SELECTED.id })).status).toBe(200);
			await send("selected target");
			const selected = systemFor("selected target", SELECTED.id);
			expect(selected).toContain("MODEL-COMMON-RULES");
			expect(selected).toContain("SELECTED-ONLY-RULES");
			expect(selected).not.toContain("PRIMARY-ONLY-RULES");
			expect((await api("PATCH", `/sessions/${id}`, { model: ECHO_MODEL.id })).status).toBe(200);
			await send("primary again");
			const again = systemFor("primary again", ECHO_MODEL.id);
			expect(again).toContain("PRIMARY-ONLY-RULES");
			expect(again).not.toContain("SELECTED-ONLY-RULES");

			// A subagent on another target keeps its role prompt and never receives the parent-only instructions.
			expect((await api("PUT", "/configuration/delegate", { roles: "any", policy: "allowlist", models: [`echo/${SELECTED.id}`], maxConcurrent: 4, maxCalls: 12, maxTurns: 30 })).status).toBe(200);
			await send(`!delegate {"role":"explore","task":"inspect instructions","model":"echo/${SELECTED.id}"}`);
			// A subagent prompt always names its role and working directory, whatever the role file says.
			const delegated = chatRequests(SELECTED.id).map((r) => systemOf(r))
				.filter((s) => !!s && s.includes("You work for another agent") && s.includes(`Working directory: ${proj}`)) as string[];
			expect(delegated).toHaveLength(1);
			expect(delegated[0]).toContain("You work for another agent");
			// Common rules and the selected model’s rules accompany the role.
			expect(delegated[0]).not.toBe(primary);
			for (const text of ["PROJECT-COMMON-RULES", "MODEL-COMMON-RULES", "SELECTED-ONLY-RULES"]) expect(delegated[0]).toContain(text);
			expect(delegated[0]).not.toContain("PRIMARY-ONLY-RULES");
			const toolRes = ((await api("GET", `/sessions/${id}/messages`)).json.messages as any[]).find((m) => m.role === "toolResult")?.message;
			expect(toolRes?.isError).toBe(false);
			expect(toolRes?.details?.model).toBe(`echo/${SELECTED.id}`);
		} finally {
			failPrimary = false;
			await api("PUT", "/configuration/delegate", { roles: "any", policy: "defined", models: [], maxConcurrent: 4, maxCalls: 12, maxTurns: 30 });
			await api("PUT", "/fallback-model", { model: null });
		}
	}, { timeout: 30_000 });

	test("creating, editing or deleting a nonmatching model file leaves the actual system prompt untouched", async () => {
		const proj = join(ws, "instructions-cache");
		const models = join(proj, ".agents", "models");
		mkdirSync(models, { recursive: true });
		writeFileSync(join(proj, "AGENTS.md"), "CACHE-PROJECT-RULES");
		instructionFile(join(models, "primary.md"), [ECHO_MODEL.id], "CACHE-PRIMARY-V1");
		const id = (await api("POST", "/sessions", { cwd: proj })).json.id as string;
		const send = async (text: string) => {
			expect((await api("POST", `/sessions/${id}/messages`, { text })).status).toBe(202);
			await untilIdle(id);
		};
		await send("cache baseline");
		const baseline = systemFor("cache baseline", ECHO_MODEL.id);
		expect(baseline).toContain("CACHE-PRIMARY-V1");
		// Files for another model are dropped, so the cached prefix must stay byte-identical.
		const unrelated = join(models, "other.md");
		instructionFile(unrelated, [SELECTED.id], "CACHE-OTHER-V1");
		await send("create unrelated");
		expect(systemFor("create unrelated", ECHO_MODEL.id)).toBe(baseline);
		instructionFile(unrelated, [SELECTED.id], "CACHE-OTHER-V2");
		await send("edit unrelated");
		expect(systemFor("edit unrelated", ECHO_MODEL.id)).toBe(baseline);
		rmSync(unrelated);
		await send("delete unrelated");
		expect(systemFor("delete unrelated", ECHO_MODEL.id)).toBe(baseline);
		expect((await api("GET", `/sessions/${id}/context`)).json.effectiveSystemPrompt).toBe(baseline);
		// A matching edit does reach the model, and reverting it restores the exact prefix.
		instructionFile(join(models, "primary.md"), [ECHO_MODEL.id], "CACHE-PRIMARY-V2");
		await send("edit matching");
		const edited = systemFor("edit matching", ECHO_MODEL.id);
		expect(edited).toContain("CACHE-PRIMARY-V2");
		expect(edited).not.toContain("CACHE-PRIMARY-V1");
		expect((await api("GET", `/sessions/${id}/context`)).json.effectiveSystemPrompt).toBe(edited);
		instructionFile(join(models, "primary.md"), [ECHO_MODEL.id], "CACHE-PRIMARY-V1");
		await send("revert matching");
		expect(systemFor("revert matching", ECHO_MODEL.id)).toBe(baseline);
		upstream.requests.length = 0;
		expect((await api("POST", `/sessions/${id}/compact`, {})).status).toBe(200);
		expect(JSON.stringify(upstream.requests.map(r => r.body.messages))).not.toContain("CACHE-PRIMARY-V1");
		instructionFile(join(models, "primary.md"), [SELECTED.id], "SELECTED-AFTER-COMPACTION");
		await api("PATCH", `/sessions/${id}`, { model: SELECTED.id });
		await send("compacted target");
		const compacted = systemFor("compacted target", SELECTED.id);
		expect(compacted).toContain("SELECTED-AFTER-COMPACTION");
		expect(compacted).not.toContain("CACHE-PRIMARY-V1");
		expect(JSON.stringify((await api("GET", `/sessions/${id}/messages`)).json.messages)).not.toContain("SELECTED-AFTER-COMPACTION");
	}, { timeout: 20_000 });
});
