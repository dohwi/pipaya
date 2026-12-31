/**
 * Device preferences an agent may change: what the app keeps on each device (theme, shortcuts, language, zoom, terminal
 * look, ...) rather than on the server. The server never applies them itself: it validates a change, keeps it until the
 * device fetches it, and the device applies it (`/device-prefs`). Shared so the server's validation and the client's
 * applying read the same list.
 */

type Spec =
	| { kind: "bool" }
	| { kind: "enum"; values: readonly (string | number)[] }
	| { kind: "num"; min: number; max: number }
	| { kind: "accent" }
	| { kind: "lang" }
	| { kind: "object"; fields: Record<string, Spec | { kind: "string"; max: number } | { kind: "strings"; values: readonly string[] }> }
	| { kind: "launch" };

export const FOOTER_ITEM_IDS = ["context", "cost", "cache", "speed", "elapsed", "agents", "skills", "mcp", "roles", "templates", "commands"] as const;

export const ACCENT_COLORS = ["blue", "teal", "green", "violet", "rose", "mono"] as const;

export function isCustomAccent(value: unknown): value is `#${string}` {
	return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);
}

export const DEVICE_PREF_SPECS = {
	accentColor: { kind: "accent" },
	theme: { kind: "enum", values: ["system", "dark", "light"] },
	language: { kind: "lang" },
	sound: { kind: "bool" },
	volume: { kind: "num", min: 0, max: 200 },
	uiScale: { kind: "num", min: 50, max: 200 },
	expandWork: { kind: "bool" },
	holdToQueue: { kind: "bool" },
	mcpAutocomplete: { kind: "bool" },
	mentionClick: { kind: "enum", values: ["peek", "open"] },
	graphClick: { kind: "enum", values: ["peek", "open"] },
	noticeClick: { kind: "enum", values: ["peek", "open"] },
	mentionHover: { kind: "bool" },
	seasonal: { kind: "bool" },
	sendKey: { kind: "enum", values: ["enter", "mod-enter"] },
	runningEnter: { kind: "enum", values: ["steer", "queue"] },
	cliRunningEnter: { kind: "enum", values: ["steer", "queue"] },
	reducedMotion: { kind: "enum", values: ["system", "on"] },
	nativeInputKeys: { kind: "bool" },
	voiceKeyInInputs: { kind: "bool" },
	voiceDuckMedia: { kind: "bool" },
	voiceDuckLevel: { kind: "num", min: 0, max: 80 },
	tray: { kind: "bool" },
	limitStrip: { kind: "enum", values: ["auto", "off"] },
	limitAlert: { kind: "enum", values: [0, 10, 20, 30] },
	terminal: {
		kind: "object",
		fields: {
			fontFamily: { kind: "string", max: 300 },
			fontSize: { kind: "num", min: 8, max: 32 },
			lineHeight: { kind: "num", min: 1, max: 2 },
			cursorBlink: { kind: "bool" },
			scrollback: { kind: "num", min: 0, max: 100_000 },
			appKeysFirst: { kind: "bool" },
		},
	},
	footer: {
		kind: "object",
		fields: {
			order: { kind: "strings", values: FOOTER_ITEM_IDS },
			hidden: { kind: "strings", values: FOOTER_ITEM_IDS },
			layout: { kind: "enum", values: ["auto", "wrap", "scroll"] },
			align: { kind: "enum", values: ["center", "start"] },
			speed: { kind: "enum", values: ["latest", "average", "both"] },
		},
	},
	/** New-chat default connection on this device for the server the change came through. */
	launchDefault: { kind: "launch" },
} as const satisfies Record<string, Spec>;

export type DevicePrefKey = keyof typeof DEVICE_PREF_SPECS;
export const DEVICE_PREF_KEYS = Object.keys(DEVICE_PREF_SPECS) as DevicePrefKey[];

/** Shortcut action ids look like `toggleSidebar`; the device reports which ones it knows. */
export const ACTION_ID = /^[a-zA-Z][a-zA-Z0-9]{0,39}$/;
/** `Mod`, `Alt`, `Shift` in that order, then one to three keys named after `KeyboardEvent.code` without `Key`/`Digit`. */
export const COMBO = /^(?:Mod\+)?(?:Alt\+)?(?:Shift\+)?[A-Z0-9][A-Za-z0-9]{0,19}(?:\+[A-Z0-9][A-Za-z0-9]{0,19}){0,2}$/;
export const LANG_TAG = /^[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,3}$/;

/** Only bounded preference values belong on the transcript; never copy a device report. */
export type DevicePrefValue = string | number | boolean;
export interface DevicePrefDelta {
	key: string;
	before?: DevicePrefValue;
	after?: DevicePrefValue;
}

/** What an agent asks a device to change. `keybindings`: combo, `""` to unbind, `null` back to the default. */
export interface DevicePrefChange {
	values?: Partial<Record<DevicePrefKey, unknown>>;
	keybindings?: Record<string, string | null>;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function check(path: string, spec: Spec | { kind: "string"; max: number } | { kind: "strings"; values: readonly string[] }, v: unknown): string | null {
	switch (spec.kind) {
		case "accent":
			return isCustomAccent(v) || ACCENT_COLORS.some((c) => c === v) ? null : `${path} must be a preset or #RRGGBB`;
		case "bool":
			return typeof v === "boolean" ? null : `${path} must be true or false`;
		case "enum":
			return spec.values.includes(v as never) ? null : `${path} must be one of ${spec.values.map((x) => JSON.stringify(x)).join(", ")}`;
		case "num":
			return typeof v === "number" && Number.isFinite(v) && v >= spec.min && v <= spec.max ? null : `${path} must be a number from ${spec.min} to ${spec.max}`;
		case "string":
			return typeof v === "string" && v.trim().length <= spec.max ? null : `${path} must be a string of at most ${spec.max} characters`;
		case "strings":
			return Array.isArray(v) && v.every((x) => spec.values.includes(x as string)) ? null : `${path} must be a list of ${spec.values.join(", ")}`;
		case "lang":
			return v === "system" || (typeof v === "string" && LANG_TAG.test(v)) ? null : `${path} must be "system" or a lowercase language tag such as "ko", "en", "pt-br"`;
		case "launch": {
			if (v === "server" || v === "recent") return null;
			const ok = isObj(v) && typeof v.provider === "string" && v.provider.length > 0 && v.provider.length <= 128 &&
				(v.profile === undefined || (typeof v.profile === "string" && v.profile.length > 0 && v.profile.length <= 128)) &&
				Object.keys(v).every((k) => k === "provider" || k === "profile");
			return ok ? null : `${path} must be "server", "recent" or { provider, profile? } (profile: the agent CLI account id)`;
		}
		case "object": {
			if (!isObj(v)) return `${path} must be an object`;
			const unknown = Object.keys(v).filter((k) => !Object.hasOwn(spec.fields, k));
			if (unknown.length) return `${path} has no field ${unknown.join(", ")} (fields: ${Object.keys(spec.fields).join(", ")})`;
			for (const [k, x] of Object.entries(v)) {
				const problem = check(`${path}.${k}`, spec.fields[k]!, x);
				if (problem) return problem;
			}
			return null;
		}
	}
}

/** Why `change` cannot be sent, or null when it can. Objects (`terminal`, `footer`) may name only the fields to change. */
export function devicePrefChangeProblem(change: DevicePrefChange): string | null {
	const values = change.values ?? {};
	const binds = change.keybindings ?? {};
	if (!isObj(values)) return "values must be an object";
	if (!isObj(binds)) return "keybindings must be an object";
	if (!Object.keys(values).length && !Object.keys(binds).length) return "nothing to change: give values and/or keybindings";
	const unknown = Object.keys(values).filter((k) => !(k in DEVICE_PREF_SPECS));
	if (unknown.length) return `unknown preference ${unknown.join(", ")} (known: ${DEVICE_PREF_KEYS.join(", ")})`;
	for (const [k, v] of Object.entries(values)) {
		const problem = check(k, DEVICE_PREF_SPECS[k as DevicePrefKey], v);
		if (problem) return problem;
	}
	if (Object.keys(binds).length > 100) return "keybindings: at most 100 actions at once";
	for (const [id, combo] of Object.entries(binds)) {
		if (!ACTION_ID.test(id)) return `keybindings: "${id}" is not an action id`;
		if (combo !== null && combo !== "" && !(typeof combo === "string" && COMBO.test(combo)))
			return `keybindings.${id} must be a combo like "Mod+Shift+K" or "Mod+B+V" (Mod = Ctrl/⌘; keys as KeyboardEvent.code without Key/Digit), "" to unbind, or null for the default`;
	}
	return null;
}
