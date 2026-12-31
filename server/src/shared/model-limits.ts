import { modelMakerOf } from "./model-maker";

interface Window {
	id?: string;
	label: string;
	group?: string;
	usedPercent: number;
	resetsAt?: number | null;
}
interface Reading {
	status: string;
	checkedAt?: number;
	windows: readonly Window[];
}

function agyPool(name?: string) {
	const maker = modelMakerOf(name);
	if (maker === "gemini") return "gemini";
	if (maker === "claude" || maker === "openai") return "third";
	return undefined;
}

const words = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

/** Only match known account windows and the model's own pool (see the CLI parsers in acp/quota.ts). */
function applies(agent: string, value: string | undefined, w: Window): boolean {
	if (agent === "agy") {
		const group = agyPool(w.group);
		const bucket = w.id?.startsWith("3p-") ? "third" : agyPool(w.id);
		if (group && bucket && group !== bucket) return false;
		const pool = group ?? bucket;
		return !!pool && pool === agyPool(value);
	}
	let scope: string | undefined;
	if (agent === "claude") {
		if (w.id === "five_hour" || w.id === "seven_day") return true;
		scope = w.id === "seven_day_opus" ? "opus" : w.id === "seven_day_sonnet" ? "sonnet" : w.label.split(" · ")[1];
		if (!scope) return !w.id && (w.label === "5-hour" || w.label === "Weekly");
	} else if (agent === "codex") {
		scope = w.group;
		if (!scope) return !w.id || w.id === "primary" || w.id === "secondary";
	} else return false;
	const model = words(value ?? "");
	const required = words(scope);
	return required.length > 0 && required.every(word => model.includes(word));
}

/** An absent, failed or reset reading is not evidence that an account is exhausted. Without a reset
 * time, only trust a full window for the normal CLI reading interval. Never probe accounts here. */
export function modelLimitReached(reading: Reading | undefined, agent: string, value: string | undefined, now = Date.now()): boolean {
	if (reading?.status !== "ok") return false;
	return reading.windows.some(w => w.usedPercent === 100 && (w.resetsAt && w.resetsAt > 0
		? w.resetsAt > now : now - (reading.checkedAt ?? now) < 5 * 60_000) && applies(agent, value, w));
}
