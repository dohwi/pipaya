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

test("bundled marks are inline SVG data URLs with nothing that could run or fetch", () => {
	for (const url of Object.values(COLOR_MARKS)) {
		expect(url.startsWith("data:image/svg+xml,")).toBe(true);
		const svg = decodeURIComponent(url.slice("data:image/svg+xml,".length));
		expect(svg.startsWith("<svg ")).toBe(true);
		expect(svg).toContain('viewBox="0 0 24 24"');
		expect(svg).not.toMatch(/<script|on\w+=|href=|<image|<foreignObject/i);
	}
});
