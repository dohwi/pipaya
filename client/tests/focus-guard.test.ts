import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { fileKeyTarget, noteFileFocus, shouldTakeFocus } from "../src/lib/focus-guard";

const inside = (selector: string) => ({ closest: (s: string) => (s.split(", ").includes(selector) ? {} : null) }) as unknown as Element;

describe("shouldTakeFocus", () => {
	test("a pane takes the keyboard when nothing, the page or another control has it", () => {
		expect(shouldTakeFocus(null)).toBe(true);
		expect(shouldTakeFocus(undefined)).toBe(true);
		expect(shouldTakeFocus(inside("button"))).toBe(true);
	});

	test("it leaves the keyboard on the tab strip while the user walks it with the arrow keys", () => {
		expect(shouldTakeFocus(inside('[role="tablist"]'))).toBe(false);
	});

	test("it leaves the keyboard in the sidebar's tree and collapsed rail while the user walks them", () => {
		expect(shouldTakeFocus(inside('[data-part="sidebar"] nav'))).toBe(false);
		expect(shouldTakeFocus(inside('[data-part="rail"] .agents'))).toBe(false);
	});

	test("late composer focus leaves the file editor and tree search alone", () => {
		expect(shouldTakeFocus(inside('[data-part="workspace-file-pane"]'))).toBe(false);
		expect(shouldTakeFocus(inside('[data-part="workspace-tree"] input'))).toBe(false);
	});

	test("it leaves the keyboard in an open dialog or menu (a search opened while the conversation was still loading)", () => {
		for (const s of ['[role="dialog"]', '[role="alertdialog"]', '[role="menu"]', "dialog[open]"]) expect(shouldTakeFocus(inside(s))).toBe(false);
	});
});

test("body keys follow the last file click, never a stale surface after focus moves or the viewer closes", () => {
	const win = new Window();
	const doc = win.document as unknown as Document;
	doc.body.innerHTML = '<aside data-part="workspace-tree"><button></button></aside><section data-part="workspace-file-pane"><span></span></section><textarea data-composer></textarea>';
	const line = doc.querySelector("span")!, composer = doc.querySelector("textarea")!;
	try {
		expect(fileKeyTarget(doc.querySelector("button"))).toBe("tree");
		noteFileFocus({ target: line });
		line.remove();
		expect(fileKeyTarget(doc.body)).toBe("viewer");
		expect(fileKeyTarget(composer)).toBeNull();
		noteFileFocus({ target: composer });
		expect(fileKeyTarget(doc.body)).toBeNull();
		noteFileFocus({ target: doc.querySelector("section") });
		doc.querySelector("section")!.remove();
		expect(fileKeyTarget(doc.body)).toBeNull();
	} finally {
		noteFileFocus({ target: null });
		win.close();
	}
});
