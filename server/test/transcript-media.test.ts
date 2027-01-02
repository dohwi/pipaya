import { expect, test } from "bun:test";
import { resultLinks } from "../src/shared/result-links.ts";
import { openDb } from "../src/db.ts";
import { SessionStore } from "../src/store.ts";
import { linkedMedia, mediaOf, resultsOf, transcriptImage, transcriptMedia, transcriptResults } from "../src/transcript-media.ts";

const user = (seq: number, content: unknown) => ({ seq, role: "user", message: { content, timestamp: seq } });
const reply = (seq: number, content: unknown) => ({ seq, role: "assistant", message: { content, timestamp: seq } });
const storeOf = (rows: { seq: number; role: string; message: unknown }[]) => ({
	chatRows(_id: string, before = Infinity, n: number, users: boolean) {
		return rows.filter((r) => r.seq < before && (r.role === "assistant" || (users && r.role === "user"))).slice(-n).reverse();
	},
	messages(_id: string, o: { after?: number; limit?: number }) {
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

test("replies list local files and folders once, never code, remote or escapes", () => {
	const text = [
		"[doc](./notes.md) ![pic](out/a.png) [dir](docs/) [here](./)",
		"[enc](out/b%20c.ts#L12) [abs](/tmp/x.log) [kor](./한글%20문서.md) [line](./src/a.ts#L42-L50)",
		"[remote](https://example.com/x.png) [mail](mailto:a@b.c) [cdn](//host/x.png) [data](data:text/plain,hi) [anchor](#section) [up](../secret.md)",
		"`[span](./code.md)`",
		"```md\n[fence](./fenced.md)\n```",
		"[pic2](<out/with space.png>) [paren](out/x(1).png) [titled](./t.md \"title\") [q](./q.md 'title')",
	].join("\n");
	expect([...resultLinks(text)]).toEqual([
		"./notes.md", "out/a.png", "docs/", "./", "out/b%20c.ts#L12", "/tmp/x.log", "./한글%20문서.md", "./src/a.ts#L42-L50",
		"out/with space.png", "out/x(1).png", "./t.md", "./q.md",
	]);
	// the media contract keeps its decoded paths and its pictures-only rule
	expect(linkedMedia(text)).toEqual(["out/a.png", "out/with space.png", "out/x(1).png"]);
	expect([...resultLinks("```\n[x](./open.md)")]).toEqual([]);
	expect([...resultLinks("no links")]).toEqual([]);
});

test("nested labels and linked thumbnails retain both original media and result targets", () => {
	const text = "[app/[id]/page.tsx](app/[id]/page.tsx) [Report [v2]](out/r.pdf) ![chart [v2]](out/a.png) [![thumb](a.png)](clip.mp4)";
	expect([...resultLinks(text)]).toEqual(["app/[id]/page.tsx", "out/r.pdf", "out/a.png", "a.png", "clip.mp4"]);
	expect(linkedMedia(text)).toEqual(["out/a.png", "a.png", "clip.mp4"]);
});

test("results keep replies only: no prompts, tools, pipaya notes or repeated links", () => {
	expect(resultsOf(user(1, "[a](./u.md)"))).toEqual([]);
	expect(resultsOf({ seq: 2, role: "toolResult", message: { content: "[t](./t.md)" } })).toEqual([]);
	expect(resultsOf(reply(3, [
		{ type: "text", text: `<pipaya-files>${JSON.stringify([{ path: "a.md", name: "a.md" }])}</pipaya-files>` },
		{ type: "text", text: "<pipaya-system>hidden</pipaya-system>" },
		{ type: "image", data: "AAAA", mimeType: "image/png" },
	]))).toEqual([]);
	const items = resultsOf(reply(7, [
		{ type: "text", text: "[a](./a.md) ![a](./a.md) [b](./b.md)" },
		{ type: "text", text: "FindME [b](./b.md) [c](docs/)" },
	]));
	expect(items).toEqual([
		{ seq: 7, ts: 7, href: "./a.md" },
		{ seq: 7, ts: 7, href: "./b.md" },
		{ seq: 7, ts: 7, href: "docs/" },
	]);
	expect(resultsOf({ seq: 9, role: "assistant", message: { content: "[x](./x.md)" } })).toEqual([{ seq: 9, ts: 0, href: "./x.md" }]);
});

test("results page newest first and continue from before", async () => {
	const rows = Array.from({ length: 130 }, (_, seq) => reply(seq, `[r](p${seq}.md)`));
	const first = await transcriptResults(storeOf(rows), "s");
	const second = await transcriptResults(storeOf(rows), "s", first.before!);
	const last = await transcriptResults(storeOf(rows), "s", second.before!);
	expect(last.items).toHaveLength(10);
	expect(last.before).toBeNull();
	expect(first.items.length).toBe(60);
	expect(first.items[0]).toEqual({ seq: 129, ts: 129, href: "p129.md" });
	expect(first.before).toBe(70);
	expect(second.items.map((i) => i.seq)).toEqual(Array.from({ length: 60 }, (_, i) => 69 - i));
});

test("an inline image is read by its message and position only", () => {
	const store = storeOf([user(0, "hi"), user(2, [{ type: "image", data: "aGk=", mimeType: "image/png" }])]);
	expect(transcriptImage(store, "s", 2, 0)?.bytes.toString()).toBe("hi");
	expect(transcriptImage(store, "s", 2, 1)).toBeNull();
	expect(transcriptImage(store, "s", 1, 0)).toBeNull();
	expect(transcriptImage(store, "s", 0, 0)).toBeNull();
});

test("indexed chat pages merge roles across tool output without reading its payload", async () => {
	const db = openDb(":memory:");
	try {
		const store = new SessionStore(db);
		const id = "gallery";
		store.create({ id, name: id, title: id, cwd: ".", purpose: "", provider: "echo", model: "m", thinkingLevel: "medium", systemPrompt: "", tools: [], parentId: null, closed: false, createdAt: 1, updatedAt: 1 });
		const insert = db.query("INSERT INTO messages(session_id, seq, role, data, created_at) VALUES (?, ?, ?, ?, 0)");
		insert.run(id, 0, "assistant", JSON.stringify(reply(0, "![x](a.png)").message));
		// Even decoding a single tool row would throw. More than one old page separates these images.
		for (let i = 1; i < 601; i++) insert.run(id, i, "toolResult", "not JSON");
		insert.run(id, 601, "user", JSON.stringify(user(601, [{ type: "image", data: "AAAA" }]).message));
		insert.run(id, 602, "assistant", JSON.stringify(reply(602, "[clip](clip.mp4)").message));
		expect((await transcriptMedia(store, id)).items.map(m => m.seq)).toEqual([602, 601, 0]);
		expect((await transcriptMedia(store, id, 601)).items.map(m => m.seq)).toEqual([0]);
		expect((await transcriptResults(store, id)).items.map(m => m.seq)).toEqual([602, 0]);
		expect(await transcriptMedia(store, id, 601, () => true)).toEqual({ items: [], before: 601 });
	} finally {
		db.close();
	}
});
