import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { blobBase64 } from "../src/lib/blob-encoding";

test("browser attachment encoding keeps empty, binary and chunk-boundary bytes intact", async () => {
	const win = new Window();
	const old = Object.getOwnPropertyDescriptor(globalThis, "FileReader");
	Object.defineProperty(globalThis, "FileReader", { configurable: true, value: win.FileReader });
	try {
		for (const size of [0, 1, 2, 32769, 1048576]) {
			const bytes = Uint8Array.from({ length: size }, (_, i) => i % 256);
			const blob = new win.Blob([bytes], { type: "application/octet-stream" });
			expect(await blobBase64(blob as unknown as Blob)).toBe(Buffer.from(bytes).toString("base64"));
		}
	} finally {
		if (old) Object.defineProperty(globalThis, "FileReader", old);
		else Reflect.deleteProperty(globalThis, "FileReader");
		await win.happyDOM.close();
	}
});
