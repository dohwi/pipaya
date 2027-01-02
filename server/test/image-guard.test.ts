import { describe, expect, test } from "bun:test";
import * as photon from "@silvia-odwyer/photon-node";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { hasImageEnd, sniffImage } from "../src/image-file.ts";
import { fitImagesInContext, imageKeys, OMITTED_IMAGE_NOTE, omitImages, omittableImageKeys } from "../src/image-guard.ts";

const png = (w: number, h: number) => Buffer.from(new photon.PhotonImage(new Uint8Array(w * h * 4).fill(200), w, h).get_bytes());
const msg = (role: string, data: Buffer): AgentMessage => ({ role, content: [{ type: "text", text: "x" }, { type: "image", data: data.toString("base64"), mimeType: "image/png" }], timestamp: 0 }) as unknown as AgentMessage;
const imageOf = (m: AgentMessage) => (m as unknown as { content: { type: string; data: string }[] }).content[1]!;

describe("fitImagesInContext", () => {
	test("shrinks a 3200x1800 picture in an old tool result", async () => {
		const out = await fitImagesInContext([msg("toolResult", png(3200, 1800))]);
		const info = sniffImage(Buffer.from(imageOf(out[0]!).data, "base64"))!;
		expect(Math.max(info.width!, info.height!)).toBeLessThanOrEqual(2000);
	});

	test("small pictures and the same array pass through untouched", async () => {
		const input = [msg("user", png(100, 100))];
		expect(await fitImagesInContext(input)).toBe(input);
	});

	test("a readable header does not let truncated pictures through on this or later turns", async () => {
		const photo = new photon.PhotonImage(new Uint8Array(8 * 8 * 4).fill(255), 8, 8);
		const jpeg = Buffer.from(photo.get_bytes_jpeg(85));
		photo.free();
		const gif = Buffer.from("R0lGODdhAgACAIEAAACAAAAAAAAAAAAAACwAAAAAAgACAAAIBgABCAQQEAA7", "base64");
		const webp = Buffer.from("UklGRjoAAABXRUJQVlA4IC4AAADQAQCdASoCAAIAAUAmJaACdLoB+AADsAD+82mX/mwIGaH0wf+mkeNI8aR8poAA", "base64");
		for (const bytes of [png(8, 8), jpeg, gif, webp]) {
			const cut = bytes.subarray(0, -1);
			const info = sniffImage(cut)!;
			expect(info.width).toBeGreaterThan(0);
			const input = [msg("toolResult", cut), msg("user", bytes), msg("user", cut)];
			for (const m of input) Object.assign(imageOf(m), { mimeType: info.mimeType });
			for (let turn = 0; turn < 2; turn++) {
				const out = await fitImagesInContext(input);
				expect(imageOf(out[0]!)).toMatchObject({ type: "text", text: expect.stringContaining("truncated") });
				expect(out[1]).toBe(input[1]);
				expect(imageOf(out[2]!)).toEqual(imageOf(out[0]!));
			}
			expect(imageOf(input[0]!).data).toBe(cut.toString("base64"));
		}
	});

	test("end markers in metadata do not hide truncation; trailing bytes after an intact picture are allowed", () => {
		const jpeg = Buffer.from("ffd8ffe10006ffd90000ffda000200", "hex");
		expect(hasImageEnd(jpeg, "image/jpeg")).toBe(false);
		expect(hasImageEnd(Buffer.concat([jpeg, Buffer.from([0xff, 0xd9, 0])]), "image/jpeg")).toBe(true);
		const picture = png(4, 4);
		expect(hasImageEnd(Buffer.concat([picture, Buffer.alloc(4)]), "image/png")).toBe(true);
		const gif = Buffer.from("R0lGODdhAgACAIEAAACAAAAAAAAAAAAAACwAAAAAAgACAAAIBgABCAQQEAA7", "base64");
		const comment = Buffer.from([0x21, 0xfe, 1, 0x3b]);
		expect(hasImageEnd(Buffer.concat([gif.subarray(0, -1), comment]), "image/gif")).toBe(false);
	});

	test("a model limit above 2000 is capped", async () => {
		const out = await fitImagesInContext([msg("user", png(2800, 600))], { maxWidth: 4000, maxHeight: 4000 });
		expect(sniffImage(Buffer.from(imageOf(out[0]!).data, "base64"))!.width).toBeLessThanOrEqual(2000);
	});

	test("an undecodable picture is replaced by a text note", async () => {
		const out = await fitImagesInContext([msg("user", Buffer.from("not a picture"))]);
		expect((out[0] as unknown as { content: { type: string }[] }).content[1]!.type).toBe("text");
	});

	test("a cache hit reuses only the converted picture, not another message's metadata or mutations", async () => {
		const data = png(150, 100);
		const a = msg("user", data), b = msg("toolResult", data);
		Object.assign(imageOf(a), { marker: "first" });
		Object.assign(imageOf(b), { marker: "second" });
		const first = imageOf((await fitImagesInContext([a], { maxWidth: 80 }))[0]!);
		const expected = first.data;
		first.data = "mutated";
		const second = imageOf((await fitImagesInContext([b], { maxWidth: 80 }))[0]!);
		expect(second).toMatchObject({ marker: "second", data: expected });
		expect(expected).not.toBe(imageOf(a).data);
	});

	test("a reused block follows changed limits and same-length data replacement, including omission keys", async () => {
		const input = [msg("user", png(128, 64))];
		const before = imageKeys(input);
		expect(await fitImagesInContext(input)).toBe(input);
		const smaller = await fitImagesInContext(input, { maxWidth: 64 });
		expect(sniffImage(Buffer.from(imageOf(smaller[0]!).data, "base64"))!.width).toBe(64);
		expect(await fitImagesInContext(input)).toBe(input);
		const block = imageOf(input[0]!);
		const broken = Buffer.from(block.data, "base64");
		broken.fill(0, broken.length - 12);
		block.data = broken.toString("base64");
		expect(imageKeys(input)).not.toEqual(before);
		expect(omitImages(input, new Set(before))).toBe(input);
		expect(imageOf((await fitImagesInContext(input))[0]!)).toMatchObject({ type: "text", text: expect.stringContaining("truncated") });
	});

	test("the input messages are not mutated", async () => {
		const input = [msg("toolResult", png(3200, 1800))];
		const before = imageOf(input[0]!).data;
		await fitImagesInContext(input);
		expect(imageOf(input[0]!).data).toBe(before);
	});

	test("already-valid images hit the cache on repeat turns and aborted resizes are not cached as failures", async () => {
		const small = [msg("user", png(120, 120))];
		expect(await fitImagesInContext(small)).toBe(small);
		expect(await fitImagesInContext(small)).toBe(small);

		const big = [msg("toolResult", png(3100, 1700))];
		const ctl = new AbortController();
		ctl.abort();
		expect(await fitImagesInContext(big, {}, ctl.signal)).toBe(big);

		const resized = await fitImagesInContext(big);
		expect(resized).not.toBe(big);
		expect(imageOf(resized[0]!).type).toBe("image");
		const info = sniffImage(Buffer.from(imageOf(resized[0]!).data, "base64"))!;
		expect(Math.max(info.width!, info.height!)).toBeLessThanOrEqual(2000);
	});
});

describe("omitting old pictures from a request", () => {
	const pic = (seed: string) => Buffer.from(seed.repeat(8)).toString("base64");
	const user = (ts: number, ...images: string[]): AgentMessage => ({ role: "user", content: [{ type: "text", text: `u${ts}` }, ...images.map((data) => ({ type: "image", data, mimeType: "image/png" }))], timestamp: ts }) as unknown as AgentMessage;
	const call = (ts: number, id: string): AgentMessage => ({ role: "assistant", content: [{ type: "toolCall", id, name: "read", arguments: {} }], stopReason: "toolUse", timestamp: ts }) as unknown as AgentMessage;
	const result = (ts: number, id: string, data: string): AgentMessage => ({ role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "image", data, mimeType: "image/png" }], isError: false, timestamp: ts }) as unknown as AgentMessage;
	const kinds = (m: AgentMessage) => (m as unknown as { content: { type: string }[] }).content.map((c) => c.type);

	const done = (ts: number): AgentMessage => ({ role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop", timestamp: ts }) as unknown as AgentMessage;
	// An earlier run (two pictures, then one from a tool), finished, and the new prompt with its own picture.
	const history = () => [user(1, pic("a"), pic("b")), call(2, "c1"), result(3, "c1", pic("c")), done(4), user(5, pic("d"))];

	test("lists old pictures oldest first and never the latest user's attachments", () => {
		const keys = omittableImageKeys(history());
		expect(keys).toHaveLength(3);
		expect(keys[0]).toStartWith("user@1#:0:");
		expect(keys[1]).toStartWith("user@1#:1:");
		expect(keys[2]).toStartWith("toolResult@3#c1:0:");
		expect(omittableImageKeys(history(), new Set(keys.slice(0, 2)))).toEqual(keys.slice(2));
		expect(omittableImageKeys([user(9, pic("x"))])).toEqual([]);
		expect(omittableImageKeys([])).toEqual([]);
	});

	test("replaces the chosen pictures with a note in a copy, keeping every message and tool pair in place", () => {
		const input = history();
		const keys = omittableImageKeys(input);
		const out = omitImages(input, new Set([keys[0]!, keys[2]!]));
		expect(out).toHaveLength(input.length);
		expect(out.map((m) => m.role)).toEqual(input.map((m) => m.role));
		expect(kinds(out[0]!)).toEqual(["text", "text", "image"]);
		expect((out[0] as unknown as { content: { text?: string }[] }).content[1]!.text).toBe(OMITTED_IMAGE_NOTE);
		expect(out[1]).toBe(input[1]); // the tool call is untouched
		expect((out[2] as unknown as { toolCallId: string }).toolCallId).toBe("c1");
		expect(kinds(out[2]!)).toEqual(["text"]);
		expect(out[4]).toBe(input[4]); // the current attachment stays
		expect(kinds(input[0]!)).toEqual(["text", "image", "image"]); // the input is not mutated
	});

	test("keys survive a fresh copy of the same history (compaction reload, goal note) and nothing matched returns the same array", () => {
		const keys = new Set(omittableImageKeys(history()));
		const copy = history().map((m) => ({ ...m }) as AgentMessage);
		expect(kinds(omitImages(copy, keys)[2]!)).toEqual(["text"]);
		const input = history();
		expect(omitImages(input, new Set())).toBe(input);
		expect(omitImages(input, new Set(["user@99#:0:1"]))).toBe(input);
	});

	test("two different same-size pictures sent in the same millisecond get different keys", () => {
		const same = [user(5, pic("p")), done(5), user(5, pic("q"))]; // equal length, equal timestamp, different bytes
		const keys = imageKeys(same);
		expect(keys).toHaveLength(2);
		expect(keys[0]).not.toBe(keys[1]);
		// Leaving the first out never reaches the second, which is the latest user's attachment.
		const out = omitImages(same, new Set(omittableImageKeys(same)));
		expect(kinds(out[0]!)).toEqual(["text", "text"]);
		expect(out[2]).toBe(same[2]);
	});

	test("pictures the user sent in the exchange still in progress stay, even with a note appended after them", () => {
		const note = { role: "user", content: [{ type: "text", text: "<note>goal</note>" }], timestamp: 6 } as unknown as AgentMessage;
		const turn = [user(1, pic("old")), done(2), user(5, pic("now")), call(6, "c3"), result(7, "c3", pic("tool")), note];
		const keys = omittableImageKeys(turn);
		expect(keys).toHaveLength(2); // the finished exchange's picture and the tool result's, never the prompt's
		expect(keys.some((k) => k.startsWith("user@5"))).toBe(false);
		const out = omitImages(turn, new Set(imageKeys(turn)));
		expect(out[2]).toBe(turn[2]);
		expect(kinds(out[0]!)).toEqual(["text", "text"]);
	});

	test("the latest user message keeps its pictures even when the set names them (a resend of the same picture)", () => {
		const resend = [user(7, pic("r")), call(8, "c2"), result(9, "c2", pic("s")), done(10), user(7, pic("r"))];
		const all = new Set(imageKeys(resend)); // includes a key equal to the latest attachment's
		const out = omitImages(resend, all);
		expect(out[4]).toBe(resend[4]);
		expect(kinds(out[0]!)).toEqual(["text", "text"]);
		expect(kinds(out[2]!)).toEqual(["text"]);
	});
});
