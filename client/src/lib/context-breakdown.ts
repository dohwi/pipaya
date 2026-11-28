import { estimateTokensFromBytes } from "./format";
import { msg } from "./i18n";
import type { SessionContext } from "./types";

export type BreakdownCategoryId = "systemPrompt" | "instructions" | "builtinTools" | "mcpTools" | "history";
export type BreakdownTone = "info" | "ok" | "warn" | "accent" | "muted";

export interface BreakdownItem {
	id: BreakdownCategoryId;
	labelKey: string;
	bytes: number;
	estTokens: number;
	pct: number;
	tone: BreakdownTone;
}

export interface BreakdownSummary {
	items: BreakdownItem[];
	totalBytes: number;
	totalEstTokens: number;
}

const encoder = new TextEncoder();
const isMcpTool = (name: string): boolean => name.startsWith("mcp_");
const safeBytes = (n: unknown): number => (typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.round(n) : 0);

/**
 * Compute category-level byte and estimated-token breakdown for SessionContext.
 * Uses server-provided `data.breakdown` when available, and falls back to client-side byte counts
 * for backward compatibility with older servers.
 */
export function computeContextBreakdown(data: SessionContext): BreakdownSummary {
	const hasServerBreakdown = Boolean(data.breakdown);
	let systemPromptBytes = 0;
	let instructionsBytes = 0;
	let builtinToolsBytes = 0;
	let mcpToolsBytes = 0;
	let historyBytes = 0;

	if (data.breakdown) {
		systemPromptBytes = safeBytes(data.breakdown.systemPromptBytes);
		instructionsBytes = safeBytes(data.breakdown.instructionsBytes);
		builtinToolsBytes = safeBytes(data.breakdown.builtinToolsBytes);
		mcpToolsBytes = safeBytes(data.breakdown.mcpToolsBytes);
		historyBytes = safeBytes(data.breakdown.historyBytes);
	} else {
		systemPromptBytes =
			encoder.encode(data.systemPrompt || "").length +
			encoder.encode(data.skillsPrompt || "").length;
		instructionsBytes = (data.instructions ?? []).reduce((n, x) => n + safeBytes(x.bytes), 0);
		for (const tool of data.toolSpecs ?? []) {
			if (!tool.enabled) continue;
			const b = safeBytes(tool.bytes);
			if (isMcpTool(tool.name)) mcpToolsBytes += b;
			else builtinToolsBytes += b;
		}
	}

	const raw: { id: BreakdownCategoryId; labelKey: string; bytes: number; tone: BreakdownTone }[] = [
		{ id: "systemPrompt", labelKey: msg("시스템 프롬프트"), bytes: systemPromptBytes, tone: "info" },
		{ id: "instructions", labelKey: msg("AGENTS.md"), bytes: instructionsBytes, tone: "ok" },
		{ id: "builtinTools", labelKey: msg("기본 도구"), bytes: builtinToolsBytes, tone: "warn" },
		{ id: "mcpTools", labelKey: msg("MCP 도구"), bytes: mcpToolsBytes, tone: "accent" },
		...(hasServerBreakdown
			? [{ id: "history" as const, labelKey: msg("대화 기록"), bytes: historyBytes, tone: "muted" as const }]
			: []),
	];

	const totalBytes = raw.reduce((sum, x) => sum + x.bytes, 0);
	const items: BreakdownItem[] = raw.map((x) => ({
		...x,
		estTokens: estimateTokensFromBytes(x.bytes),
		pct: totalBytes > 0 ? (x.bytes / totalBytes) * 100 : 0,
	}));
	const totalEstTokens = items.reduce((sum, x) => sum + x.estTokens, 0);

	return { items, totalBytes, totalEstTokens };
}
