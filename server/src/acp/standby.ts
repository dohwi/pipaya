import { statSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import type { AcpAgentKind, AcpLaunch } from "./profiles.ts";
import { AcpRpc, RpcError } from "./rpc.ts";

interface Target { profile: string; cwd: string; launch: AcpLaunch; resume?: string }
interface Slot extends Target {
	rpc: AcpRpc;
	folder: string;
	timer: ReturnType<typeof setTimeout>;
}

// A worktree can be replaced at the same path while the menu is open.
function folderId(cwd: string) {
	const st = statSync(cwd, { bigint: true });
	return `${st.dev}:${st.ino}`;
}

/** One short-lived process per server. Never open a conversation, attach MCP, or send a prompt. */
export class AcpStandby {
	private slot?: Slot;
	private closing?: Promise<void>;
	private last = -Infinity;
	constructor(private readonly ttl = 15_000) {}

	prepare(target: Target, agent: AcpAgentKind): boolean {
		if (this.slot) {
			// A hover is lower priority than the menu or an unsent draft. No eviction, and
			// no indefinite renewal from repeatedly passing over an old chat.
			if (target.resume) return this.matches(this.slot, target);
			if (this.matches(this.slot, target)) {
				// Typing sends a hint every 10s. Acknowledge it for a full TTL, not just
				// the remainder of the initial menu hint, or Enter may hit a cold CLI.
				this.slot.timer.refresh();
				return true;
			}
			void this.clear();
			return false;
		}
		if (this.closing || Date.now() - this.last < 2_000) return false;
		this.last = Date.now();
		const folder = folderId(target.cwd);
		const rpc = new AcpRpc(target.launch, target.cwd, () => {}, async () => { throw new RpcError(-32601, "Method not found"); });
		const expire = () => { if (this.slot?.rpc === rpc) this.clear(); };
		const timer = setTimeout(expire, target.resume ? Math.min(this.ttl, 8_000) : this.ttl);
		timer.unref?.();
		this.slot = { ...target, folder, rpc, timer };
		void rpc.initialize().then(init => {
			// Antigravity defers its expensive startup until the first session RPC. A single
			// read-only, cwd-filtered list primes it without creating a phantom conversation.
			// Never wait on the list for the real session/new, page through it or retain its result.
			if (this.slot?.rpc !== rpc || target.resume || agent !== "agy" || !init.agentCapabilities?.sessionCapabilities?.list) return;
			void rpc.request("session/list", { cwd: target.cwd }).catch(() => { if (rpc.dead) expire(); });
		}, expire);
		return true;
	}

	private matches(slot: Slot, target: Target) {
		return !slot.rpc.dead && slot.resume === target.resume && slot.profile === target.profile && slot.cwd === target.cwd
			&& isDeepStrictEqual(slot.launch, target.launch) && slot.folder === folderId(target.cwd);
	}

	take(target: Target): AcpRpc | undefined {
		const slot = this.slot;
		if (!slot || slot.resume !== target.resume) return;
		if (!this.matches(slot, target)) {
			void this.clear();
			return;
		}
		this.slot = undefined;
		clearTimeout(slot.timer);
		return slot.rpc;
	}

	forgetSession(id: string) {
		if (this.slot?.resume === id) void this.clear();
	}

	clear(profile?: string) {
		const slot = this.slot;
		if (!slot || (profile && slot.profile !== profile)) return this.closing;
		this.slot = undefined;
		clearTimeout(slot.timer);
		return this.closing = slot.rpc.close().catch(() => {}).finally(() => { this.closing = undefined; });
	}
}
