import { expect, test } from "bun:test";
import { questionPolicy } from "../src/question-policy.ts";

test("an explicit opt-out covers the user and delegated work within existing authority", () => {
	for (const origin of ["user", "peer", "schedule", "goal"] as const) {
		for (const disabled of [true, false]) for (const available of [true, false]) {
			const guidance = questionPolicy(origin, disabled, available);
			const optOut = (origin === "user" || origin === "peer") && disabled;
			expect(guidance).toContain("Never bypass a refusal");
			expect(guidance.includes("Proceed without asking again")).toBe(optOut);
			// Chat is never a consent channel, in any mode.
			expect(guidance).not.toContain("direct user reply");
			// The opt-out swaps per-action approval for one stated scope; every other mode keeps the rule.
			expect(guidance.includes("require explicit approval for the exact scope")).toBe(!optOut);
			if (origin !== "user") expect(guidance).toContain("defer anything needing new consent");
			else if (!disabled) expect(guidance).toContain(available ? "Only ask via" : "unavailable, not disabled");
		}
	}
});

test("a missing ask_user tool is not an opt-out and schedules and goals never take it", () => {
	const continuation = questionPolicy("user", true, false, false);
	expect(continuation).toContain("defer anything needing new consent");
	expect(continuation).toContain("Proceed without asking again");
	expect(continuation).not.toContain("require explicit approval for the exact scope");
	for (const available of [true, false]) {
		expect(questionPolicy("user", false, available, false)).toBe(questionPolicy("user", false, available, true));
	}
	const guidance = questionPolicy("user", false, false);
	expect(guidance).toContain("unavailable, not disabled");
	expect(guidance).toContain("require explicit approval for the exact scope");
	expect(guidance).not.toContain("Proceed without asking again");
	const peer = questionPolicy("peer", true, false);
	expect(peer).toContain("within existing authority");
	expect(peer).toContain("Defer unclear or unauthorized destructive or irreversible actions");
	expect(peer).not.toContain("Use built-in server approval flows directly");
	expect(questionPolicy("peer", false, false)).toBe(questionPolicy("peer", false, true));
	for (const origin of ["schedule", "goal"] as const) {
		expect(questionPolicy(origin, true, false)).toBe(questionPolicy(origin, false, true));
	}
});

test("user guidance never grants OS privileges and keeps the handoff manual", () => {
	for (const disabled of [true, false]) for (const available of [true, false]) {
		const guidance = questionPolicy("user", disabled, available);
		expect(guidance).toContain("never grants OS privileges");
		expect(guidance).toContain("user must run");
	}
});

test("disabled or unavailable user questions report the blocker instead of a chat handoff", () => {
	for (const guidance of [questionPolicy("user", true, true), questionPolicy("user", false, false)]) {
		expect(guidance).toContain("report the blocker");
	}
	expect(questionPolicy("user", false, true)).not.toContain("report the blocker");
});
