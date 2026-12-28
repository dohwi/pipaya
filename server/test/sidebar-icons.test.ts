import { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp, type App } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import { checkIcon, folderIcon, folderIconKey, oneCharacter } from "../src/shared/sidebar-icons.ts";
import { ECHO_MODEL, echoProviderBody, startEchoUpstream } from "./support/openai-upstream.ts";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
let app: App, cfg: Config, dir = "", ws = "", repo = "", lone = "", upstream: ReturnType<typeof startEchoUpstream>;
const api = async (method: any, url: string, payload?: unknown) => {
	const r = await app.server.inject({ method, url, headers: { authorization: "Bearer t" }, ...(payload === undefined ? {} : { payload: payload as any }) });
	return { status: r.statusCode, json: r.headers["content-type"]?.toString().includes("json") ? r.json() : undefined };
};
const set = (key: string, icon: unknown) => api("PUT", "/sidebar/icons", { key, icon });
const icons = async () => (await api("GET", "/sidebar/icons")).json.icons;
const events = () => app.bus.history({ after: 0, limit: 500 }).filter((e) => e.type === "sidebar_icons_updated").length;
const start = async () => { app = await buildApp(cfg, { strictResponses: true, extensionDirs: [], home: join(dir, "home") }); };
let sid = "";
const tool = async (args: unknown, name = "sidebar") => {
	await api("POST", `/sessions/${sid}/messages`, { text: `!${name} ${JSON.stringify(args)}` });
	for (let i = 0; i < 400 && (await api("GET", `/sessions/${sid}/status`)).json.running; i++) await Bun.sleep(25);
	const last = (await api("GET", `/sessions/${sid}/messages`)).json.messages.filter((m: any) => m.message.role === "toolResult").at(-1).message;
	return { text: last.content.map((c: any) => c.text ?? "").join(""), error: !!last.isError };
};

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), "pipaya-sidebar-icons-"));
	ws = join(dir, "ws"); repo = join(ws, "repo"); lone = join(ws, "lone");
	mkdirSync(join(repo, ".git"), { recursive: true });
	writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
	mkdirSync(join(repo, "sub"));
	mkdirSync(lone);
	upstream = startEchoUpstream();
	cfg = { host: "0.0.0.0", port: 0, dataDir: dir, dbPath: join(dir, "t.db"), token: "t", workspaceRoot: ws, logLevel: "silent" };
	await start();
	await api("PUT", "/configuration/providers/echo", echoProviderBody(upstream.baseUrl));
	await api("PUT", "/configuration/defaults", { provider: "echo", model: ECHO_MODEL.id });
	sid = (await api("POST", "/sessions", { cwd: join(repo, "sub") })).json.id;
});
beforeEach(async () => { for (const k of Object.keys(await icons())) await set(k, null); });
afterAll(async () => { await app.close(); upstream.stop(); rmSync(dir, { recursive: true, force: true }); });

test("one letter or emoji, a known colour, an uploaded picture", () => {
	for (const ok of ["a", "홈", "👨‍👩‍👧", "🇰🇷", "#"]) expect(oneCharacter(` ${ok} `)).toBe(ok);
	for (const bad of ["", "  ", "ab", "🛒🛒", "\u200b"]) expect(oneCharacter(bad)).toBeNull();
	expect(oneCharacter("홈".normalize("NFD"))).toBe("홈");
	for (const bad of [null, [], {}, { text: "ab" }, { color: "constructor" }, { image: "http://x/a.png" }, { image: "img:0123456789abcdef", text: "a" }, { text: "a", url: "x" }]) expect(checkIcon(bad)).toHaveProperty("problem");
});

test("a main checkout shares its project's icon; a worktree may have its own", () => {
	const main = { root: "/r", top: "/r", main: true }, tree = { root: "/r", top: "/r-fix", main: false };
	expect(folderIconKey("/r", main)).toBe("/r");
	expect(folderIconKey("/link", { root: "/r", top: "/link", main: true })).toBe("/r");
	expect(folderIconKey("/r-fix", tree)).toBe("/r-fix");
	expect(folderIcon({ "/r": { text: "R" } }, "/r-fix", tree)).toEqual({ text: "R" });
	expect(folderIcon({ "/r": { text: "R" }, "/r-fix": { text: "F" } }, "/r-fix", tree)).toEqual({ text: "F" });
	expect(folderIcon({ "/r": { text: "R" } }, "/other", null)).toBeUndefined();
});

test("set, tell every client, survive a restart and a client replacing the sidebar setting, reset", async () => {
	const before = events();
	expect((await set(lone, { text: "🛒", color: "green" })).json.icons).toEqual({ [lone]: { text: "🛒", color: "green" } });
	expect(events()).toBe(before + 1);
	await api("PUT", "/client-settings/sidebar", { value: { pinnedDirs: [lone] } });
	await app.close();
	await start();
	expect(await icons()).toEqual({ [lone]: { text: "🛒", color: "green" } });
	expect((await set(lone, null)).json.icons).toEqual({});
});

test("a hand-made project's picture survives a server restart and image cleanup", async () => {
	const project = { id: "custom1", name: "Group", dirs: [repo, lone] };
	const key = `manual:${project.id}`;
	await api("PUT", "/client-settings/sidebar", { value: { projects: [project] } });
	const { icon } = (await api("POST", "/configuration/icons", { data: PNG.toString("base64") })).json;
	expect((await set(key, { image: icon })).status).toBe(200);
	await app.close();
	const db = new Database(cfg.dbPath);
	db.exec("UPDATE model_icons SET created_at = 0");
	db.close();
	await start();
	await set(lone, { text: "L" });
	expect((await icons())[key]).toEqual({ image: icon });
	expect((await api("GET", `/configuration/icons/${icon.slice(4)}`)).status).toBe(200);
});

test("refuses bad icons, keys and pictures that were never uploaded", async () => {
	for (const [key, icon] of [[lone, { text: "ab" }], [lone, {}], [lone, { image: "img:ffffffffffffffff" }], ["rel", { text: "a" }], [`${ws}/../ws/lone`, { text: "a" }], [join(ws, "none"), { text: "a" }], ["manual:a/b", { text: "a" }]] as const) expect((await set(key, icon)).status).toBe(400);
	expect(await icons()).toEqual({});
});

test("a picture that claims too many pixels is refused before decoding", async () => {
	const bomb = Buffer.from(PNG);
	bomb.writeUInt32BE(60_000, 16);
	bomb.writeUInt32BE(60_000, 20);
	expect((await api("POST", "/configuration/icons", { data: bomb.toString("base64") })).status).toBe(400);
});

test("icons go with a dissolved project and a deleted folder, not with a rename or regrouping", async () => {
	const gone = join(ws, "gone");
	mkdirSync(gone);
	const project = { id: "p1", name: "One", dirs: [repo, lone] };
	await api("PUT", "/client-settings/sidebar", { value: { projects: [project] } });
	await set("manual:p1", { color: "red" });
	await set(gone, { text: "G" });
	await set(lone, { text: "L" });
	await api("PUT", "/client-settings/sidebar", { value: { projects: [{ ...project, name: "Two", dirs: [repo, lone, gone] }] } });
	expect(Object.keys(await icons()).sort()).toEqual([gone, lone, "manual:p1"].sort());
	await api("PUT", "/client-settings/sidebar", { value: {} });
	rmSync(gone, { recursive: true });
	expect(await icons()).toEqual({ [lone]: { text: "L" } });
	mkdirSync(gone);
	expect(await icons()).toEqual({ [lone]: { text: "L" } });
});

test("a used picture is not pruned, an unused one is", async () => {
	const { icon } = (await api("POST", "/configuration/icons", { data: PNG.toString("base64") })).json;
	await set(lone, { image: icon });
	const db = new Database(cfg.dbPath);
	db.exec("PRAGMA busy_timeout = 2000; UPDATE model_icons SET created_at = 0");
	db.close();
	await set(repo, { text: "R" });
	expect((await api("GET", `/configuration/icons/${icon.slice(4)}`)).status).toBe(200);
	await set(lone, null);
	expect((await api("GET", `/configuration/icons/${icon.slice(4)}`)).status).toBe(404);
});

test("the sidebar tool sets, changes, shows and resets the same icons", async () => {
	await api("PUT", "/client-settings/sidebar", { value: { projects: [{ id: "p1", name: "One", dirs: [repo, lone] }] } });
	expect((await tool({ action: "set_icon", project: "One", text: "1" })).error).toBe(false);
	await tool({ action: "set_icon", project: "p1", color: "blue" });
	await tool({ action: "set_icon", dir: repo, text: "R" });
	expect(await icons()).toEqual({ "manual:p1": { text: "1", color: "blue" }, [repo]: { text: "R" } });
	expect((await tool({ action: "show" })).text).toContain("manual:p1 → 1 blue");
	await tool({ action: "reset_icon", project: repo });
	await tool({ action: "reset_icon", project: "One" });
	expect(await icons()).toEqual({});
	for (const bad of [{ dir: lone }, { text: "a" }, { dir: lone, project: "One", text: "a" }, { dir: lone, text: "ab" }, { project: lone, text: "a" }]) expect((await tool({ action: "set_icon", ...bad })).error).toBe(true);
	expect(await icons()).toEqual({});
});

test("the sidebar tool sets a built-in shape as a picture", async () => {
	expect(await tool({ action: "set_icon", dir: lone, shape: "rocket", color: "green" })).toMatchObject({ error: false });
	expect((await icons())[lone]).toMatchObject({ shape: "rocket", color: "green" });
	const green = (await icons())[lone].image;
	for (const bad of [{ shape: "rocket" }, { image: green, color: "green" }, { image: green, shape: "constructor" }, { image: green, shape: "rocket", text: "X" }]) expect(checkIcon(bad)).toHaveProperty("problem");
	await tool({ action: "set_icon", dir: lone, text: "X" });
	expect((await icons())[lone]).toEqual({ text: "X" });
	expect(green).toMatch(/^img:/);
	await tool({ action: "set_icon", dir: lone, shape: "rocket" });
	expect((await icons())[lone].image).not.toBe(green);
	const before = await icons();
	for (const bad of [{ shape: "nope" }, { shape: "star", color: "nope" }, { shape: "star", text: "a" }, { shape: "star", image: "../logo.png" }]) expect((await tool({ action: "set_icon", dir: lone, ...bad })).error).toBe(true);
	expect((await tool({ action: "set_icon", dir: lone, shape: "nope" })).text).toContain("database");
	expect(await icons()).toEqual(before);
});

test("server_settings in a real session takes item pictures from that session's repository only", async () => {
	await api("PUT", "/mcp", { servers: [{ name: "search", enabled: false, transport: "http", url: "https://example.org" }] });
	writeFileSync(join(repo, "mcp.png"), PNG);
	writeFileSync(join(lone, "other.png"), PNG);
	const set = (values: object) => tool({ action: "set", section: "icons", values: { kind: "mcp", id: "search", ...values } }, "server_settings");
	const file = join(dir, "icons", "mcp", "search.png");
	expect((await set({ image: join(lone, "other.png") })).error).toBe(true);
	expect(existsSync(file)).toBe(false);
	expect(await set({ image: "../mcp.png" })).toMatchObject({ error: false });
	expect(existsSync(file)).toBe(true);
	expect(await set({ auto: true })).toMatchObject({ error: false });
	expect(existsSync(file)).toBe(false);
});

test("the tool only takes pictures from its own folder or repository, and no SVG", async () => {
	writeFileSync(join(repo, "logo.png"), PNG);
	writeFileSync(join(lone, "secret.png"), PNG);
	writeFileSync(join(repo, "x.svg"), "<svg xmlns='http://www.w3.org/2000/svg'><script>1</script></svg>");
	symlinkSync(join(lone, "secret.png"), join(repo, "link.png"));
	for (const image of [join(lone, "secret.png"), "../link.png", "../x.svg", "../none.png", ".."]) expect((await tool({ action: "set_icon", dir: lone, image })).error).toBe(true);
	expect(await icons()).toEqual({});
	expect(await tool({ action: "set_icon", dir: lone, image: "../logo.png" })).toMatchObject({ error: false });
	expect((await icons())[lone].image).toMatch(/^img:/);
});

test("a transparent picture keeps its transparency when it is shrunk into an icon", async () => {
	const { PhotonImage } = await import("@silvia-odwyer/photon-node");
	// Opaque noise in the middle, a cut-out border: JPEG would turn the border into a solid box.
	const side = 200;
	const px = new Uint8Array(side * side * 4);
	let x = 987;
	for (let y = 0; y < side; y++) for (let i = 0; i < side; i++) {
		const at = (y * side + i) * 4;
		x = (Math.imul(x, 1103515245) + 12345) >>> 0;
		px[at] = x >>> 8; px[at + 1] = x >>> 16; px[at + 2] = x >>> 24;
		px[at + 3] = i > 10 && i < side - 11 && y > 10 && y < side - 11 ? 255 : 0;
	}
	writeFileSync(join(repo, "cutout.png"), Buffer.from(new PhotonImage(px, side, side).get_bytes()));
	expect(await tool({ action: "set_icon", dir: lone, image: "../cutout.png" })).toMatchObject({ error: false });
	const { image } = (await icons())[lone];
	const served = await app.server.inject({ method: "GET", url: `/configuration/icons/${image.slice(4)}`, headers: { authorization: "Bearer t" } });
	expect(served.headers["content-type"]).toBe("image/png");

	mkdirSync(join(lone, ".agents"));
	writeFileSync(join(lone, ".agents", "icon.png"), Buffer.from(new PhotonImage(px, side, side).get_bytes()));
	const file = await app.server.inject({ method: "GET", url: `/sidebar/icon-file?dir=${encodeURIComponent(lone)}`, headers: { authorization: "Bearer t" } });
	expect(file.headers["content-type"]).toBe("image/png");
	rmSync(join(lone, ".agents"), { recursive: true });
});

test("a folder's .agents/icon.png is served small, follows edits, and never leaves the workspace or carries SVG", async () => {
	const read = (d: string) => app.server.inject({ method: "GET", url: `/sidebar/icon-file?dir=${encodeURIComponent(d)}`, headers: { authorization: "Bearer t" } });
	const file = join(lone, ".agents", "icon.png");
	expect((await read(lone)).statusCode).toBe(204);
	mkdirSync(join(lone, ".agents"));
	writeFileSync(file, PNG);
	const ok = await read(lone);
	expect(ok.statusCode).toBe(200);
	expect(ok.headers["content-type"]).toBe("image/png");
	expect(await icons()).toEqual({}); // nothing is stored as a chosen icon
	writeFileSync(file, "<svg xmlns='http://www.w3.org/2000/svg'><script>1</script></svg>");
	expect((await read(lone)).statusCode).toBe(204);
	rmSync(file);
	mkdirSync(file);
	expect((await read(lone)).statusCode).toBe(204);
	rmSync(file, { recursive: true });
	for (const bad of ["rel", `${ws}/../ws/lone`]) expect((await read(bad)).statusCode).toBe(400);
	const outside = join(dir, "outside.png");
	writeFileSync(outside, PNG);
	symlinkSync(outside, file);
	expect((await read(lone)).statusCode).toBe(200);
	await app.close();
	cfg.restrictWorkspace = true;
	await start();
	try {
		expect((await read(lone)).statusCode).toBe(204);
		expect((await read(dir)).statusCode).toBe(400);
	} finally {
		await app.close();
		delete cfg.restrictWorkspace;
		await start();
		rmSync(join(lone, ".agents"), { recursive: true });
	}
});
