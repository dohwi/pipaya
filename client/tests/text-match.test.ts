import { describe, expect, test } from "bun:test";
import { bestRank, matchRank, NO_MATCH, rankBy } from "../src/lib/text-match";
import { matchMentions } from "../src/lib/peers";

describe("matchRank", () => {
	test("exact, prefix, word inside, anywhere inside, no match", () => {
		expect(matchRank("lead", "lead")).toBe(0);
		expect(matchRank("leader", "lead")).toBe(1);
		expect(matchRank("team-lead", "lead")).toBe(2);
		expect(matchRank("skill:release", "rel")).toBe(2);
		expect(matchRank("teamLead", "lead")).toBe(2);
		expect(matchRank("mislead", "lead")).toBe(3);
		expect(matchRank("team", "lead")).toBe(NO_MATCH);
	});

	test("is case-insensitive and trims the query", () => {
		expect(matchRank("Team-Lead", "  LEAD ")).toBe(2);
	});

	test("an empty or blank query matches nothing on its own", () => {
		expect(matchRank("anything", "")).toBe(NO_MATCH);
		expect(matchRank("anything", "   ")).toBe(NO_MATCH);
	});

	test("no subsequence matching: scattered letters are not a hit", () => {
		expect(matchRank("compact", "cmpt")).toBe(NO_MATCH);
	});

	test("a later word-start occurrence beats an earlier mid-word one", () => {
		expect(matchRank("relay-rel", "rel")).toBe(1);
		expect(matchRank("xrel-rel", "rel")).toBe(2);
	});

	test("bestRank takes the best of several names", () => {
		expect(bestRank(["resume", "reopen"], "open")).toBe(3);
		expect(bestRank(["resume", "reopen"], "reo")).toBe(1);
		expect(bestRank([], "x")).toBe(NO_MATCH);
	});
});

describe("rankBy", () => {
	test("orders by rank, keeps ties in input order, and drops misses", () => {
		const items = ["mislead", "team-lead", "lead", "leader", "other", "co-lead"];
		expect(rankBy(items, "lead", (s, q) => matchRank(s, q))).toEqual(["lead", "leader", "team-lead", "co-lead", "mislead"]);
	});

	test("an empty query keeps every item in order (a copy)", () => {
		const items = ["b", "a"];
		const out = rankBy(items, "", () => NO_MATCH);
		expect(out).toEqual(["b", "a"]);
		expect(out).not.toBe(items);
	});
});

describe("matchMentions", () => {
	const m = (insert: string, keywords = "") => ({ insert, keywords });
	const items = [m("@backend-lead"), m("@lead"), m("@docs", "team lead notes"), m("@misleading"), m("@ui")];

	test("finds a handle by text in its middle, not only its start", () => {
		expect(matchMentions(items, "lead").map((x) => x.insert)).toEqual(["@lead", "@backend-lead", "@misleading", "@docs"]);
		expect(matchMentions(items, "end").map((x) => x.insert)).toEqual(["@backend-lead"]);
	});

	test("keyword-only hits come after every handle hit", () => {
		expect(matchMentions(items, "notes").map((x) => x.insert)).toEqual(["@docs"]);
	});

	test("an empty query lists everything; an unknown one nothing", () => {
		expect(matchMentions(items, "")).toHaveLength(items.length);
		expect(matchMentions(items, "zzz")).toEqual([]);
	});

	test("Korean handles match in the middle too", () => {
		expect(matchMentions([m("@결제-개편"), m("@검색")], "개편").map((x) => x.insert)).toEqual(["@결제-개편"]);
	});
});
