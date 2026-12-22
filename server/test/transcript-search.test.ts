import { expect, test } from "bun:test";
import type { SessionStore } from "../src/store.ts";
import { excerpt, searchTranscript } from "../src/transcript-search.ts";

const store = { messages(_id: string, { before = 600, tail }: { before?: number; tail: number }) {
	return Array.from({ length: Math.min(before, tail) }, (_, i) => {
		const seq = Math.max(before - tail, 0) + i;
		return { seq, role: seq % 2 ? "user" : "assistant", message: { content: `Hit ${seq}` } };
	});
} } as unknown as SessionStore;

test("search pages from newest to oldest without duplicate boundaries", async () => {
	const first = await searchTranscript(store, "s", "HIT", "assistant");
	expect(first.hits).toHaveLength(30);
	expect(first.hits[0]?.seq).toBe(598);
	const second = await searchTranscript(store, "s", "hit", "assistant", first.before!);
	expect(second.hits[0]?.seq).toBe(first.before! - 2);
	const sparse = await searchTranscript(store, "s", "hit 0");
	expect(sparse.hits).toHaveLength(0);
	expect(sparse.before).toBe(88);
	expect((await searchTranscript(store, "s", "hit 0", undefined, sparse.before!)).hits[0]?.seq).toBe(0);
});

test("only public text blocks appear in excerpts", () => {
	expect(excerpt([{ type: "thinking", text: "hidden" }, { type: "image", data: "hidden" }, { type: "text", text: "<pipaya-hint>hidden" }], "hidden")).toBeNull();
	expect(excerpt("before\n테스트 after", "테스트")).toBe("before 테스트 after");
	expect(excerpt("a".repeat(500) + "test" + "x".repeat(500), "test")!.length).toBeLessThan(150);
});
