import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import Type, { type TSchema } from "typebox";
import type { ChangeResult, DevicePrefsEntry, PendingChange } from "./device-prefs.ts";
import { DEVICE_PREF_KEYS, type DevicePrefChange } from "./shared/device-prefs.ts";
import type { ToolDef } from "./tools.ts";

/**
 * `app_settings`: the agent reads and changes what the user's app keeps on each device (theme, language, zoom, sounds,
 * keyboard shortcuts, terminal look, footer, input behaviour, new-chat default). The device applies the change itself,
 * with the setters the Settings screen uses, so it lands exactly like a change made by hand.
 */

export const DEVICE_PREFS_TOOL = "app_settings";
const ACTIONS = ["devices", "show", "set"] as const;
type Action = (typeof ACTIONS)[number];

export interface DevicePrefsOps {
	list(): DevicePrefsEntry[];
	get(deviceId: string): DevicePrefsEntry | undefined;
	request(deviceId: string, change: DevicePrefChange): PendingChange;
	waitFor(id: string, ms: number, signal?: AbortSignal): Promise<ChangeResult | null>;
	/** The display name, OS and client a device reported for notifications, when it did. */
	describe?(deviceId: string): string | undefined;
}

const defineTool = <T extends TSchema>(tool: AgentTool<T>): AgentTool<any> => tool;
const text = (t: string, details: Record<string, unknown> = {}): AgentToolResult<any> => ({ content: [{ type: "text", text: t }], details });
const ago = (ms: number) => (ms < 90_000 ? `${Math.round(ms / 1000)}s ago` : `${Math.round(ms / 60_000)}m ago`);

const DESCRIPTION = [
	"Read or change the user's app settings that live on each device rather than on the server: theme, language, app zoom, notification sound and volume, keyboard shortcuts, terminal font/size/scrollback, footer items, send key, click behaviour, reduced motion, voice-input ducking, the account-limit strip, and the device's new-chat default connection. The device applies the change itself, exactly like the Settings screen. Pick `action`; each uses only the parameters named here.",
	"devices: the devices with the app open now (id, name, when they last reported). show (device?): one device's current values and every shortcut action with its combo and default. set (device?, values?, keybindings?): change them; the answer says what the device applied.",
	`values keys: ${DEVICE_PREF_KEYS.join(", ")}. theme system|dark|light · language "system" or a tag the device has (en, ko, ...) · volume 0-200 · uiScale 50-200 (steps of 10) · voiceDuckLevel 0-80 · limitAlert 0|10|20|30 · sendKey enter|mod-enter · runningEnter or cliRunningEnter steer|queue · mentionClick/graphClick/noticeClick peek|open · reducedMotion system|on · limitStrip auto|off · terminal { fontFamily, fontSize 8-32, lineHeight 1-2, cursorBlink, scrollback 0-100000, appKeysFirst } · footer { order, hidden, layout auto|wrap|scroll, align center|start } (both: only the fields to change) · launchDefault "server" | "recent" | { provider, profile? }.`,
	"keybindings: { <action id>: combo } with combos like \"Mod+Shift+K\" or \"Mod+B+V\" (Mod = Ctrl/⌘, then Alt, Shift, then up to three keys named as KeyboardEvent.code without Key/Digit: K, 1, Comma, BracketLeft, ArrowUp, F6), \"\" to unbind, null back to the default. A combo another action holds is taken from it.",
	"`device` defaults to the device where the app is in front (normally the one the user is typing on); when several are open and none is in front, call `devices` and name one. Server-wide settings (models, tools, MCP, skills, compaction, ...) use server_settings or the dedicated tool; see pipaya-usage. For manual changes link [Shortcuts](pipaya://settings/keys). Only change what the user asked for.",
].join("\n");

function describe(e: DevicePrefsEntry, now: number, label?: string): string {
	const lines = [`Device ${e.deviceId}${label ? ` (${label})` : ""} · reported ${ago(now - e.reportedAt)}${e.app ? ` · ${e.app}` : ""}`];
	lines.push("Values:");
	for (const [k, v] of Object.entries(e.values)) lines.push(`- ${k}: ${JSON.stringify(v)}`);
	if (e.languages?.length) lines.push(`Languages it can show: ${e.languages.join(", ")}`);
	lines.push("Shortcuts (id: combo [default] — label; * = changed, fixed = cannot change):");
	for (const k of e.keybindings) {
		const mark = k.fixed ? " fixed" : k.combo !== k.default ? " *" : "";
		lines.push(`- ${k.id}: ${k.combo || "(none)"} [${k.default || "none"}]${mark}${k.label ? ` — ${k.label}` : ""}`);
	}
	return lines.join("\n");
}

export const devicePrefsTool: ToolDef = {
	name: DEVICE_PREFS_TOOL,
	description: "Read or change app settings kept on the user's device: theme, language, zoom, sounds, keyboard shortcuts, terminal, footer, input behaviour.",
	create(_cwd, _roots, ctx) {
		return defineTool({
			name: DEVICE_PREFS_TOOL,
			label: "App settings",
			description: DESCRIPTION,
			parameters: Type.Object({
				action: Type.Unsafe<Action>({ type: "string", enum: [...ACTIONS] }),
				device: Type.Optional(Type.String({ minLength: 1, maxLength: 80, description: "show, set: device id from `devices` (default: the most recent one)" })),
				values: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "set: preferences to change" })),
				keybindings: Type.Optional(Type.Record(Type.String(), Type.Union([Type.String(), Type.Null()]), { description: "set: action id -> combo, \"\" to unbind, null for the default" })),
			}),
			executionMode: "sequential",
			async execute(_id, p, signal) {
				const ops = ctx?.devicePrefs;
				if (!ops) throw new Error("app settings cannot be changed from this session");
				const now = Date.now();
				const devices = ops.list();
				const label = (id: string) => ops.describe?.(id);
				const pick = (): DevicePrefsEntry => {
					if (p.device) {
						const hit = ops.get(p.device);
						if (!hit) throw new Error(`no device "${p.device}" has the app open (devices: ${devices.map((d) => d.deviceId).join(", ") || "none"})`);
						return hit;
					}
					const open = devices.filter((d) => d.live);
					if (!open.length) throw new Error("no device has the app open right now: the user has to open pipaya (desktop, web or phone) first");
					if (open.length > 1 && !open[0]!.focused) throw new Error(`several devices have the app open and none is in front: name one with \`device\` (${open.map((d) => `${d.deviceId}${label(d.deviceId) ? ` (${label(d.deviceId)})` : ""}`).join(", ")})`);
					return open[0]!;
				};
				const a: Action = p.action;
				switch (a) {
					case "devices": {
						if (!devices.length) return text("No device has the app open right now.", { action: a });
						const state = (d: DevicePrefsEntry) => (d.focused ? "open, in front" : d.live ? "open" : "closed");
						return text(devices.map((d) => `- ${d.deviceId}${label(d.deviceId) ? ` (${label(d.deviceId)})` : ""} · ${state(d)} · reported ${ago(now - d.reportedAt)}`).join("\n"), { action: a, devices: devices.map((d) => d.deviceId) });
					}
					case "show": {
						const d = pick();
						return text(describe(d, now, label(d.deviceId)), { action: a, device: d.deviceId });
					}
					case "set": {
						const d = pick();
						const change = ops.request(d.deviceId, { ...(p.values ? { values: p.values } : {}), ...(p.keybindings ? { keybindings: p.keybindings } : {}) });
						const result = await ops.waitFor(change.id, 15_000, signal);
						if (!result) return text(`Sent to device ${d.deviceId}, but it did not confirm within 15s (the app may be in the background). It applies the change when it comes back within 5 minutes.`, { action: a, device: d.deviceId, change: change.id, confirmed: false });
						const lines = [`Device ${d.deviceId} applied: ${result.applied.join(", ") || "nothing"}.`];
						for (const s of result.skipped) lines.push(`- skipped ${s.key}: ${s.reason}`);
						return text(lines.join("\n"), { action: a, device: d.deviceId, change: change.id, confirmed: true, applied: result.applied, skipped: result.skipped });
					}
				}
				throw new Error(`unknown app_settings action "${String(a)}"`);
			},
		});
	},
};
