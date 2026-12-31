/** Shared limits and status values for per-session goals (`session_goals`). */
export const GOAL_STATUSES = ["active", "paused", "blocked", "usage_limited", "budget_limited", "complete"] as const;
export type GoalStatus = (typeof GOAL_STATUSES)[number];

/** Maximum objective length in characters (matches Codex `ThreadGoal`). */
export const MAX_GOAL_OBJECTIVE = 4000;
export const MAX_GOAL_CHECKPOINT = 500;

/** Explanations for automatic stops not already explained by the goal status. */
export const GOAL_STOP_REASONS = ["empty", "repeated", "tool_loop", "turn_limit", "unmetered", "restart", "run_error", "session_budget"] as const;
export type GoalStopReason = (typeof GOAL_STOP_REASONS)[number];
