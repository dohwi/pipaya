import { expect, test } from "bun:test";
import { questionPolicy } from "../src/question-policy.ts";

test("only an explicit opt-out in a user run permits the chat consent path", () => {
	for (const origin of ["user", "peer", "schedule", "goal"] as const) {
		for (const disabled of [true, false]) for (const available of [true, false]) {
			const guidance = questionPolicy(origin, disabled, available);
			expect(guidance.includes("direct user reply")).toBe(origin === "user" && disabled);
			expect(guidance).toContain("Never bypass a refusal");
			if (origin === "peer" && disabled) {
				expect(guidance).toContain("Proceed without asking again");
				expect(guidance).toContain("within existing authority");
				expect(guidance).not.toContain("require explicit approval for the exact scope");
			} else if (origin !== "user") expect(guidance).toContain("defer anything needing new consent");
			else if (!disabled) expect(guidance).toContain(available ? "Only ask via" : "unavailable, not disabled");
		}
	}
});
