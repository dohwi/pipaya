import type { AssistantItem } from "./types";

/**
 * Output speed (tokens per second) without the time spent waiting for the first token.
 *
 *  - finished reply: the provider's token count over the time the server saw output arriving (`measuredSpeed`);
 *  - reply being written: providers report tokens only at the end, so characters are turned into tokens with the ratio
 *    the same model showed in its finished replies (`SpeedMeter` + `learnTokens`).
 *
 * Thinking and visible output are kept apart: providers often send a summary of the thinking (or nothing at all), so its
 * characters say something different about tokens than those of an answer or a tool call.
 */
export type OutputKind = "thinking" | "visible";

const CJK = /[\u1100-\u11ff\u3000-\u9fff\uac00-\ud7af\uff00-\uffef]/g;
/** Length in Latin-letter equivalents: a Hangul/Kana/Han character costs about as many tokens as two Latin ones. */
export const textUnits = (s: string): number => s.length + (s.match(CJK)?.length ?? 0);

interface Ratio { tokens: number; units: number }
type Ratios = Record<OutputKind, Ratio>;
/** Before a model has finished a reply here. */
const DEFAULT_TOKENS_PER_UNIT = 0.45;
/** Weight older replies keep each time a new one is learned: follows the kind of work, not one odd reply. */
const KEEP = 0.9;
const ratios = new Map<string, Ratios>();

type Reply = Pick<AssistantItem, "blocks" | "usage" | "provider" | "model" | "stopReason">;
const modelKey = (r: { provider?: string; model?: string }) => `${r.provider ?? ""}/${r.model ?? ""}`;

function unitsOf(blocks: AssistantItem["blocks"]): Record<OutputKind, number> {
	const n = { thinking: 0, visible: 0 };
	for (const b of blocks) {
		if (b.type === "thinking") n.thinking += textUnits(b.text);
		else if (b.type === "text") n.visible += textUnits(b.text);
		else if (b.type === "tool") n.visible += textUnits(JSON.stringify(b.args ?? {}));
	}
	return n;
}

/** Learn from a finished reply how many tokens this model's characters stand for. */
export function learnTokens(reply: Reply): void {
	const output = reply.usage?.output ?? 0;
	if (!output || reply.stopReason === "error" || reply.stopReason === "aborted") return;
	const units = unitsOf(reply.blocks);
	const reasoning = Math.min(output, reply.usage?.reasoning ?? 0);
	const key = modelKey(reply);
	const known = ratios.get(key) ?? { thinking: { tokens: 0, units: 0 }, visible: { tokens: 0, units: 0 } };
	const add = (kind: OutputKind, tokens: number, n: number) => {
		if (tokens <= 0 || n <= 0) return;
		const r = known[kind];
		known[kind] = { tokens: r.tokens * KEEP + tokens, units: r.units * KEEP + n };
	};
	if (units.thinking && !reasoning) {
		// Thinking was shown but not counted apart: one ratio for the whole reply.
		const total = units.thinking + units.visible;
		add("thinking", output * (units.thinking / total), units.thinking);
		add("visible", output * (units.visible / total), units.visible);
	} else {
		add("thinking", reasoning, units.thinking);
		add("visible", output - reasoning, units.visible);
	}
	ratios.set(key, known);
}

export function tokensPerUnit(model: { provider?: string; model?: string }, kind: OutputKind): number {
	const r = ratios.get(modelKey(model))?.[kind];
	return r?.units ? r.tokens / r.units : DEFAULT_TOKENS_PER_UNIT;
}

/** Shorter than this, network buffering decides the figure, not the model. */
const MIN_MS = 500;
const MIN_TOKENS = 20;

type Timed = Pick<AssistantItem, "blocks" | "usage" | "outputMs" | "visibleMs">;

/** Tokens of a finished reply and the time they took, or null when it was too short, arrived in one piece or its timing is unknown. */
function speedSample(item: Timed): { tokens: number; ms: number } | null {
	const output = item.usage?.output ?? 0;
	const reasoning = item.usage?.reasoning ?? 0;
	const { outputMs = 0, visibleMs = 0 } = item;
	// Reasoning may run (partly) out of sight before the first delta; what follows it is timed exactly.
	const visible = output - reasoning;
	if (reasoning > 0 && visible >= MIN_TOKENS && visibleMs >= MIN_MS) return { tokens: visible, ms: visibleMs };
	if (reasoning > 0 && !item.blocks.some((b) => b.type === "thinking" && b.text)) return null;
	return output >= MIN_TOKENS && outputMs >= MIN_MS ? { tokens: output, ms: outputMs } : null;
}

/** Speed of one finished reply, or null when it cannot be told. */
export function measuredSpeed(item: Timed): number | null {
	const s = speedSample(item);
	return s && s.tokens / (s.ms / 1000);
}

/** All tokens over all output time, so a long reply weighs more than a short one. `count`: replies that could be measured. */
export function averageSpeed(items: Timed[]): { rate: number; count: number } | null {
	let tokens = 0, ms = 0, count = 0;
	for (const item of items) {
		const s = speedSample(item);
		if (!s) continue;
		tokens += s.tokens;
		ms += s.ms;
		count++;
	}
	return count ? { rate: tokens / (ms / 1000), count } : null;
}

/** Only the last few seconds count, so the figure follows the stream. */
const WINDOW_MS = 3_000;

/** Speed of the reply being written. `ts` is the server's event time, so network jitter does not matter. */
export class SpeedMeter {
	private samples: { ms: number; kind: OutputKind; units: number }[] = [];
	private span = 0;
	private last: { ts: number; kind: OutputKind } | null = null;

	reset(): void {
		this.samples = [];
		this.span = 0;
		this.last = null;
	}

	add(ts: number, kind: OutputKind, text: string): void {
		const last = this.last;
		this.last = { ts, kind };
		// The first piece has no known duration, and the pause between thinking and answer can hide more thinking.
		if (!last || last.kind !== kind) return;
		const ms = Math.max(0, ts - last.ts);
		this.samples.push({ ms, kind, units: textUnits(text) });
		this.span += ms;
		while (this.samples.length > 1 && this.span - this.samples[0]!.ms >= WINDOW_MS) this.span -= this.samples.shift()!.ms;
	}

	/** Estimated tokens per second, or null until there is enough to judge. */
	rate(model: { provider?: string; model?: string }): number | null {
		if (this.span < MIN_MS) return null;
		const per = { thinking: tokensPerUnit(model, "thinking"), visible: tokensPerUnit(model, "visible") };
		const tokens = this.samples.reduce((n, s) => n + s.units * per[s.kind], 0);
		return tokens > 0 ? tokens / (this.span / 1000) : null;
	}
}
