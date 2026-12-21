import { describe, expect, test } from "bun:test";
import { isExtensionForbiddenClientPath } from "../src/lib/api";
import {
	buildClientTransfer,
	mergeTransferServers,
	parseClientTransfer,
	replaceTransferServers,
} from "../src/lib/client-transfer";
import { backupServers, restoreServers } from "../src/lib/server-backup";
import type { Server } from "../src/lib/store-model";

const sampleServers: Server[] = [
	{ id: "local-1", name: "이 PC", baseUrl: "http://127.0.0.1:8788", token: "local-secret", local: true },
	{ id: "s1", name: "Dev PC", baseUrl: "http://100.85.51.107:8788/", token: "tok-dev" },
	{ id: "s2", name: "Home", baseUrl: "https://home.example.com", token: "tok-home" },
];

describe("client-transfer", () => {
	test("buildClientTransfer excludes bundled local servers and respects includeTokens", () => {
		const withoutTokens = buildClientTransfer({
			servers: sampleServers,
			preferences: { theme: "dark", uiScale: 110 },
			language: "ko",
			keybindings: { newChat: "Mod+Shift+N" },
			includeTokens: false,
		});
		expect(withoutTokens.includesTokens).toBe(false);
		expect(withoutTokens.servers).toEqual([
			{ name: "Dev PC", baseUrl: "http://100.85.51.107:8788" },
			{ name: "Home", baseUrl: "https://home.example.com" },
		]);

		const withTokens = buildClientTransfer({
			servers: sampleServers,
			preferences: { theme: "dark" },
			keybindings: {},
			includeTokens: true,
		});
		expect(withTokens.includesTokens).toBe(true);
		expect(withTokens.servers[0]?.token).toBe("tok-dev");
		expect(withTokens.servers[1]?.token).toBe("tok-home");
	});

	test("parseClientTransfer validates format, URLs and tokens", () => {
		const bundle = buildClientTransfer({
			servers: sampleServers,
			preferences: { theme: "light", sound: false },
			language: "en",
			keybindings: {},
			includeTokens: true,
		});
		const parsed = parseClientTransfer(JSON.stringify(bundle));
		expect(parsed.schemaVersion).toBe(1);
		expect(parsed.includesTokens).toBe(true);
		expect(parsed.servers.length).toBe(2);
		expect(parsed.language).toBe("en");

		expect(() => parseClientTransfer("not-json")).toThrow();
		expect(() => parseClientTransfer({ schemaVersion: 2, servers: [] })).toThrow();
		expect(() =>
			parseClientTransfer({
				schemaVersion: 1,
				servers: [{ name: "Bad", baseUrl: "https://user:pass@example.com" }],
			}),
		).toThrow();
		expect(() =>
			parseClientTransfer({
				schemaVersion: 1,
				servers: [{ name: "Bad", baseUrl: "https://example.com?q=1" }],
			}),
		).toThrow();
		expect(() =>
			parseClientTransfer({
				schemaVersion: 1,
				servers: [
					{ name: "A", baseUrl: "https://dup.example.com" },
					{ name: "B", baseUrl: "https://dup.example.com/" },
				],
			}),
		).toThrow();
	});

	test("mergeTransferServers adds new servers and fills only missing tokens", () => {
		const held: Server[] = [
			{ id: "s1", name: "Old Name", baseUrl: "http://100.85.51.107:8788", token: "keep-existing" },
			{ id: "s2", name: "Empty Token", baseUrl: "https://home.example.com", token: "" },
		];
		const previous = held[1]!;
		const added = mergeTransferServers(held, [
			{ name: "Dev PC", baseUrl: "http://100.85.51.107:8788", token: "new-token" },
			{ name: "Home", baseUrl: "https://home.example.com", token: "filled-token" },
			{ name: "New Server", baseUrl: "https://new.example.com", token: "tok-new" },
		]);
		expect(added).toBe(1);
		expect(held.length).toBe(3);
		expect(held[0]?.name).toBe("Dev PC");
		expect(held[0]?.token).toBe("keep-existing");
		expect(held[1]?.token).toBe("filled-token");
		expect(previous.token).toBe("");
		expect(held[2]?.baseUrl).toBe("https://new.example.com");
		expect(held[2]?.token).toBe("tok-new");
	});

	test("replaceTransferServers keeps existing id and preserves token when incoming omits it", () => {
		const held: Server[] = [
			{ id: "s1", name: "Dev", baseUrl: "http://100.85.51.107:8788", token: "existing-tok" },
		];
		const next = replaceTransferServers(held, [
			{ name: "Dev Renamed", baseUrl: "http://100.85.51.107:8788" },
			{ name: "Second", baseUrl: "https://two.example.com", token: "tok-2" },
		]);
		expect(next.length).toBe(2);
		expect(next[0]).toEqual({
			id: "s1",
			name: "Dev Renamed",
			baseUrl: "http://100.85.51.107:8788",
			token: "existing-tok",
		});
		expect(next[1]?.token).toBe("tok-2");
	});

	test("rollback keeps only live credentials bound to the same server and address", () => {
		const saved = sampleServers[1]!;
		const held = { ...saved, baseUrl: saved.baseUrl.slice(0, -1), token: "rotated" };
		expect(backupServers(sampleServers).every((s) => !s.token)).toBe(true);
		expect(restoreServers(sampleServers, [held]).map((s) => s.token)).toEqual(["", "rotated", ""]);
		expect(restoreServers([saved], [{ ...held, baseUrl: "https://other.test" }])[0]?.token).toBe("");
		expect(restoreServers([saved], [{ ...held, id: "replacement" }])[0]?.token).toBe("");
		expect(saved.token).toBe("tok-dev");
	});

	test("/server/import-stable is blocked for sandboxed client extensions", () => {
		expect(isExtensionForbiddenClientPath("GET", "/server/import-stable")).toBe(true);
		expect(isExtensionForbiddenClientPath("POST", "/server/import-stable")).toBe(true);
	});
});
