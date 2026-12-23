import { expect, test } from "bun:test";
import { blendThumbnail } from "../src/lib/blend-preview";

function sample() {
	const data = new ArrayBuffer(76);
	const bytes = new Uint8Array(data);
	bytes.set(new TextEncoder().encode("BLENDER-v403REND"));
	bytes.set(new TextEncoder().encode("TEST"), 36);
	const view = new DataView(data);
	view.setUint32(40, 16, true);
	view.setUint32(60, 1, true);
	view.setUint32(64, 2, true);
	bytes.set([1, 2, 3, 255, 4, 5, 6, 255], 68);
	return data;
}

test("Blender thumbnail skips REND and flips bottom-up rows", () => {
	const thumb = blendThumbnail(sample());
	expect(thumb?.pixels).toEqual(new Uint8ClampedArray([4, 5, 6, 255, 1, 2, 3, 255]));
});

test("missing, truncated or oversized thumbnails are ignored", () => {
	const file = sample();
	for (let i = 0; i < file.byteLength; i++) expect(blendThumbnail(file.slice(0, i))).toBeNull();
	new DataView(file).setUint32(60, 0xffffffff, true);
	expect(blendThumbnail(file)).toBeNull();
});
