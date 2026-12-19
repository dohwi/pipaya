import { devicePrefChangeProblem } from "./device-prefs";

/** Independent last-write-wins records. Never infer this list from the full device report or a backup. */
export const PORTABLE_FIELDS = {
	prefShortcuts: ["bindings", "nativeInputKeys"],
	prefVoice: ["voiceKeyInInputs", "voiceDuckMedia", "voiceDuckLevel"],
	prefDisplay: ["theme", "language", "reducedMotion", "seasonal", "expandWork", "footer", "limitStrip"],
	prefSound: ["sound", "volume", "limitAlert"],
	prefInput: ["sendKey", "runningEnter", "cliRunningEnter", "holdToQueue", "mentionClick", "graphClick", "noticeClick", "mentionHover"],
} as const;
export type PortableKey = keyof typeof PORTABLE_FIELDS;
export const PORTABLE_KEYS = Object.keys(PORTABLE_FIELDS) as PortableKey[];

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export function portableProblem(key: PortableKey, value: unknown): string | null {
	const fields: readonly string[] = PORTABLE_FIELDS[key];
	if (!record(value) || Object.keys(value).length !== fields.length || !fields.every((f) => Object.hasOwn(value, f))) return `invalid ${key} fields`;
	for (const field of fields) {
		const v = value[field];
		if (field === "bindings") {
			if (!record(v) || !Object.values(v).every((x) => typeof x === "string")) return "invalid bindings";
			if (!Object.keys(v).length) continue;
			const problem = devicePrefChangeProblem({ keybindings: v as Record<string, string> });
			if (problem) return problem;
		} else {
			const name = field === "cliRunningEnter" ? "runningEnter" : field;
			const problem = devicePrefChangeProblem({ values: { [name]: v } });
			if (problem) return problem;
		}
	}
	return null;
}
