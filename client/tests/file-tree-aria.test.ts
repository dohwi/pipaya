import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../src/components/workspace/WorkspaceFileTree.svelte", import.meta.url), "utf8");

/** Every `<button>` and `IconButton` in the file, as the source of its opening tag. */
const buttons = [...src.matchAll(/<(?:button|IconButton)\b[\s\S]*?>/g)].map((m) => m[0]);
const tagOf = (marker: string) => {
	const at = src.indexOf(marker);
	expect(at).toBeGreaterThan(-1);
	const start = src.lastIndexOf("<", at);
	return src.slice(start, src.indexOf(">", at) + 1);
};

describe("WorkspaceFileTree controls say whether what they open is open", () => {
	test("a folder row exposes its open state", () => {
		const dirRow = buttons.find((b) => b.includes('class="trow dir wide"'));
		expect(dirRow).toBeDefined();
		expect(dirRow!).toMatch(/aria-expanded=\{isOpen\}/);
	});
	test("the changed-files tile that opens the changed list says so", () => {
		const tile = tagOf('class="rchg tap"');
		expect(tile).toMatch(/aria-expanded=\{open && workspaceViewer\.filter === "changed"\}/);
	});
	test("the rail's expand, the header's fold and the narrow close say the panel is open or closed", () => {
		const expand = buttons.find((b) => b.includes('label={t("파일 뷰어 펼치기")}'));
		const fold = buttons.find((b) => b.includes("foldbtn"));
		const close = buttons.find((b) => b.includes('label={t("파일 뷰어 닫기")}'));
		expect(expand).toMatch(/aria-expanded=\{false\}/);
		expect(fold).toMatch(/aria-expanded=\{true\}/);
		expect(close).toMatch(/aria-expanded=\{true\}/);
	});
	test("the edge grip is a separator (no aria-expanded there): its fold state is the width it reports", () => {
		const grip = tagOf('class="grip"');
		expect(grip).toContain('role="separator"');
		expect(grip).toMatch(/aria-valuenow=\{open \? panelWidth : 0\}/);
		expect(grip).not.toContain("aria-expanded");
	});
});
