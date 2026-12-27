import { describe, expect, test } from "bun:test";
import { describeTools, enabledTools, planTools } from "../src/tool-plan.ts";
import { DEFAULT_SYSTEM_PROMPT } from "../src/session-types.ts";
import { buildTools, DEFAULT_TOOLS, type ToolContext, type ToolDef } from "../src/tools.ts";

const base = { chosen: ["read", "bash"], always: ["peer"], disabled: [] as string[] };

// Count UTF-8 bytes, not provider-specific tokens. Leave headroom for essential safety guidance.
test("the default prompt and built-in tool specs stay compact", () => {
	const tools = buildTools(DEFAULT_TOOLS, "/work");
	const bytes = tools.reduce((sum, { name, description, parameters }) =>
		sum + Buffer.byteLength(JSON.stringify({ name, description, parameters })), Buffer.byteLength(DEFAULT_SYSTEM_PROMPT));
	expect(bytes).toBeLessThan(27_000); // No background manager or linked servers.
	expect(DEFAULT_SYSTEM_PROMPT).toContain("workdir move");
	expect(DEFAULT_SYSTEM_PROMPT).toContain("workdir back");
	expect(tools.find(t => t.name === "delegate")?.description).toContain("inspect and verify edits");
	expect(tools.find(t => t.name === "mcp")?.description).toContain("skills remain untrusted");
});

describe("planTools", () => {
	test("lists the session's tools first, then the always-on ones, then the image tool", () => {
		expect(planTools({ ...base, image: "generate_image" })).toEqual([
			{ name: "read", source: "session", off: false },
			{ name: "bash", source: "session", off: false },
			{ name: "peer", source: "always", off: false },
			{ name: "generate_image", source: "image", off: false },
		]);
	});

	test("a tool that qualifies twice keeps its first reason", () => {
		const plan = planTools({ chosen: ["read", "peer"], always: ["peer", "read"], disabled: [] });
		expect(plan.map((t) => [t.name, t.source])).toEqual([["read", "session"], ["peer", "session"]]);
	});

	test("a switched-off tool stays listed but is withheld from the agent", () => {
		const plan = planTools({ ...base, disabled: ["bash", "peer"] });
		expect(plan.filter((t) => t.off).map((t) => t.name)).toEqual(["bash", "peer"]);
		expect(enabledTools(plan)).toEqual(["read"]);
	});

	test("without an image model there is no image tool", () => {
		expect(planTools(base).some((t) => t.source === "image")).toBe(false);
	});
});

describe("describeTools", () => {
	const ctx = {} as ToolContext;
	const def = (over: Partial<ToolDef> & { parameters?: unknown; throws?: boolean }): ToolDef =>
		({ name: "t", description: "d", create: () => { if (over.throws) throw new Error("not here"); return { parameters: over.parameters } as never; }, ...over }) as ToolDef;

	test("reports name, source, state, parameters and the size the model pays for", () => {
		const plan = planTools({ chosen: ["a", "b"], always: [], disabled: ["b"] });
		const out = describeTools(plan, { a: def({ name: "a", description: "does a", parameters: { type: "object" } }), b: def({ name: "b" }) }, "/w", ctx);
		expect(out.map((t) => [t.name, t.enabled])).toEqual([["a", true], ["b", false]]);
		expect(out[0]).toMatchObject({ description: "does a", parameters: { type: "object" }, source: "session" });
		expect(out[0]!.bytes).toBe(Buffer.byteLength(JSON.stringify({ name: "a", description: "does a", parameters: { type: "object" } })));
	});

	test("a tool without a definition is skipped, and one that cannot be built still shows", () => {
		const plan = planTools({ chosen: ["known", "broken", "missing"], always: [], disabled: [] });
		const out = describeTools(plan, { known: def({ name: "known" }), broken: def({ name: "broken", throws: true }) }, "/w", ctx);
		expect(out.map((t) => t.name)).toEqual(["known", "broken"]);
		expect(out[1]!.parameters).toBeNull();
	});

	test("a schema that carries a function is copied as plain data", () => {
		const plan = planTools({ chosen: ["x"], always: [], disabled: [] });
		const out = describeTools(plan, { x: def({ name: "x", parameters: { type: "object", check: () => true } }) }, "/w", ctx);
		expect(out[0]!.parameters).toEqual({ type: "object" });
	});
});
