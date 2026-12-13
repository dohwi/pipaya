import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { stackMarks, type StackCall } from "../src/lib/tool-stack";

let n = 0;
const call = (name: string, args: Record<string, unknown> = {}): StackCall => ({ id: `c${++n}`, name, args });
const none = new Map<string, string>();
const icons = new Map([
	["role:scout", "data:scout"],
	["role:legacy", "data:legacy"],
	["mcp:search", "data:search"],
]);
const marks = (calls: StackCall[], map = none, broken: ReadonlySet<string> = new Set(), acp: (id: string) => unknown = () => undefined) =>
	stackMarks(calls, map, acp, broken, 3).map((m) => m.src ?? m.glyph);

describe("stackMarks", () => {
	test("one mark per different look, in first-use order", () => {
		const bash = Array.from({ length: 8 }, () => call("bash", { command: "ls" }));
		expect(marks([...bash, call("peer")])).toEqual(["terminal", "chat"]);
		expect(marks([call("read", { path: "a" }), call("bash"), call("read", { path: "b" }), call("grep")])).toEqual(["file", "terminal", "search"]);
	});
	test("at most three, however many kinds the box used", () => {
		expect(marks([call("bash"), call("read", { path: "a" }), call("grep"), call("edit"), call("web_search")])).toEqual(["terminal", "file", "search"]);
	});
	test("subagents show their role's picture, a role without one the robot", () => {
		const calls = [call("delegate", { role: "scout" }), call("delegate", { role: "legacy" }), call("delegate", { role: "plain" })];
		expect(marks(calls, icons)).toEqual(["data:scout", "data:legacy", "bot"]);
		expect(marks([call("delegate", { role: "scout" }), call("delegate", { role: "scout" })], icons)).toEqual(["data:scout"]);
	});
	test("MCP tools show their server's picture, also through a CLI's acp_tool", () => {
		expect(marks([call("mcp_search_web_search"), call("bash")], icons)).toEqual(["data:search", "terminal"]);
		const acp = call("acp_tool");
		expect(marks([acp], icons, new Set(), (id) => (id === acp.id ? { mcpServer: "search" } : undefined))).toEqual(["data:search"]);
	});
	test("a picture that failed to load falls back to the tool's glyph", () => {
		expect(marks([call("delegate", { role: "scout" }), call("delegate", { role: "plain" })], icons, new Set(["data:scout"]))).toEqual(["bot"]);
	});
	test("no calls, no marks", () => {
		expect(marks([])).toEqual([]);
	});
});

describe("WorkBox summary icon", () => {
	const src = readFileSync(new URL("../src/components/chat/WorkBox.svelte", import.meta.url), "utf8");
	test("the summary line's icon slot is the overlapping stack", () => {
		expect(src).toMatch(/<span class="kind"><ToolStack calls=\{tools\} fallback=\{icon\} \/><\/span>/);
	});
});
