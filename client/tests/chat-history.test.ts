import { expect, test } from "bun:test";
import { loadBackTo } from "../src/lib/chat-history";

const now = async () => {};
function history(start: number, step = 40) {
	return {
		hasEarlier: start > 0, historyStart: start, earlierRevision: 0, earlierFailed: false, calls: 0,
		async loadEarlier() {
			this.calls++;
			this.historyStart = Math.max(0, this.historyStart - step);
			this.hasEarlier = this.historyStart > 0;
			this.earlierRevision++;
		},
	};
}

test("pages back only as far as the message", async () => {
	const h = history(200);
	expect(await loadBackTo(h, 130, () => true, now)).toBe(true);
	expect(h.calls).toBe(2);
	expect(await loadBackTo(h, 150, () => true, now)).toBe(true);
	expect(h.calls).toBe(2);
});

test("stops on failure, on cancel and when the history never moves", async () => {
	const failed = history(200);
	failed.loadEarlier = async () => { failed.earlierFailed = true; };
	expect(await loadBackTo(failed, 0, () => true, now)).toBe(false);

	const cancelled = history(200);
	expect(await loadBackTo(cancelled, 0, () => cancelled.calls < 2, now)).toBe(false);
	expect(cancelled.calls).toBe(2);

	const stuck = history(200);
	stuck.loadEarlier = async () => { stuck.calls++; };
	expect(await loadBackTo(stuck, 0, () => true, now)).toBe(false);
	expect(stuck.calls).toBe(20);
});

test("waits out a chat that is still syncing", async () => {
	const h = history(40);
	const load = h.loadEarlier.bind(h);
	let refused = 0;
	h.loadEarlier = async () => { if (refused++ >= 3) await load(); };
	expect(await loadBackTo(h, 0, () => true, now)).toBe(true);
});
