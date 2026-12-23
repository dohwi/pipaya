import { expect, test } from "bun:test";
import type { SessionStore } from "../src/store.ts";
import { linkedMedia, mediaOf, transcriptImage, transcriptMedia } from "../src/transcript-media.ts";

const user = (seq: number, content: unknown) => ({ seq, role: "user", message: { content, timestamp: seq } });
const storeOf = (rows: { seq: number; role: string; message: unknown }[]) => ({
	messages(_id: string, o: { tail?: number; before?: number; after?: number; limit?: number }) {
		if (o.tail) return rows.filter((r) => r.seq < (o.before ?? Infinity)).slice(-o.tail);
		return rows.filter((r) => r.seq > (o.after ?? -1)).slice(0, o.limit);
	},
}) as unknown as SessionStore;

test("replies list server pictures and videos once, never code, remote or other files", () => {
	expect(linkedMedia([
		"![a](out/a.png) and again [a](./out/a.png)",
		"[clip](</tmp/my clip.mp4>) [b](out/b%20c.webp \"title\") ![p](out/x(1).png)",
		"![r](https://example.com/r.png) [doc](out/a.pdf) [up](../secret.png) ![d](data:image/png;base64,AA)",
		"`![no](out/inline.png)`",
		"```md\n![no](out/fenced.png)\n```",
		"![after](out/after.jpg)",
	].join("\n"))).toEqual(["out/a.png", "/tmp/my clip.mp4", "out/b c.webp", "out/x(1).png", "out/after.jpg"]);
	expect(linkedMedia("```\n![no](a.png)")).toEqual([]);
});

test("a prompt lists its inline images and attached media files", () => {
	const files = [{ path: ".pipaya/uploads/1-v.mp4", name: "v.mp4" }, { path: "notes.txt", name: "notes.txt" }];
	const items = mediaOf(user(3, [
		{ type: "text", text: "![typed](x.png)" },
		{ type: "image", data: "AAAA", mimeType: "image/png" },
		{ type: "image", data: "BBBB", mimeType: "image/jpeg" },
		{ type: "text", text: `<pipaya-files>${JSON.stringify(files)}</pipaya-files>\n` },
		{ type: "text", text: "<pipaya-files>broken" },
	]));
	expect(items.map((i) => [i.kind, i.image ?? i.path])).toEqual([["image", 0], ["image", 1], ["video", ".pipaya/uploads/1-v.mp4"]]);
	expect(JSON.stringify(items)).not.toContain("AAAA");
	expect(mediaOf(user(0, "plain"))).toEqual([]);
	expect(mediaOf({ seq: 1, role: "toolResult", message: { content: [{ type: "image", data: "AAAA", mimeType: "image/png" }] } })).toEqual([]);
});

test("pages cover every message once, newest first, across stretches without media", async () => {
	const rows = Array.from({ length: 700 }, (_, seq) => ({ seq, role: "assistant", message: { content: [{ type: "text", text: seq < 2 || seq > 600 ? `![x](p${seq}.png)` : "text" }] } }));
	const seen: number[] = [];
	let before: number | undefined;
	for (let i = 0; i < 20; i++) {
		const page = await transcriptMedia(storeOf(rows), "s", before);
		seen.push(...page.items.map((m) => m.seq));
		if (page.before === null) break;
		before = page.before;
	}
	expect(seen).toEqual([...Array.from({ length: 99 }, (_, i) => 699 - i), 1, 0]);
});

test("an inline image is read by its message and position only", () => {
	const store = storeOf([user(0, "hi"), user(2, [{ type: "image", data: "aGk=", mimeType: "image/png" }])]);
	expect(transcriptImage(store, "s", 2, 0)?.bytes.toString()).toBe("hi");
	expect(transcriptImage(store, "s", 2, 1)).toBeNull();
	expect(transcriptImage(store, "s", 1, 0)).toBeNull();
	expect(transcriptImage(store, "s", 0, 0)).toBeNull();
});
