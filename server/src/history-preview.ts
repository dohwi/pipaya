import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Database } from "bun:sqlite";

/** Only defer ordinary, single-block output. Mixed media, ACP rendering hints, and
 * large custom metadata must always follow the normal image/response policy. */
export function toolPreview(message: AgentMessage) {
	if (message.role !== "toolResult" || !["read", "bash", "grep"].includes(message.toolName)
		|| (message.details && typeof message.details === "object" && ("acp" in message.details || "image" in message.details))
		|| !Array.isArray(message.content) || message.content.length !== 1) return;
	const block = message.content[0];
	if (block?.type !== "text" || typeof block.text !== "string") return;
	const bytes = Buffer.byteLength(block.text);
	if (bytes > 4096) return { bytes, message: { ...message, content: [] } };
}

/** Kept in the same transaction as the source row. Data written by older builds
 * has no preview; it is projected on read rather than backfilled at startup. */
export function saveToolPreview(db: Database, id: string, seq: number, message: AgentMessage) {
	const preview = toolPreview(message);
	if (!preview) return;
	const data = JSON.stringify(preview.message);
	if (Buffer.byteLength(data) > 4096) return;
	db.query("INSERT INTO tool_previews(session_id, seq, data, bytes) VALUES (?, ?, ?, ?)").run(id, seq, data, preview.bytes);
}
