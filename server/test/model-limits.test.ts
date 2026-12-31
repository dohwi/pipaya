import { expect, test } from "bun:test";
import { parseAgyUsage, parseClaudeUsage, parseCodexRateLimits } from "../src/acp/quota.ts";
import { modelLimitReached } from "../src/shared/model-limits.ts";

const now = 1_800_000_000_000;

test("only full windows count, until reset or the next reading interval", () => {
	const spent = (usedPercent: number, resetsAt?: number, checkedAt = now, status = "ok") => modelLimitReached({
		status, checkedAt, windows: [{ id: "five_hour", label: "5-hour", usedPercent, resetsAt }],
	}, "claude", "opus", now);
	expect(spent(99.9)).toBe(false);
	expect(spent(100, now)).toBe(false);
	expect(spent(100, now + 1)).toBe(true);
	expect(spent(100)).toBe(true);
	expect(spent(100, undefined, now - 300_000)).toBe(false);
	expect(spent(100, undefined, now, "error")).toBe(false);
	expect(modelLimitReached(undefined, "claude", "opus")).toBe(false);
});

test("Claude weekly limits can be scoped to just one model", () => {
	const reading = parseClaudeUsage({ rate_limits_available: true, rate_limits: {
		five_hour: { utilization: 3 }, seven_day_opus: { utilization: 100 }, model_scoped: [{ display_name: "Haiku", utilization: 100 }],
	} });
	expect(modelLimitReached(reading, "claude", "claude-opus-4-6")).toBe(true);
	expect(modelLimitReached(reading, "claude", "haiku")).toBe(true);
	expect(modelLimitReached(reading, "claude", "claude-sonnet-4-6")).toBe(false);
});

test("an extra metered Codex pool does not spend the main allowance", () => {
	const reading = parseCodexRateLimits({ rateLimits: { primary: { usedPercent: 3 } },
		rateLimitsByLimitId: { images: { limitName: "GPT Image", primary: { usedPercent: 100 } } } });
	expect(modelLimitReached(reading, "codex", "gpt-5")).toBe(false);
	expect(modelLimitReached(reading, "codex", "gpt-image-1")).toBe(true);
	expect(modelLimitReached(parseCodexRateLimits({ rateLimits: { secondary: { usedPercent: 100 } } }), "codex", "gpt-5")).toBe(true);
});

test("Antigravity separates Gemini and third-party models", () => {
	const reading = parseAgyUsage({ command: { data: { groups: [
		{ name: "Gemini Models", buckets: [{ id: "gemini-weekly", window: "weekly", remaining_fraction: 1 }] },
		{ name: "Claude and GPT models", buckets: [{ id: "3p-5h", window: "5h", remaining_fraction: 0 }] },
	] } } });
	for (const value of ["gpt-5", "claude-opus-4-6"]) expect(modelLimitReached(reading, "agy", value)).toBe(true);
	for (const value of ["gemini-3-pro", "unknown"]) expect(modelLimitReached(reading, "agy", value)).toBe(false);
});
