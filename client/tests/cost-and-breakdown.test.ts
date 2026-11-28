import { describe, expect, it } from "vitest";
import { computeContextBreakdown } from "../src/lib/context-breakdown";
import { estimateTokensFromBytes, formatBytes, formatCost } from "../src/lib/format";
import type { SessionContext } from "../src/lib/types";

const baseContext = (overrides: Partial<SessionContext> = {}): SessionContext => ({
	cwd: "/repo",
	state: "applied",
	capturedAt: 1700000000000,
	systemPrompt: "You are helpful.",
	effectiveSystemPrompt: "You are helpful.",
	instructions: [],
	warnings: [],
	tools: [],
	toolSpecs: [],
	systemPrompts: [],
	skills: [],
	skillsPrompt: "",
	readFiles: [],
	...overrides,
});

describe("formatCost", () => {
	it("returns empty string for zero, negative, nullish, or non-finite values", () => {
		expect(formatCost(0)).toBe("");
		expect(formatCost(-0.5)).toBe("");
		expect(formatCost(Number.NaN)).toBe("");
		expect(formatCost(Number.POSITIVE_INFINITY)).toBe("");
		expect(formatCost(null)).toBe("");
		expect(formatCost(undefined)).toBe("");
	});

	it("formats micro, small, standard, and large USD amounts consistently", () => {
		expect(formatCost(0.00001)).toBe("<$0.0001");
		expect(formatCost(0.0001)).toBe("$0.0001");
		expect(formatCost(0.0042)).toBe("$0.0042");
		expect(formatCost(0.00994)).toBe("$0.0099");
		expect(formatCost(0.00995)).toBe("$0.010");
		expect(formatCost(0.05)).toBe("$0.050");
		expect(formatCost(0.1234)).toBe("$0.123");
		expect(formatCost(0.9995)).toBe("$1.00");
		expect(formatCost(1.234)).toBe("$1.23");
		expect(formatCost(1234.56)).toBe("$1,234.56");
	});
});

describe("estimateTokensFromBytes & formatBytes", () => {
	it("handles zero, negative, and non-finite inputs", () => {
		expect(estimateTokensFromBytes(0)).toBe(0);
		expect(estimateTokensFromBytes(-10)).toBe(0);
		expect(estimateTokensFromBytes(Number.NaN)).toBe(0);
		expect(estimateTokensFromBytes(1)).toBe(1);
		expect(estimateTokensFromBytes(400)).toBe(100);

		expect(formatBytes(0)).toBe("0 B");
		expect(formatBytes(-1)).toBe("0 B");
		expect(formatBytes(512)).toBe("512 B");
		expect(formatBytes(1536)).toBe("1.5 KB");
		expect(formatBytes(1024 * 1024 * 2)).toBe("2.0 MB");
	});
});

describe("computeContextBreakdown", () => {
	it("uses server breakdown when provided and sums percentages to 100%", () => {
		const ctx = baseContext({
			breakdown: {
				systemPromptBytes: 1000,
				instructionsBytes: 500,
				builtinToolsBytes: 1500,
				mcpToolsBytes: 1000,
				historyBytes: 4000,
			},
		});
		const summary = computeContextBreakdown(ctx);
		expect(summary.totalBytes).toBe(8000);
		expect(summary.totalEstTokens).toBe(2000);
		const pctSum = summary.items.reduce((s, x) => s + x.pct, 0);
		expect(pctSum).toBeCloseTo(100, 5);
		expect(summary.items.find((x) => x.id === "history")?.pct).toBe(50);
		expect(summary.items.find((x) => x.id === "mcpTools")?.bytes).toBe(1000);
	});

	it("falls back gracefully when server omits breakdown and splits MCP vs built-in tools", () => {
		const ctx = baseContext({
			systemPrompt: "abcd", // 4 bytes
			skillsPrompt: "efgh", // 4 bytes
			instructions: [{ path: "AGENTS.md", scope: "cwd", content: "12345678", bytes: 8 }],
			toolSpecs: [
				{ name: "read", description: "", parameters: {}, source: "session", enabled: true, bytes: 16 },
				{ name: "bash", description: "", parameters: {}, source: "session", enabled: false, bytes: 999 },
				{ name: "mcp_search", description: "", parameters: {}, source: "always", enabled: true, bytes: 8 },
				{ name: "mcp_docmost_get_page", description: "", parameters: {}, source: "always", enabled: true, bytes: 24 },
			],
		});
		const summary = computeContextBreakdown(ctx);
		expect(summary.items.find((x) => x.id === "systemPrompt")?.bytes).toBe(8);
		expect(summary.items.find((x) => x.id === "instructions")?.bytes).toBe(8);
		expect(summary.items.find((x) => x.id === "builtinTools")?.bytes).toBe(16);
		expect(summary.items.find((x) => x.id === "mcpTools")?.bytes).toBe(32);
		expect(summary.items.find((x) => x.id === "history")).toBeUndefined();
		expect(summary.totalBytes).toBe(64);
	});

	it("returns 0% without NaN when all categories are 0 bytes", () => {
		const ctx = baseContext({
			systemPrompt: "",
			breakdown: {
				systemPromptBytes: 0,
				instructionsBytes: 0,
				builtinToolsBytes: 0,
				mcpToolsBytes: 0,
				historyBytes: 0,
			},
		});
		const summary = computeContextBreakdown(ctx);
		expect(summary.totalBytes).toBe(0);
		expect(summary.totalEstTokens).toBe(0);
		for (const item of summary.items) {
			expect(item.pct).toBe(0);
			expect(Number.isNaN(item.pct)).toBe(false);
		}
	});
});
