import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import Type, { type TSchema } from "typebox";
import { MAX_GOAL_CHECKPOINT, MAX_GOAL_OBJECTIVE } from "./shared/goals.ts";
import { GOAL_UPDATE_RULES, type GoalRecord } from "./goals.ts";
import { stringEnum } from "./string-enum.ts";
import type { ToolDef } from "./tools.ts";

/**
 * `goal`: inspect, create, or finish/block/pause this session's long-running goal.
 * Matches Pipaya's action-dispatched built-in tool pattern (`peer`, `schedule`, `workdir`).
 */
export const GOAL_TOOL = "goal";

export interface GoalOps {
	get(): GoalRecord | null;
	create(objective: string, tokenBudget?: number | null): GoalRecord;
	checkpoint(progress: string, nextStep: string): GoalRecord;
	update(status: "complete" | "blocked" | "paused"): GoalRecord;
}

const defineTool = <T extends TSchema>(tool: AgentTool<T>): AgentTool<any> => tool;
const text = (t: string, details: Record<string, unknown> = {}): AgentToolResult<any> => ({ content: [{ type: "text", text: t }], details });

function formatGoal(g: GoalRecord): string {
	const rem = g.tokenBudget !== null ? Math.max(0, g.tokenBudget - g.tokensUsed) : null;
	const lines = [
		`Status: ${g.status}`,
		`Objective: ${g.objective}`,
		...(g.stopReason ? [`Stopped: ${g.stopReason}`] : []),
		...(g.progress ? [`Last checkpoint: ${g.progress}`] : []),
		...(g.nextStep && g.status !== "complete" ? [`Next step: ${g.nextStep}`] : []),
		`Tokens used: ${g.tokensUsed.toLocaleString("en-US")}`,
		...(g.tokenBudget !== null ? [`Token budget: ${g.tokenBudget.toLocaleString("en-US")} (remaining: ${rem!.toLocaleString("en-US")})`] : ["Token budget: none (unbounded)"]),
		`Time used: ${g.timeUsedSeconds}s`,
	];
	return lines.join("\n");
}

const DESCRIPTION = [
	"Auto-continue. create(objective): explicit request only, no unfinished goal; tokenBudget only if requested.",
	"checkpoint(progress,nextStep): verified work, no secrets. update(status): active only; budget-limited may finish.",
	GOAL_UPDATE_RULES,
].join("\n");

export const goalTool: ToolDef = {
	name: GOAL_TOOL,
	description: DESCRIPTION,
	create: (_cwd, _roots, ctx) =>
		defineTool({
			name: GOAL_TOOL,
			label: "goal",
			description: DESCRIPTION,
			parameters: Type.Object({
				action: stringEnum(["get", "create", "checkpoint", "update"]),
				progress: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_GOAL_CHECKPOINT })),
				nextStep: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_GOAL_CHECKPOINT })),
				objective: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_GOAL_OBJECTIVE })),
				tokenBudget: Type.Optional(Type.Integer({ minimum: 1 })),
				status: Type.Optional(stringEnum(["complete", "blocked", "paused"])),
			}),
			executionMode: "sequential",
			async execute(_id, p) {
				const ops = ctx?.goals;
				if (!ops) throw new Error("goals are not enabled on this server");
				if (p.action === "get") {
					const g = ops.get();
					return g ? text(formatGoal(g), { goal: g }) : text("No goal is currently set for this session.", { goal: null });
				}
				if (p.action === "create") {
					if (!p.objective?.trim()) throw new Error("goal create requires `objective`");
					const g = ops.create(p.objective, p.tokenBudget ?? null);
					return text(`Goal started.\n${formatGoal(g)}`, { goal: g });
				}
				if (p.action === "checkpoint") {
					if (!p.progress || !p.nextStep) throw new Error("goal checkpoint requires progress and nextStep");
					const g = ops.checkpoint(p.progress, p.nextStep);
					return text("Checkpoint saved. Continue working on the goal.", { goal: g });
				}
				if (!p.status) throw new Error("goal update requires `status` (complete | blocked | paused)");
				const g = ops.update(p.status);
				const report =
					g.status === "complete"
						? `\nReport the final result along with usage (${g.tokensUsed.toLocaleString("en-US")} tokens${g.tokenBudget !== null ? ` / ${g.tokenBudget.toLocaleString("en-US")} budget` : ""}, ${g.timeUsedSeconds}s).`
						: "";
				return text(`Goal updated to ${g.status}.\n${formatGoal(g)}${report}`, { goal: g });
			},
		}),
};
