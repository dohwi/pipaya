import { expect, test } from "bun:test";
import { markupCache } from "../src/lib/markup-cache";

test("markup cache bounds expanded HTML and keys without flushing for oversized blocks", () => {
	const cache = markupCache(2, 10);
	cache.set("a", "12345");
	cache.set("b", "123");
	cache.set("x", "0123456789");
	expect(cache.get("a")).toBe("12345");
	cache.set("c", "");
	expect(cache.get("a")).toBeUndefined();
	expect(cache.get("b")).toBe("123");
	cache.set("d", "");
	expect(cache.get("b")).toBeUndefined();
	cache.set("long-key", "12");
	expect(cache.get("c")).toBeUndefined();
	expect(cache.get("d")).toBeUndefined();
	expect(cache.get("long-key")).toBe("12");
});
