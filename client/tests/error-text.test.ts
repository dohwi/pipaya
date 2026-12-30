import { describe, expect, test } from "bun:test";
import { ApiError, errorText } from "../src/lib/api";
import { getLangPref, setLang, setLangPref } from "../src/lib/i18n";

describe("errorText", () => {
	test("message of an Error, a string as is", () => {
		expect(errorText(new Error("boom"))).toBe("boom");
		expect(errorText("plain")).toBe("plain");
	});
	test("fallback only when there is no message", () => {
		expect(errorText(new Error(""), "later")).toBe("later");
		expect(errorText(new Error("boom"), "later")).toBe("boom");
		expect(errorText(null)).not.toBe("");
	});
	test("a bare browser network error is not shown in the browser's English", () => {
		expect(errorText(new TypeError("Failed to fetch"))).not.toMatch(/fetch/i);
		expect(errorText(new TypeError("Load failed"))).not.toMatch(/load/i);
	});
	test("a throttled address is told to wait, not that its token is wrong", () => {
		const text = errorText(new ApiError(429, "auth_throttled", "too many wrong tokens from this address; wait a minute"));
		expect(text).not.toMatch(/too many/);
		expect(text).not.toBe(errorText(new ApiError(401, "unauthorized", "x")));
	});
	test("fixed 403 policies are distinct from rejected credentials and do not echo raw errors", () => {
		const texts = ["admin_only", "extension_forbidden", "forbidden"].map(code => errorText(new ApiError(403, code, "private details")));
		expect(new Set(texts).size).toBe(3);
		expect(texts.join(" ")).not.toContain("private details");
	});
	test("an unreachable server and a refused token have their own words", () => {
		expect(errorText(new ApiError(0, "network", "x"))).not.toBe("x");
		expect(errorText(new ApiError(401, "unauthorized", "x"))).not.toBe("x");
	});
});

describe("extension package errors", () => {
	test("a package that fails validation throws a PackageError carrying the field and the reason", async () => {
		const { parsePackage, PackageError } = await import("../src/lib/extensions/schema");
		let caught: unknown;
		try { parsePackage({ manifest: { id: "Bad Id", name: "x", version: "1.0.0", sdkVersion: 1, permissions: [] } }); } catch (e) { caught = e; }
		expect(caught).toBeInstanceOf(PackageError);
		expect((caught as InstanceType<typeof PackageError>).path).toBe("manifest.id");
		expect((caught as Error).message).toContain("manifest.id:");
	});
});


test("Korean diagnostics preserve codes, paths and unrecognized provider details", () => {
	const pref = getLangPref();
	try {
		setLang("ko");
		expect(errorText(new ApiError(409, "conflict", "working folder changed; reopen the folder menu"))).toContain("폴더 메뉴");
		expect(errorText("/repo/a b is not a folder")).toBe("폴더가 아닙니다: /repo/a b");
		expect(errorText("ENOENT: no such file or directory, open '/repo/a'")).toBe("ENOENT: 파일이나 폴더가 없습니다, open '/repo/a'");
		expect(errorText("HTTP 503 Service Unavailable: xyz")).toBe("HTTP 503 현재 서비스를 이용할 수 없습니다: xyz");
		expect(errorText("connect ECONNREFUSED host:9000")).toContain("연결이 거부되었습니다");
		expect(errorText('502: {"type":"server_error"}')).toBe('게이트웨이가 잘못된 응답을 받았습니다 (502: {"type":"server_error"})');
		expect(errorText("429 요청이 너무 많습니다")).toBe("429 요청이 너무 많습니다");
		expect(errorText("Invalid API key")).toContain("API 키");
		expect(errorText("Usage limit exceeded")).toContain("한도");
		expect(errorText("provider-specific failure: 429 Too Many Requests")).toBe("provider-specific failure: 429 Too Many Requests");
		setLang("en");
		expect(errorText("429 Too Many Requests")).toBe("429 Too Many Requests");
	} finally { setLangPref(pref); }
});
