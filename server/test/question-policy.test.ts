import { expect, test } from "bun:test";
import { questionPolicy } from "../src/question-policy.ts";

test("only an explicit opt-out in a user run permits the chat consent path", () => {
	for (const origin of ["user", "peer", "schedule", "goal"] as const) {
		for (const disabled of [true, false]) for (const available of [true, false]) {
			const guidance = questionPolicy(origin, disabled, available);
			expect(guidance.includes("direct user reply")).toBe(origin === "user" && disabled);
			expect(guidance).toContain("Never bypass a refusal");
			if (origin !== "user") expect(guidance).toContain("defer anything needing new consent");
			else if (!disabled) expect(guidance).toContain(available ? "Only ask via" : "unavailable, not disabled");
		}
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
