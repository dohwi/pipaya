import { expect, test } from "bun:test";
import { limitMarkOf } from "../src/lib/brand";
import { COLOR_MARKS } from "../src/lib/color-marks";

test("multi-colour official marks are drawn as images; one-colour ones keep the tinted outline", () => {
	expect(limitMarkOf("antigravity")?.image).toBe(COLOR_MARKS.antigravity);
	expect(limitMarkOf("agy")?.image).toBe(COLOR_MARKS.antigravity);
	expect(limitMarkOf(undefined, "Mistral")?.image).toBe(COLOR_MARKS.mistral);
	expect(limitMarkOf(undefined, "Gemini")?.image).toBe(COLOR_MARKS.gemini);
	// Claude's mark is one colour; OpenAI's follows the theme text colour: no image
	expect(limitMarkOf("claude")?.image).toBeUndefined();
	expect(limitMarkOf(undefined, "Codex")?.image).toBeUndefined();
	expect(limitMarkOf("nothing-known")).toBeNull();
});

test("the agent CLIs' own logos are bundled, one-colour and full-colour, apart from the model makers", async () => {
	const { BRAND_MARKS, TOOL_MARKS } = await import("../src/lib/brand-marks");
	expect(limitMarkOf("acp-copilot")?.mark).toBe(TOOL_MARKS.copilot);
	expect(Object.hasOwn(BRAND_MARKS, "copilot")).toBe(false);
	for (const k of ["antigravity", "claude-code", "codex"] as const) {
		expect(TOOL_MARKS[k].d.length).toBeGreaterThan(0);
		expect(COLOR_MARKS[k]).toStartWith("data:image/svg+xml,");
		expect(Object.hasOwn(BRAND_MARKS, k)).toBe(false); // never a model's maker
	}
});

test("a model's maker comes from its id, whichever connection runs it", async () => {
	const { brandOf } = await import("../src/lib/brand");
	expect(brandOf("acp-agy", "agy-1/claude-opus-5-5")).toBe("claude");
	expect(brandOf("cliproxy", "claude-sonnet-5-5")).toBe("claude");
	expect(brandOf("acp-agy", "agy-1/gemini-4-neon")).toBe("gemini");
	expect(brandOf("openrouter", "nothing-known")).toBeNull();
	expect(brandOf("anthropic", "nothing-known")).toBe("claude"); // the provider only when the id says nothing
});

test("bundled marks are inline SVG data URLs with nothing that could run or fetch", () => {
	for (const url of Object.values(COLOR_MARKS)) {
		expect(url.startsWith("data:image/svg+xml,")).toBe(true);
		const svg = decodeURIComponent(url.slice("data:image/svg+xml,".length));
		expect(svg.startsWith("<svg ")).toBe(true);
		expect(svg).toContain('viewBox="0 0 24 24"');
		expect(svg).not.toMatch(/<script|on\w+=|href=|<image|<foreignObject/i);
	}
});
