import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { UserMessage } from "@earendil-works/pi-ai";
import { conflict } from "./errors.ts";
import { agentQueue, queuedText, sentText, type Waiting } from "./session-helpers.ts";
import type { Deferred, Live } from "./session-types.ts";

type Entry = { text: string; content: Exclude<UserMessage["content"], string>; hops: number; onStart?: () => void };
type Held = Extract<Deferred, { kind: "message" }>;

/** Only ordinary peer follow-ups batch. Never move mail across a /compact barrier. */
export class PeerBatches {
	private parts = new WeakMap<AgentMessage, Entry[]>();
	readonly hops = new WeakMap<AgentMessage, number>();
	constructor(private publish: (id: string, event: "message_queued" | "message_dequeued", item: Waiting) => void) {}

	private slots(live: Live) {
		const slots: { message: AgentMessage; held?: Held }[] = [];
		for (const message of agentQueue(live, "follow_up") ?? []) if (this.parts.has(message)) slots.push({ message });
		for (const held of live.deferred ?? []) if (held.kind === "message" && this.parts.has(held.message)) slots.push({ message: held.message, held });
		return slots;
	}

	private update(id: string, message: AgentMessage, held?: Held): void {
		const parts = this.parts.get(message)!;
		const text = parts.map(p => p.text).join("\n\n");
		const slot = { mode: "follow_up" as const, ...(held ? { deferred: true } : {}) };
		const old = queuedText(message);
		if (message.role !== "user") return;
		message.content = [{ type: "text", text }, ...parts.flatMap(p => p.content)];
		this.hops.set(message, Math.max(...parts.map(p => p.hops)));
		sentText.set(message, text);
		if (held) {
			held.text = text;
			held.onStart = () => {
				for (const part of parts) {
					try { part.onStart?.(); }
					catch (e) { console.error(`[sessions] deferred peer watch failed for ${id}:`, e); }
				}
			};
		}
		this.publish(id, "message_dequeued", { ...slot, text: old });
		this.publish(id, "message_queued", { ...slot, text });
	}

	private pending(live: Live) {
		const barrier = live.deferred?.findLastIndex(d => d.kind === "compact") ?? -1;
		return this.slots(live).find(s => live.deferred?.length ? s.held && live.deferred.indexOf(s.held) > barrier : !s.held);
	}

	/** Called synchronously after all asynchronous preparation, before the queue is touched. */
	merge(id: string, live: Live, message: AgentMessage, text: string, onStart?: () => void): boolean {
		if (message.role !== "user" || !Array.isArray(message.content)) return false;
		const entry = { text, content: message.content.slice(1), hops: this.hops.get(message)!, onStart };
		const slot = this.pending(live);
		if (!slot) {
			this.parts.set(message, [entry]);
			return false;
		}
		const parts = this.parts.get(slot.message)!;
		if (parts.length >= 64 || queuedText(slot.message).length + text.length > 64_000) throw conflict("peer batch full; stop sending and report to the user");
		if (!slot.held) onStart?.();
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
			if (index < 0 || parts.length === 1) continue;
			parts.splice(index, 1);
			this.update(id, message, held);
			return true;
		}
		return false;
	}

	/** A person joining the queue goes before the pending peer batch, not before a command. */
	prioritize(id: string, live: Live): void {
		const slot = this.pending(live);
		if (!slot) return;
		if (slot.held) {
			const queue = live.deferred!;
			queue.splice(queue.indexOf(slot.held), 1);
			queue.push(slot.held);
		} else {
			const queue = agentQueue(live, "follow_up")!;
			queue.splice(queue.indexOf(slot.message), 1);
			queue.push(slot.message);
		}
		const row = { mode: "follow_up" as const, text: queuedText(slot.message), ...(slot.held ? { deferred: true } : {}) };
		this.publish(id, "message_dequeued", row);
		this.publish(id, "message_queued", row);
	}
}
