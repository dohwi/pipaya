import { describe, expect, test } from "bun:test";
import { checkIconFile, itemInitial, itemTone, pngPrefix, presets, saveItemIcon, validIcon } from "../src/lib/item-icons";
import { iconFileToBase64 } from "../src/lib/model-icon-image";

describe("personal item icons", () => {
	test("the fallback handles whitespace, Unicode and empty labels", () => {
		expect(itemInitial("  browser-bridge")).toBe("B");
		expect(itemInitial("검색")).toBe("검");
		expect(itemInitial("📱 device")).toBe("📱");
		expect(itemInitial("0")).toBe("0");
		expect(itemInitial("  ")).toBe("?");
		expect(["ok", "info", "warn", "danger", "peer"]).toContain(itemTone("browser-bridge"));
	});
	test("only the picker presets or a bounded PNG data URL are displayed", () => {
		for (const value of presets) expect(validIcon(value)).toBe(value);
		const png = pngPrefix + "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
		expect(validIcon(png)).toBe(png);
		for (const value of [null, undefined, false, 0, "", {}, "https://example.org/logo.png", "data:image/svg+xml,<svg/>", pngPrefix + "oops", png + "A".repeat(32768)]) {
			expect(validIcon(value)).toBeNull();
		}
	});
	test("bounds the header dimensions before decoding and rejects mismatched image formats", async () => {
		const bytes = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB"), (c) => c.charCodeAt(0));
		const image = (type = "image/png") => new File([bytes], "test.png", { type });
		expect(await checkIconFile(image())).toBeNull();
		expect(await checkIconFile(image("image/jpeg"))).toBe("invalid");
		new DataView(bytes.buffer).setUint32(16, 100000);
		expect(await checkIconFile(image())).toBe("large");
		expect(await checkIconFile(new File([new Uint8Array(5242881)], "test.png"))).toBe("large");
	});
	test("a non-image is rejected before decoding or storing it", async () => {
		await expect(iconFileToBase64(new File(["data"], "fake.png", { type: "text/plain" }), 64)).rejects.toThrow();
		await expect(saveItemIcon(["dev", "role", "review"], "not an icon")).rejects.toThrow();
	});
});
