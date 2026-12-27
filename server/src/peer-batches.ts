import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { UserMessage } from "@earendil-works/pi-ai";
import { conflict } from "./errors.ts";
import { agentQueue, queuedText, sentText, type Waiting } from "./session-helpers.ts";
import type { Deferred, Live } from "./session-types.ts";

type Entry = { text: string; content: Exclude<UserMessage["content"], string>; hops?: number; onStart?: () => void };
type Held = Extract<Deferred, { kind: "message" }>;

/** Only ordinary peer follow-ups batch. Never move mail across a /compact barrier. */
export class PeerBatches {
	private steers = new WeakMap<AgentMessage, () => void>();
	private parts = new WeakMap<AgentMessage, Entry[]>();
	readonly remote = new WeakSet<AgentMessage>();
	readonly hops = new WeakMap<AgentMessage, number>();
	constructor(private publish: (id: string, event: "message_queued" | "message_dequeued", item: Waiting) => void) {}

	private slots(live: Live, afterLastCommand = false) {
		const slots: { message: AgentMessage; held?: Held }[] = [];
		for (const message of agentQueue(live, "follow_up") ?? []) if (this.parts.has(message)) slots.push({ message });
		for (const held of live.deferred ?? []) {
			if (held.kind === "compact") {
				if (afterLastCommand) slots.length = 0;
			} else if (this.parts.has(held.message)) slots.push({ message: held.message, held });
		}
		return slots;
	}

	private update(id: string, message: AgentMessage, held?: Held): void {
		const parts = this.parts.get(message)!;
		const text = parts.map(p => p.text).join("\n\n");
		const slot = { mode: "follow_up" as const, ...(held ? { deferred: true } : {}) };
		const old = queuedText(message);
		if (message.role !== "user") return;
		message.content = [{ type: "text", text }, ...parts.flatMap(p => p.content)];
		if (this.hops.has(message)) this.hops.set(message, Math.max(...parts.map(p => p.hops!)));
		sentText.set(message, text);
		if (held) held.text = text;
		this.publish(id, "message_dequeued", { ...slot, text: old });
		this.publish(id, "message_queued", { ...slot, text });
	}

	watchSteer(message: AgentMessage, onStart: () => void): void {
		this.steers.set(message, onStart);
	}

	/** A watch belongs to the work that actually starts, never a retractable queue row. */
	start(id: string, message: AgentMessage): void {
		const steer = this.steers.get(message);
		const parts = this.parts.get(message);
		if (!steer && !parts) return;
		this.parts.delete(message);
		this.steers.delete(message);
		for (const onStart of steer ? [steer] : parts!.map(p => p.onStart)) {
			try { onStart?.(); }
			catch (e) { console.error(`[sessions] peer watch failed for ${id}:`, e); }
		}
	}

	/** Called synchronously after all asynchronous preparation, before the queue is touched. */
	merge(id: string, live: Live, message: AgentMessage, text: string, onStart?: () => void): boolean {
		if (message.role !== "user" || !Array.isArray(message.content)) return false;
		const entry = { text, content: message.content.slice(1), hops: this.hops.get(message), onStart };
		// Keep remote batches separate: only local prompts can attach inbox mail.
		// Append to the last slot only, so a removed command cannot reorder later arrivals.
		const slot = this.slots(live, true).at(-1);
		if (!slot || !!slot.held !== !!live.deferred?.length || this.remote.has(slot.message) !== this.remote.has(message)) {
			this.parts.set(message, [entry]);
			return false;
		}
		const parts = this.parts.get(slot.message)!;
		if (parts.length >= 64 || queuedText(slot.message).length + text.length > 64_000) throw conflict("peer batch full; stop sending and report to the user");
		parts.push(entry);
		this.update(id, slot.message, slot.held);
		return true;
	}

	/** Peer tools list and retract individual entries, not the entire UI row. */
	expand(live: Live, queue: Waiting[]): Waiting[] {
		const slots = this.slots(live);
		return queue.flatMap(q => {
			const slot = slots.find(s => !!s.held === !!q.deferred && q.mode === "follow_up" && queuedText(s.message) === q.text);
			return slot ? this.parts.get(slot.message)!.map(p => ({ ...q, text: p.text })) : [q];
		});
	}

	retract(id: string, live: Live, text: string): boolean {
		for (const { message, held } of this.slots(live)) {
			const parts = this.parts.get(message)!;
			const index = parts.findIndex(p => p.text === text);
			if (index < 0) continue;
			if (parts.length === 1) return false;
			parts.splice(index, 1);
			this.update(id, message, held);
			return true;
		}
		return false;
	}

	/** Cancelling a command can expose a user already queued on the other side of it. */
	commandRemoved(id: string, live: Live): void {
		const queue = live.deferred!;
		const barrier = queue.findLastIndex(item => item.kind === "compact");
		if (queue.some((item, i) => i > barrier && item.kind === "message" && item.origin === "user")) this.prioritize(id, live);
	}

	/** Stable partition: removing a command can leave multiple batches, even in both queues. */
	prioritize(id: string, live: Live): void {
		for (const { message, held } of this.slots(live, true)) {
			if (held) {
				const queue = live.deferred!;
				queue.splice(queue.indexOf(held), 1);
				queue.push(held);
			} else {
				const queue = agentQueue(live, "follow_up")!;
				queue.splice(queue.indexOf(message), 1);
				if (live.deferred?.length) live.deferred.push({ kind: "message", text: queuedText(message), message, origin: "peer" });
				else queue.push(message);
			}
			const row = { mode: "follow_up" as const, text: queuedText(message) };
			this.publish(id, "message_dequeued", held ? { ...row, deferred: true } : row);
			this.publish(id, "message_queued", live.deferred?.length ? { ...row, deferred: true } : row);
		}
	}
}
