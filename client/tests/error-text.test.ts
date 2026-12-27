import { describe, expect, test } from "bun:test";
import { ApiError, errorText } from "../src/lib/api";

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
