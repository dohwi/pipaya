import { sameServerOrigin, serverAddress } from "../src/lib/api";
import { PAIRING_SCHEME } from "../src/lib/pairing";
import { describe, expect, test } from "bun:test";
import { buildPairingLink, isLoopbackUrl, isPlainHttpOnOpenNetwork, parsePairingLink } from "../src/lib/pairing";

describe("server addresses", () => {
	test("credentials stay with a parsed origin, not a hostname string", () => {
		expect(sameServerOrigin("https://BOX.test:443", "https://box.test/api/")).toBe(true);
		expect(sameServerOrigin("box:8787", "http://box:8787/")).toBe(true);
		for (const next of ["https://box.test:8888", "http://box.test", "https://other.test", "", "https://"]) {
			expect(sameServerOrigin("https://box.test", next)).toBe(false);
		}
	});
	test("invalid inputs cannot bind a token or a pairing code", () => {
		for (const value of ["https://", "  ", "https://user@server", "https://example.com?", "http://box#here", "ftp://host", "//host", "bad address"]) {
			expect(serverAddress(value)).toBeNull();
			expect(parsePairingLink(buildPairingLink(value, "test-code"))).toBeNull();
		}
	});
});

describe("connection link", () => {
	test("round-trips address, code and name", () => {
		const link = buildPairingLink("http://100.101.102.103:8787", "abcDEF123_-xyz", "집 서버");
		expect(link.startsWith(`${PAIRING_SCHEME}//connect?`)).toBe(true);
		expect(parsePairingLink(link)).toEqual({ baseUrl: "http://100.101.102.103:8787", code: "abcDEF123_-xyz", name: "집 서버" });
	});
	test("a link made by the other channel is read too", () => {
		for (const scheme of ["pipaya:", "pipaya-canary:"]) {
			expect(parsePairingLink(`${scheme}//connect?u=http://x:1&c=abcdefgh12`)?.baseUrl).toBe("http://x:1");
		}
		expect(parsePairingLink("pipaya-other://connect?u=http://x:1&c=abcdefgh12")).toBeNull();
	});
	test("the link never carries a token", () => {
		expect(buildPairingLink("https://h.example", "code-code-code")).not.toMatch(/token/i);
	});
	test("a bare address gets http:// and a trailing slash is dropped", () => {
		expect(parsePairingLink(`${PAIRING_SCHEME}//connect?u=100.1.2.3:8787/&c=abcdefgh12`)?.baseUrl).toBe("http://100.1.2.3:8787");
	});
	test("anything else is not a connection link", () => {
		for (const bad of [
			"", "garbage", "https://connect?u=http://x&c=abcdefgh12", "pipaya://other?u=http://x&c=abcdefgh12",
			`${PAIRING_SCHEME}//connect?c=abcdefgh12`, `${PAIRING_SCHEME}//connect?u=http://x`, `${PAIRING_SCHEME}//connect?u=http://x&c=short`,
			`${PAIRING_SCHEME}//connect?u=javascript:alert(1)&c=abcdefgh12`, `${PAIRING_SCHEME}//connect?u=ftp://x&c=abcdefgh12`,
			`${PAIRING_SCHEME}//connect?u=http://user:pw@x:1&c=abcdefgh12`,
		]) expect(parsePairingLink(bad)).toBeNull();
	});
	test("an over-long name is cut", () => {
		expect(parsePairingLink(`${PAIRING_SCHEME}//connect?u=http://x:1&c=abcdefgh12&n=${"a".repeat(200)}`)?.name).toHaveLength(40);
	});
	test("loopback addresses are recognised: a phone cannot reach them", () => {
		for (const u of ["http://localhost:8787", "http://127.0.0.1:8787", "http://[::1]:8787", "http://0.0.0.0:1"]) expect(isLoopbackUrl(u)).toBe(true);
		for (const u of ["http://100.101.102.103:8787", "https://my.ts.net", "http://192.168.0.5:1"]) expect(isLoopbackUrl(u)).toBe(false);
	});
});

describe("plain http on an open network", () => {
	test("loopback and Tailscale are not flagged", () => {
		for (const u of [
			"http://localhost:8787", "http://127.0.0.1:8787",
			"http://100.101.102.103:8787", "http://100.64.0.1:8787", "http://100.127.255.255:8787",
			"http://box.tail1234.ts.net:8787", "http://[::1]:8787", "http://[fd7a:115c:a1e0::1]:8787",
		]) expect(isPlainHttpOnOpenNetwork(u), u).toBe(false);
	});
	test("private LAN addresses still need an HTTP warning", () => {
		for (const u of ["192.168.0.5:8787", "10.1.2.3:8787", "172.16.0.9:8787", "172.31.255.1:8787", "my-mac.local", "nas", "[fd00::1]", "127.example.test"]) {
			expect(isPlainHttpOnOpenNetwork(u)).toBe(true);
			expect(isPlainHttpOnOpenNetwork(`https://${u}`)).toBe(false);
		}
	});
	test("a public address over http is flagged, over https it is not", () => {
		for (const u of ["http://203.0.113.9:8787", "http://example.com:8787", "http://172.32.0.1:8787", "http://100.128.0.1:8787", "http://11.0.0.1"]) {
			expect(isPlainHttpOnOpenNetwork(u), u).toBe(true);
		}
		expect(isPlainHttpOnOpenNetwork("https://example.com")).toBe(false);
		expect(isPlainHttpOnOpenNetwork("not a url")).toBe(false);
	});
});
