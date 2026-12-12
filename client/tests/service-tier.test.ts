import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { setLang } from "../src/lib/i18n";
import { clampServiceTier, replySpeed } from "../src/lib/service-tier";

beforeEach(() => setLang("ko"));
afterAll(() => setLang("en"));

describe("replySpeed", () => {
	test("returns none when no tier metadata is present or speed is default", () => {
		expect(replySpeed([], undefined)).toEqual({ kind: "none" });
		expect(replySpeed([{}], {})).toEqual({ kind: "none" });
		expect(replySpeed([{ requestedTier: "default" }], { requestedTier: "default" })).toEqual({ kind: "none" });
		expect(replySpeed([{ servedTier: "default" }], { servedTier: "default" })).toEqual({ kind: "none" });
		expect(replySpeed([{ requestedTier: "default", servedTier: "default" }], { requestedTier: "default", servedTier: "default" })).toEqual({ kind: "none" });
	});

	test("shows requested non-default speed for proxy replies without servedTier", () => {
		expect(replySpeed([{ requestedTier: "priority" }], { requestedTier: "priority" })).toEqual({
			kind: "tier",
			tier: "priority",
			confirmed: false,
			label: "fast",
		});
		expect(replySpeed([{ requestedTier: "ultrafast" }], { requestedTier: "ultrafast" })).toEqual({
			kind: "tier",
			tier: "ultrafast",
			confirmed: false,
			label: "ultrafast",
		});
		expect(replySpeed([{ requestedTier: "flex" }], { requestedTier: "flex" })).toEqual({
			kind: "tier",
			tier: "flex",
			confirmed: false,
			label: "flex",
		});
	});

	test("shows confirmed served non-default speed on direct OpenRouter replies", () => {
		expect(replySpeed([{ requestedTier: "priority", servedTier: "priority" }], { requestedTier: "priority", servedTier: "priority" })).toEqual({
			kind: "tier",
			tier: "priority",
			confirmed: true,
			label: "fast",
		});
		expect(replySpeed([{ servedTier: "priority" }], { servedTier: "priority" })).toEqual({
			kind: "tier",
			tier: "priority",
			confirmed: true,
			label: "fast",
		});
	});

	test("always shows fallback when requested and served tiers differ on any part of the turn", () => {
		expect(
			replySpeed(
				[
					{ requestedTier: "priority", servedTier: "default" },
					{ requestedTier: "priority", servedTier: "priority" },
				],
				{ requestedTier: "priority", servedTier: "priority" },
			),
		).toEqual({
			kind: "fell",
			asked: "priority",
			served: "default",
			label: "fast → 표준",
		});
		expect(replySpeed([{ requestedTier: "ultrafast", servedTier: "priority" }], { requestedTier: "ultrafast", servedTier: "priority" })).toEqual({
			kind: "fell",
			asked: "ultrafast",
			served: "priority",
			label: "ultrafast → fast",
		});
		expect(replySpeed([{ requestedTier: "default", servedTier: "priority" }], { requestedTier: "default", servedTier: "priority" })).toEqual({
			kind: "fell",
			asked: "default",
			served: "priority",
			label: "표준 → fast",
		});
	});
});

describe("clampServiceTier", () => {
	test("drops tiers unsupported by the model while keeping valid and async-catalog tiers", () => {
		expect(clampServiceTier("priority", {})).toBeNull();
		expect(clampServiceTier("flex", { serviceTiers: ["priority"] })).toBeNull();
		expect(clampServiceTier("priority", { serviceTiers: ["priority"] })).toBe("priority");
		expect(clampServiceTier("default", { serviceTiers: ["priority"] })).toBe("default");
		expect(clampServiceTier("ultrafast", { openRouterTiers: true })).toBe("ultrafast");
		expect(clampServiceTier("priority", { tierCatalogId: "openai/gpt-5" })).toBe("priority");
		expect(clampServiceTier("priority", undefined)).toBe("priority");
		expect(clampServiceTier(null, { serviceTiers: ["priority"] })).toBeNull();
	});
});
