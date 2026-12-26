import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { DEFAULT_DEVICE_TOKEN_IDLE_DAYS, DeviceTokens } from "../src/device-tokens.ts";
import { TerminalManager } from "../src/terminals.ts";

const DAY = 24 * 3600_000;
let dir: string;
let db: Database;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "pipaya-device-expiry-"));
	db = openDb(join(dir, "db.sqlite"));
});
afterEach(() => {
	db.close();
	rmSync(dir, { recursive: true, force: true });
});

describe("a paired device that stops connecting", () => {
	test("a first use at time zero is recorded, and revocation clears the recent-use cache", () => {
		const devices = new DeviceTokens(db, () => 0);
		const { id } = devices.issue("Phone");
		expect(devices.touch(id)).toBe(true);
		expect(devices.list()[0]?.lastUsedAt).toBe(0);
		devices.revoke(id);
		expect(devices.touch(id)).toBe(false);
	});
	test("loses its access after the idle time, counted from its last use", () => {
		let now = 1_000_000;
		const devices = new DeviceTokens(db, () => now, 30);
		const { id, token } = devices.issue("Phone");
		now += 29 * DAY;
		expect(devices.verify(token)).toBe(id); // used on day 29: the count starts over
		now += 29 * DAY;
		expect(devices.verify(token)).toBe(id);
		now += 30 * DAY;
		expect(devices.verify(token)).toBeNull();
		// gone for good, not only refused this once
		now -= 30 * DAY;
		expect(devices.verify(token)).toBeNull();
		expect(devices.has(id)).toBe(false);
	});
	test("a device that was paired and never connected expires from its pairing", () => {
		let now = 0;
		const devices = new DeviceTokens(db, () => now, 30);
		const { token } = devices.issue("Never used");
		now = 30 * DAY - 1;
		expect(devices.list().length).toBe(1);
		now = 30 * DAY;
		expect(devices.list()).toEqual([]); // the list does not show a device that can no longer get in
		expect(devices.verify(token)).toBeNull();
	});
	test("only the idle device goes; its open connections are hung up", () => {
		let now = 0;
		const devices = new DeviceTokens(db, () => now, 30);
		const idle = devices.issue("Idle");
		const busy = devices.issue("Busy");
		let closed = 0;
		const socket = { destroy: () => void closed++, once: () => {} } as unknown as import("node:net").Socket;
		devices.track(idle.id, socket);
		now = 20 * DAY;
		expect(devices.verify(busy.token)).toBe(busy.id);
		now = 31 * DAY;
		expect(devices.list().map((d) => d.name)).toEqual(["Busy"]);
		expect(closed).toBe(1);
		expect(devices.verify(busy.token)).toBe(busy.id);
	});
	test("asking whether a device still has access applies the limit, and is not a use of it", () => {
		let now = 0;
		const devices = new DeviceTokens(db, () => now, 30);
		const revoked: string[] = [];
		devices.onRevoke((id) => revoked.push(id));
		const { id } = devices.issue("Phone");
		now = 30 * DAY - 1;
		expect(devices.has(id)).toBe(true);
		now = 30 * DAY;
		expect(devices.has(id)).toBe(false);
		expect(devices.has(id)).toBe(false);
		expect(revoked).toEqual([id]); // whoever keeps something for the device hears about it, once
	});
	test("a sweep hangs up the open connections of idle devices without any request", () => {
		let now = 0;
		const devices = new DeviceTokens(db, () => now, 30);
		const idle = devices.issue("Idle");
		const busy = devices.issue("Busy");
		const closed: string[] = [];
		const socket = (name: string) => ({ destroy: () => void closed.push(name), once: () => {} }) as unknown as import("node:net").Socket;
		devices.track(idle.id, socket("idle"));
		devices.track(busy.id, socket("busy"));
		now = 20 * DAY;
		devices.verify(busy.token);
		devices.expireIdle();
		expect(closed).toEqual([]);
		now = 30 * DAY;
		devices.expireIdle();
		expect(closed).toEqual(["idle"]);
	});
	test("one clean-up that fails does not keep the other idle devices in", () => {
		let now = 0;
		const devices = new DeviceTokens(db, () => now, 30);
		const cleaned: string[] = [];
		devices.onRevoke(() => { throw new Error("broken"); });
		devices.onRevoke((id) => void cleaned.push(id));
		const ids = [devices.issue("One").id, devices.issue("Two").id];
		now = 30 * DAY;
		const said = spyOn(console, "error").mockImplementation(() => {});
		try { devices.expireIdle(); } finally { said.mockRestore(); }
		expect(cleaned.sort()).toEqual(ids.sort());
		expect(devices.list()).toEqual([]);
	});
	test("0 keeps a device for ever", () => {
		let now = 0;
		const devices = new DeviceTokens(db, () => now, 0);
		const { id, token } = devices.issue("Old tablet");
		now = 5000 * DAY;
		devices.expireIdle();
		expect(devices.has(id)).toBe(true);
		expect(devices.list().length).toBe(1);
		expect(devices.verify(token)).toBe(id);
	});
	test("a server with the idle limit disabled retains older pairings on startup", async () => {
		const devices = new DeviceTokens(db);
		const idle = devices.issue("Idle");
		const busy = devices.issue("Busy");
		db.query("UPDATE device_tokens SET last_used_at = ? WHERE id = ?").run(Date.now() - 91 * DAY, idle.id);
		db.query("UPDATE device_tokens SET last_used_at = ? WHERE id = ?").run(Date.now() - 89 * DAY, busy.id);
		const app = await buildApp({ deviceTokenIdleDays: 0, host: "127.0.0.1", port: 0, dataDir: dir, dbPath: join(dir, "db.sqlite"), token: "admin", workspaceRoot: dir, logLevel: "silent" }, { builtinSkills: false, extensionDirs: [], pushTransports: {} });
		try {
			expect(new Set(db.query("SELECT id FROM device_tokens").all())).toEqual(new Set([{ id: idle.id }, { id: busy.id }]));
		} finally {
			await app.close();
		}
	});
	test("a server that starts drops the devices that went idle while nobody asked", async () => {
		const devices = new DeviceTokens(db);
		const idle = devices.issue("Idle");
		const busy = devices.issue("Busy");
		db.query("UPDATE device_tokens SET last_used_at = ? WHERE id = ?").run(Date.now() - 91 * DAY, idle.id);
		db.query("UPDATE device_tokens SET last_used_at = ? WHERE id = ?").run(Date.now() - 89 * DAY, busy.id);
		const app = await buildApp({ host: "127.0.0.1", port: 0, dataDir: dir, dbPath: join(dir, "db.sqlite"), token: "admin", workspaceRoot: dir, logLevel: "silent" }, { builtinSkills: false, extensionDirs: [], pushTransports: {} });
		try {
			expect(db.query("SELECT id FROM device_tokens").all()).toEqual([{ id: busy.id }]);
		} finally {
			await app.close();
		}
	});
	test("commands over an open WebSocket count as use; one sent after the limit is not carried out", async () => {
		const start = Date.now();
		const app = await buildApp({ host: "127.0.0.1", port: 0, dataDir: dir, dbPath: join(dir, "db.sqlite"), token: "admin", workspaceRoot: dir, logLevel: "silent" }, { builtinSkills: false, extensionDirs: [], pushTransports: {} });
		let ws: WebSocket | undefined;
		try {
			const { token } = new DeviceTokens(db).issue("Robot");
			const base = await app.server.listen({ host: "127.0.0.1", port: 0 });
			ws = new WebSocket(`${base.replace("http", "ws")}/ws?token=${token}`);
			const acks: number[] = [];
			ws.onmessage = (m) => { const f = JSON.parse(String(m.data)); if (f.type === "ack") acks.push(f.id); };
			const closed = new Promise<string>((resolve) => { ws!.onclose = () => resolve("closed"); });
			await new Promise((resolve, reject) => { ws!.onopen = resolve; ws!.onerror = reject; });
			const ping = async (id: number, days: number) => {
				setSystemTime(start + days * DAY);
				ws!.send(JSON.stringify({ op: "ping", id }));
				for (let i = 0; i < 200 && !acks.includes(id); i++) await Bun.sleep(10);
			};
			await ping(1, 60);
			await ping(2, 120);
			expect(acks).toEqual([1, 2]);
			setSystemTime(start + 210 * DAY);
			ws.send(JSON.stringify({ op: "ping", id: 3 }));
			expect(await Promise.race([closed, Bun.sleep(5000).then(() => "still open")])).toBe("closed");
			expect(acks).toEqual([1, 2]);
			expect(db.query("SELECT id FROM device_tokens").all()).toEqual([]);
		} finally {
			setSystemTime();
			ws?.close();
			await app.close();
		}
	}, 15_000);
	test("so does typing in a terminal; what is typed after the limit does not reach the shell", async () => {
		const start = Date.now();
		const app = await buildApp({ host: "127.0.0.1", port: 0, dataDir: dir, dbPath: join(dir, "db.sqlite"), token: "admin", workspaceRoot: dir, logLevel: "silent", terminals: true }, { builtinSkills: false, extensionDirs: [], pushTransports: {} });
		const written: string[] = [];
		let ws: WebSocket | undefined;
		try {
			const { token } = new DeviceTokens(db).issue("Robot");
			const base = await app.server.listen({ host: "127.0.0.1", port: 0 });
			const made = await (await fetch(`${base}/terminals`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}" })).json() as { id: string };
			const write = spyOn(TerminalManager.prototype, "write").mockImplementation((_id, data) => { written.push(data); });
			try {
				ws = new WebSocket(`${base.replace("http", "ws")}/terminals/${made.id}/ws?token=${token}`);
				const closed = new Promise<string>((resolve) => { ws!.onclose = () => resolve("closed"); });
				await new Promise((resolve, reject) => { ws!.onopen = resolve; ws!.onerror = reject; });
				const type = async (data: string, days: number) => {
					setSystemTime(start + days * DAY);
					ws!.send(JSON.stringify({ type: "input", data }));
					for (let i = 0; i < 200 && !written.includes(data); i++) await Bun.sleep(10);
				};
				await type("a", 60);
				await type("b", 120);
				expect(written).toEqual(["a", "b"]);
				setSystemTime(start + 210 * DAY);
				ws.send(JSON.stringify({ type: "input", data: "c" }));
				expect(await Promise.race([closed, Bun.sleep(5000).then(() => "still open")])).toBe("closed");
				expect(written).toEqual(["a", "b"]);
			} finally { write.mockRestore(); }
		} finally {
			setSystemTime();
			ws?.close();
			await app.close();
		}
	}, 15_000);
	test("a terminal whose access cannot be checked is closed, and what was typed does not reach the shell", async () => {
		const app = await buildApp({ host: "127.0.0.1", port: 0, dataDir: dir, dbPath: join(dir, "db.sqlite"), token: "admin", workspaceRoot: dir, logLevel: "silent", terminals: true }, { builtinSkills: false, extensionDirs: [] });
		const written: string[] = [];
		let ws: WebSocket | undefined;
		try {
			const { token } = new DeviceTokens(db).issue("Robot");
			const base = await app.server.listen({ host: "127.0.0.1", port: 0 });
			const made = await (await fetch(`${base}/terminals`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}" })).json() as { id: string };
			ws = new WebSocket(`${base.replace("http", "ws")}/terminals/${made.id}/ws?token=${token}`);
			const closed = new Promise<number>((resolve) => { ws!.onclose = (e) => resolve(e.code); });
			await new Promise((resolve, reject) => { ws!.onopen = resolve; ws!.onerror = reject; });
			const write = spyOn(TerminalManager.prototype, "write").mockImplementation((_id, data) => { written.push(data); });
			const touch = spyOn(DeviceTokens.prototype, "touch").mockImplementation(() => { throw new Error("database is locked"); });
			try {
				ws.send(JSON.stringify({ type: "input", data: "a" }));
				expect(await Promise.race([closed, Bun.sleep(5000).then(() => "still open")])).toBe(1011);
				expect(written).toEqual([]);
			} finally { touch.mockRestore(); write.mockRestore(); }
		} finally {
			setSystemTime();
			ws?.close();
			await app.close();
		}
	}, 15_000);
	test("the setting: 90 days unless PIPAYA_DEVICE_TOKEN_IDLE_DAYS says otherwise", () => {
		const env = { PIPAYA_DATA_DIR: dir, PIPAYA_TOKEN: "device-expiry-test-token-0123456789" };
		expect(DEFAULT_DEVICE_TOKEN_IDLE_DAYS).toBe(90);
		expect(loadConfig(env).deviceTokenIdleDays).toBe(DEFAULT_DEVICE_TOKEN_IDLE_DAYS);
		expect(loadConfig({ ...env, PIPAYA_DEVICE_TOKEN_IDLE_DAYS: "7" }).deviceTokenIdleDays).toBe(7);
		expect(loadConfig({ ...env, PIPAYA_DEVICE_TOKEN_IDLE_DAYS: "0" }).deviceTokenIdleDays).toBe(0);
		expect(loadConfig({ ...env, PIPAYA_DEVICE_TOKEN_IDLE_DAYS: "-3" }).deviceTokenIdleDays).toBe(0);
		expect(loadConfig({ ...env, PIPAYA_DEVICE_TOKEN_IDLE_DAYS: "soon" }).deviceTokenIdleDays).toBe(DEFAULT_DEVICE_TOKEN_IDLE_DAYS);
	});
});
