import { describe, expect, test } from "bun:test";
import { fileDropArea, type FileDrag } from "../src/lib/composer/file-drop";

const at = (d: Partial<FileDrag> = {}) =>
	fileDropArea({ workspace: false, internal: false, inBox: false, over: "own", focused: true, covered: false, ...d });

describe("fileDropArea", () => {
	test("outside files attach to the pane under the pointer, focused or not", () => {
		expect(at()).toBe("pane");
		expect(at({ inBox: true })).toBe("pane");
		expect(at({ focused: false })).toBe("pane");
		expect(at({ over: "other" })).toBeNull();
	});
	test("outside every pane only the focused composer takes them", () => {
		expect(at({ over: "none" })).toBe("pane");
		expect(at({ over: "none", focused: false })).toBeNull();
	});
	test("workspace files and in-page drags need the input box", () => {
		for (const kind of [{ workspace: true }, { internal: true }]) {
			expect(at(kind)).toBeNull();
			expect(at({ ...kind, over: "none" })).toBeNull();
			expect(at({ ...kind, inBox: true })).toBe("box");
		}
	});
	test("nothing attaches behind a dialog", () => {
		expect(at({ covered: true, inBox: true })).toBeNull();
		expect(at({ covered: true, over: "none" })).toBeNull();
	});
});
