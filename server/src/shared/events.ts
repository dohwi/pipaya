/**
 * Every event name the server publishes over SSE/WebSocket.
 * Single source of truth shared by `server/src/schemas.ts` and `client/src/lib/api.ts`:
 * EventSource only delivers names registered here, so deriving both sides from this tuple prevents silent drops.
 */
export const EVENT_TYPES = [
	"session_created",
	"session_updated",
	"workdir_changed",
	"app_settings_changed",
	"session_deleted",
	"session_forked",
	"group_created",
	"group_updated",
	"group_deleted",
	"terminal_created",
	"terminal_updated",
	"terminal_closed",
	"acp_state",
	"run_started",
	"run_finished",
	"run_limit",
	"session_budget",
	"run_retrying",
	"run_model_switched",
	"run_queued",
	"compaction_started",
	"compaction_finished",
	"compaction_failed",
	"context_updated",
	"agent_start",
	"agent_end",
	"turn_start",
	"turn_end",
	"message_start",
	"message_update",
	"message_end",
	"reply_dropped",
	"tool_execution_start",
	"tool_execution_update",
	"tool_execution_end",
	"question_requested",
	"question_resolved",
	"queue_recovery",
	"queue_changed",
	"message_queued",
	"message_dequeued",
	"provider_updated",
	"configuration_updated",
	"acp_usage_updated",
	"skills_updated",
	"tool_icons_updated",
	"mcp_updated",
	"schedules_updated",
	"goals_updated",
	"server_update_changed",
	"locales_updated",
	"client_settings_updated",
	"sidebar_icons_updated",
	"device_prefs_requested",
	"device_prefs_reported",
	"extension_settings_updated",
	"extension_panel_updated",
	"extensions_updated",
	"extension_error",
	"extension_event",
	"extension_entry",
	"notification",
	"device_revoked",
	"session_unread",
	"workspace_changed",
	"follow_up_suggestions",
	"session_rewound",
	"peer_event",
] as const;

export type EventType = (typeof EVENT_TYPES)[number];

export const PEER_EVENT_KINDS = ["create", "send", "steer", "follow_up", "answer", "report", "question"] as const;
export type PeerEventKind = (typeof PEER_EVENT_KINDS)[number];

/** Ephemeral live signal emitted when one session hands off a message, answer, or server watch report to another. */
export interface PeerEventData {
	from: string;
	to: string;
	kind: PeerEventKind;
	group?: string;
}

/** A device-confirmed change in the requesting session, never a model message. */
export interface SettingsChange {
	id: number;
	seq: number;
	at: number;
	changes: import("./device-prefs.ts").DevicePrefDelta[];
}

/** A transcript boundary immediately before message `seq`, or at the live tail. */
export interface WorkdirChange {
	id: number;
	seq: number;
	from: string;
	to: string;
	back: boolean;
	at: number;
	/** Who moved the session. Absent on records written before this was recorded, which say nothing about it. */
	actor?: "user" | "agent" | "system" | "peer";
	/** The session behind a peer move (`actor: "peer"`), by id and by its then-current `@name`. */
	peerId?: string;
	peerName?: string;
	/** Permanent chat home change, distinct from returning to the existing home. */
	home?: boolean;
}
