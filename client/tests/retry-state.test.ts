import { describe, expect, test } from "bun:test";
import { parseRetrying, secondsLeft } from "../src/lib/retry-state";

test("parses a full run_retrying payload", () => {
	const r = parseRetrying({ provider: "proxy", model: "vendor/a", attempt: 2, maxRetries: 6, delayMs: 4000, reason: "connect ECONNREFUSED" }, 1000);
	expect(r).toEqual({ provider: "proxy", model: "vendor/a", attempt: 2, maxRetries: 6, delayMs: 4000, reason: "connect ECONNREFUSED", at: 1000 });
});

test("an older server without delayMs/reason still works", () => {
	const r = parseRetrying({ attempt: 1, maxRetries: 6 }, 5);
	expect(r.provider).toBeUndefined();
	expect(r.model).toBeUndefined();
	expect(r.delayMs).toBe(0);
	expect(r.reason).toBe("");
	expect(secondsLeft(r, 99999)).toBe(0);
});

test("reads the offline flag only when the server sends true", () => {
	expect(parseRetrying({ attempt: 6, maxRetries: 6, delayMs: 15000, offline: true }, 0).offline).toBe(true);
	expect(parseRetrying({ attempt: 1, maxRetries: 6, offline: "yes" }, 0).offline).toBeUndefined();
	expect("offline" in parseRetrying({ attempt: 1, maxRetries: 6 }, 0)).toBe(false);
});

test("caps a long reason and ignores a non-string", () => {
	expect(parseRetrying({ reason: "x".repeat(300) }, 0).reason.length).toBe(200);
	expect(parseRetrying({ reason: 5 }, 0).reason).toBe("");
});

test("the countdown rounds up and stops at 0", () => {
	const r = parseRetrying({ attempt: 1, maxRetries: 3, delayMs: 2000 }, 1000);
	expect(secondsLeft(r, 1000)).toBe(2);
	expect(secondsLeft(r, 2100)).toBe(1);
	expect(secondsLeft(r, 3000)).toBe(0);
	expect(secondsLeft(r, 9000)).toBe(0);
});

describe("parseQueued", () => {
	test("a wait reads its counts and scope; the end of a wait or junk is null", async () => {
		const { parseQueued } = await import("../src/lib/retry-state");
		expect(parseQueued({ queued: true, active: 2, limit: 2, scope: "provider" })).toEqual({ active: 2, limit: 2, scope: "provider" });
		expect(parseQueued({ queued: true, active: 1, limit: 1, scope: "model" })?.scope).toBe("model");
		expect(parseQueued({ queued: true })).toEqual({ active: 0, limit: 0, scope: "provider" });
		expect(parseQueued({ queued: true, active: -3, limit: "x", scope: "?" })).toEqual({ active: 0, limit: 0, scope: "provider" });
		expect(parseQueued({ queued: false, active: 2, limit: 2 })).toBeNull();
		expect(parseQueued({})).toBeNull();
	});
});
