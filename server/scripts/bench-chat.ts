/** Run `bun scripts/bench-chat.ts [turns]` in server/ on each revision, without a network or saved chats. */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { newTurns } from "../src/acp/transcript.ts";
import { openDb } from "../src/db.ts";
import { SessionStore, type SessionRecord } from "../src/store.ts";

const count = Number(process.argv[2] ?? 5000);
if (!Number.isSafeInteger(count) || count < 1) throw Error("expected a positive turn count");
const session = (id: string): SessionRecord => ({ id, name: id, title: id, purpose: "", cwd: "/", provider: "echo", model: "local", thinkingLevel: "medium", systemPrompt: "", tools: [], parentId: null, closed: false, createdAt: 1, updatedAt: 1 });
const db = openDb(":memory:");
const store = new SessionStore(db);
const id = "bench";
store.create(session(id));
let seq = 0;
const turn = () => {
	store.appendMessage(id, seq++, { role: "user", content: "explain the latest change", timestamp: 1 });
	store.appendMessage(id, seq++, { role: "assistant", content: [{ type: "text", text: "word ".repeat(200) }],
		usage: { input: 1000, output: 200, totalTokens: 1200, cost: { total: 0.01 } }, timestamp: 2 } as AgentMessage);
};
db.transaction(() => { for (let i = 0; i < count; i++) turn(); })();
function measure(label: string, fn: () => void, n = 31) {
	const times: number[] = [];
	for (let i = 0; i <= n; i++) {
		const start = performance.now();
		fn();
		if (i) times.push(performance.now() - start);
	}
	times.sort((a, b) => a - b);
	const p = (q: number) => times[Math.floor(n * q)]!.toFixed(4);
	console.log(`${label}: p50=${p(0.5)}ms p95=${p(0.95)}ms (${n} samples)`);
}
function usage() {
	const totals = store.usage(id);
	if (totals.turns !== seq / 2 || totals.totalTokens !== seq * 600) throw Error("incorrect usage");
}
console.log(`history: ${count} turns, Bun ${Bun.version}`);
measure("session usage", usage);
measure("append user + assistant and read usage", () => { turn(); usage(); });

// Measure argument corrections separately from idle graph refreshes.
{
	const adb = openDb(":memory:");
	const astore = new SessionStore(adb);
	const aid = "delegate";
	astore.create(session(aid));
	const call = (i: number, task: string) => ({ role: "assistant", api: "acp",
		usage: { input: 10, output: 5, totalTokens: 15, cost: { total: 0.001 } },
		content: [{ type: "text", text: "handing off" }, { type: "toolCall", id: `c${i}`, name: "delegate", arguments: { role: "helper", model: "local", task } }],
		timestamp: 1 } as unknown as AgentMessage);
	adb.transaction(() => {
		for (let i = 0; i < count; i++) {
			astore.appendMessage(aid, i * 2, call(i, `task ${i}`));
			astore.appendMessage(aid, i * 2 + 1, { role: "toolResult", toolName: "delegate", toolCallId: `c${i}`,
				details: { model: "local", turns: 1, usage: { totalTokens: 15 } }, content: [], isError: false, timestamp: 2 } as unknown as AgentMessage);
		}
	})();
	const totals = astore.usage(aid), calls = astore.delegateCalls().length;
	if (totals.turns !== count || totals.totalTokens !== count * 30 || calls !== count) throw Error("incorrect delegate seed");
	const last = astore.nextSeq(aid) - 2;
	let rename = 0;
	measure("replace last delegate arguments and read usage", () => {
		astore.replaceMessage(aid, last, call(count - 1, `renamed ${rename++}`));
		const again = astore.usage(aid);
		if (again.totalTokens !== totals.totalTokens || again.turns !== totals.turns) throw Error("a tool-argument rewrite moved usage");
	});
	measure("unchanged delegate graph", () => {
		if (astore.delegateCalls().length !== calls) throw Error("incorrect delegate count");
	});
	adb.close();
}
db.close();
const history = Array.from({ length: count }, (_, i) => `Review commit ${String(i).padStart(6, "0")} and summarize it.`);
const replay = history.map((text) => ({ text: `[cli] ${text}`, messages: [] }));
replay.push({ text: "new question", messages: [] });
measure("ACP import, rewritten prompts", () => {
	if (newTurns(replay, history, count)[0]?.text !== "new question") throw Error("incorrect match");
}, 5);

// Similar prompts and a short instruction used to collapse a fixed-width prefix index.
const stored = ["r", ...history.map(text => `review the following change in detail: ${text}`)];
const partial = stored.slice(0, Math.max(1, Math.floor(count * 2 / 3))).map(text => ({ text, messages: [] }));
partial.push({ text: "new question", messages: [] });
measure("ACP import, missing tail and common prefix", () => {
	const fresh = newTurns(partial, stored);
	if (fresh.length !== 1 || fresh[0]?.text !== "new question") throw Error("incorrect boundary");
}, 5);
