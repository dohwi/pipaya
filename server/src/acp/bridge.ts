import { randomBytes, timingSafeEqual } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { AcpMcpServer } from "./agent.ts";

export type AcpBridgeEntry = Extract<AcpMcpServer, { type: "http" }>;

export const ACP_BRIDGE_PATH = "/mcp/session/:id";

/** Use the actual bound port, including when listen({ port: 0 }) chose it. Never use request Host headers. */
export function acpBridgeBaseUrl(address: AddressInfo | string | null, host: string, port: number): string {
	const bound = address && typeof address !== "string" ? address : undefined;
	const addr = bound?.address ?? host;
	const local = addr === "0.0.0.0" ? "127.0.0.1" : addr === "::" ? "::1" : addr;
	return `http://${local.includes(":") && !local.startsWith("[") ? `[${local}]` : local}:${bound?.port ?? port}`;
}

/** A capability belongs to one instance of a live ACP session, not to its persisted transcript or CLI session id. */
export class AcpBridge {
	private readonly live = new Map<string, { bearer: Buffer; lifecycle: AbortController }>();

	constructor(private readonly baseUrl: () => string) {}

	open(id: string): { entry: AcpBridgeEntry; revoke: () => void } {
		const url = new URL(ACP_BRIDGE_PATH.replace(":id", encodeURIComponent(id)), this.baseUrl()).href;
		const value = `Bearer ${randomBytes(32).toString("base64url")}`;
		const lease = { bearer: Buffer.from(value), lifecycle: new AbortController() };
		this.live.get(id)?.lifecycle.abort();
		this.live.set(id, lease);
		return {
			entry: { type: "http", name: "pipaya", url, headers: [{ name: "Authorization", value }] },
			revoke: () => {
				if (this.live.get(id) === lease) this.live.delete(id);
				lease.lifecycle.abort();
			},
		};
	}

	authorize(id: string, authorization: string | undefined): AbortSignal | undefined {
		const lease = this.live.get(id);
		if (!lease || !authorization) return undefined;
		const given = Buffer.from(authorization);
		return lease.bearer.length === given.length && timingSafeEqual(lease.bearer, given) ? lease.lifecycle.signal : undefined;
	}
}

export const ACP_BRIDGE_TOOLS: ReadonlyMap<string, string> = new Map([
	["peer", "Message, inspect, or manage other sessions (@names)."],
	["delegate", "Give a self-contained task to a one-off subagent and wait for its report."],
	["schedule", "Manage scheduled prompts. Only schedule work the user requested."],
	["goal", "Read or update the session goal. Create only on explicit request; complete only after verification."],
	["generate_image", "Generate or edit an image and save it in the workspace."],
	["ask_user", "Ask the user about an important ambiguity or irreversible decision and wait for the answer."],
]);
