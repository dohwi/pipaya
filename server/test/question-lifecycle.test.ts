import { describe, expect, test } from "bun:test";
import { askQuestion, picksOf, QuestionManager, type QuestionRequest } from "../src/questions.ts";

/** A question manager with a recording bus: no database, just the published order and payloads. */
function harness() {
	const events: { type: string; data: any }[] = [];
	const questions = new QuestionManager({ publish: (_sessionId: string | null, type: string, data: unknown) => { events.push({ type, data }); } } as any);
	const requested = () => events.filter((e) => e.type === "question_requested").map((e) => e.data as QuestionRequest);
	const resolved = () => events.filter((e) => e.type === "question_resolved").map((e) => e.data as { toolCallId: string; requestedAt: number; answered: boolean; source: string });
	return { events, questions, requested, resolved };
}

describe("one tool call, one question", () => {
	test("a second ask under the same call id is refused without disturbing the first", async () => {
		const { questions, requested, resolved } = harness();
		const first = questions.ask({ sessionId: "s1", toolCallId: "call", question: "First?", allowFreeText: true });
		const second = new AbortController();
		const refused = questions.ask({ sessionId: "s1", toolCallId: "call", question: "Second?", allowFreeText: true }, second.signal);

		// refused at once, as the abort the caller already handles: it never waits and never hangs
		expect(await refused).toEqual({ status: "abort" });
		expect(questions.list("s1").map((q) => q.question)).toEqual(["First?"]);
		expect(requested().map((q) => q.question)).toEqual(["First?"]);

		// the refused ask registered no listener on its own signal: aborting it touches nothing
		second.abort();
		expect(resolved()).toEqual([]);
		expect(questions.list("s1")).toHaveLength(1);

		expect(questions.answer("s1", "call", { answer: "kept" })).toBe("ok");
		expect(await first).toEqual({ status: "answered", answer: "kept" });
		expect(resolved()).toEqual([{ requestedAt: expect.any(Number), toolCallId: "call", answered: true, source: "user" }]);
	});

	test("askQuestion reports a refused duplicate as an aborted wait", async () => {
		const { questions } = harness();
		const first = askQuestion(questions, "s1", "call", { question: "First?", allowFreeText: true });
		await expect(askQuestion(questions, "s1", "call", { question: "Second?" })).rejects.toThrow("Run aborted while waiting for the user");
		expect(questions.answer("s1", "call", { answer: "first answer" })).toBe("ok");
		expect(await first).toBe("first answer");
	});

	test("a wait aborted before it was shown publishes nothing and can be asked again", async () => {
		const { events, questions } = harness();
		const gone = new AbortController();
		gone.abort();
		expect(await questions.ask({ sessionId: "s1", toolCallId: "pre", question: "Too late?", allowFreeText: true }, gone.signal)).toEqual({ status: "abort" });
		expect(events).toEqual([]);
		expect(questions.list()).toEqual([]);
		expect(questions.answer("s1", "pre", { answer: "yes" })).toBe("not_found");

		const live = questions.ask({ sessionId: "s1", toolCallId: "pre", question: "Now?", allowFreeText: true });
		expect(questions.list().map((q) => q.question)).toEqual(["Now?"]);
		expect(questions.answer("s1", "pre", { answer: "yes" })).toBe("ok");
		expect(await live).toEqual({ status: "answered", answer: "yes" });
	});

	test("an aborted wait cleans up once, resolves once and refuses a late answer", async () => {
		const { questions, resolved } = harness();
		const ctrl = new AbortController();
		const pending = questions.ask({ sessionId: "s1", toolCallId: "mid", question: "Still there?", allowFreeText: true }, ctrl.signal);
		ctrl.abort();
		expect(await pending).toEqual({ status: "abort" });
		ctrl.abort();
		expect(questions.list("s1")).toEqual([]);
		expect(questions.answer("s1", "mid", { answer: "late" })).toBe("not_found");
		expect(resolved()).toEqual([{ requestedAt: expect.any(Number), toolCallId: "mid", answered: false, source: "abort" }]);
	});

	test("an answer carrying an older request's timestamp is stale, also on a reused call id", async () => {
		const { questions, requested } = harness();
		const first = questions.ask({ sessionId: "s1", toolCallId: "call", question: "First?", allowFreeText: true });
		const askedAt = requested()[0]!.requestedAt;
		expect(questions.answer("s1", "call", { answer: "old", requestedAt: askedAt - 1 })).toBe("not_found");
		expect(questions.answer("s1", "call", { answer: "yes", requestedAt: askedAt })).toBe("ok");
		expect(await first).toEqual({ status: "answered", answer: "yes" });

		const second = questions.ask({ sessionId: "s1", toolCallId: "call", question: "Second?", allowFreeText: true });
		const nextAt = requested()[1]!.requestedAt;
		expect(nextAt).toBeGreaterThan(askedAt);
		expect(questions.answer("s1", "call", { answer: "yes", requestedAt: askedAt })).toBe("not_found");
		expect(questions.answer("s1", "call", { answer: "second", requestedAt: nextAt })).toBe("ok");
		expect(await second).toEqual({ status: "answered", answer: "second" });
	});
});

describe("conversational options", () => {
	test("blanks and repeats go, descriptions follow their options, the recommended one stays", () => {
		const { questions, requested } = harness();
		void questions.ask({
			sessionId: "s", toolCallId: "t", question: "Ship?",
			options: [" main ", "", "dev", "main", "  "],
			descriptions: ["Fast", "blank", "Slow", "dup", "blank"],
			recommended: " main ",
			allowFreeText: false,
		});
		expect(requested()[0]).toMatchObject({
			options: ["main", "dev"],
			descriptions: ["Fast", "Slow"],
			recommended: "main",
			allowFreeText: false,
		});
	});

	test("a multiple-choice label holds no line break, so the pick comes back to its option", async () => {
		const { questions, requested } = harness();
		const pending = questions.ask({
			sessionId: "s", toolCallId: "m", question: "Pick",
			options: ["one\nline", "two\n\nlines", "plain "], multiple: true, allowFreeText: false,
		});
		expect(requested()[0]!.options).toEqual(["one line", "two lines", "plain"]);
		const picked = picksOf("one line\ntwo lines").join("\n");
		expect(questions.answer("s", "m", { answer: picked })).toBe("ok");
		expect(await pending).toEqual({ status: "answered", answer: "one line\ntwo lines" });

		// a single answer is one line of text anyway: its own line breaks are part of the label
		void questions.ask({ sessionId: "s", toolCallId: "one", question: "Say", allowFreeText: false, options: ["one\ntwo"] });
		expect(requested()[1]!.options).toEqual(["one\ntwo"]);
	});

	test("nothing to pick from means a typed answer, even when free text was refused", async () => {
		const { questions, requested } = harness();
		const single = questions.ask({ sessionId: "s", toolCallId: "free", question: "Name?", allowFreeText: false });
		expect(requested()[0]!.allowFreeText).toBe(true);
		expect(requested()[0]!.options).toBeUndefined();
		expect(questions.answer("s", "free", { answer: "Pipaya" })).toBe("ok");
		expect(await single).toEqual({ status: "answered", answer: "Pipaya" });

		// the same for every question of a group, including a group holding one question
		const group = questions.ask({
			sessionId: "s", toolCallId: "one-group", question: "Name?", options: [], allowFreeText: false,
			items: [{ question: "Name?", options: [], allowFreeText: false }],
		});
		const asked = requested()[1]!;
		expect(asked.allowFreeText).toBe(true);
		expect(asked.options).toBeUndefined();
		expect(asked.items?.[0]?.allowFreeText).toBe(true);
		expect(asked.items?.[0]?.options).toBeUndefined();
		expect(questions.answer("s", "one-group", { answer: "Pipaya" })).toBe("ok");
		expect(await group).toEqual({ status: "answered", answer: "1. Name?\n→ Pipaya" });
	});

	test("each question of a group is cleaned on its own", async () => {
		const { questions, requested } = harness();
		const pending = questions.ask({
			sessionId: "s", toolCallId: "g", question: "First?", allowFreeText: false, options: ["a", " a ", ""],
			items: [
				{ question: "First?", allowFreeText: false, options: ["a", " a ", ""] },
				{ question: "Second?", allowFreeText: false, options: ["x\ny", "z"], multiple: true },
				{ question: "Third?", options: ["", "  "], allowFreeText: false },
			],
		});
		const asked = requested()[0]!;
		expect(asked.options).toEqual(["a"]);
		expect(asked.items?.map((i) => i.options ?? null)).toEqual([["a"], ["x y", "z"], null]);
		expect(asked.items?.[2]?.allowFreeText).toBe(true);
		expect(questions.answer("s", "g", { answers: ["a", "x y", "typed"] })).toBe("ok");
		expect(await pending).toEqual({ status: "answered", answer: "1. First?\n→ a\n\n2. Second?\n→ x y\n\n3. Third?\n→ typed" });
	});

	test("approvals keep exactly the options they were built with", () => {
		const { questions, requested } = harness();
		void questions.ask({ sessionId: "s", toolCallId: "p", permission: true, question: "Allow?", options: [" Allow ", "Allow", ""], descriptions: ["once"], recommended: "Allow", allowFreeText: false });
		void questions.ask({ sessionId: "s", toolCallId: "c", sessionChange: true, independentApproval: true, question: "Move?", options: ["No", " Yes ", ""], recommended: " Yes ", allowFreeText: false });
		void questions.ask({ sessionId: "s", toolCallId: "h", adminHandoff: true, question: "Run?", options: ["Done", "Done", ""], allowFreeText: false });
		void questions.ask({ sessionId: "s", toolCallId: "none", permission: true, question: "Allow?", options: [], allowFreeText: false });

		expect(requested().map((q) => q.options)).toEqual([
			[" Allow ", "Allow", ""],
			["No", " Yes ", ""],
			["Done", "Done", ""],
			[],
		]);
		expect(requested()[1]!.recommended).toBe(" Yes ");
		expect(requested().map((q) => q.allowFreeText)).toEqual([false, false, false, false]);
	});
});
