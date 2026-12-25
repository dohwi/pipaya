/**
 * Which device-local settings apply to THIS device (OS, runtime, and pointer capabilities).
 *
 * Shared by both the Settings panes (to hide dead controls that never run on this device) and Settings search
 * (so searching never jumps to a hidden row). Each predicate mirrors the exact runtime gate in its feature:
 *  - `desktopSend`: `Composer.svelte` skips Enter/Mod+Enter send when `isTouch()` (`(pointer: coarse)`).
 *  - `touchHold`: `SendControls.svelte` enables send-button long-press only when `(pointer: coarse)`.
 *  - `hover`: `mention-hover.svelte.ts` opens hover cards only when `(hover: hover)`.
 *  - `tray`: only the Windows and macOS apps draw a tray icon (`tray.ts`).
 *  - `voiceDuck`: `media-duck.ts` is a no-op on `"unsupported"` (iOS, where media volume is read-only).
 */
import { mediaDuckCapability, type MediaDuckCapability } from "./media-duck";
import { touchOnly } from "./settings-phone";
import { hasTray } from "./tray";

export interface SettingsDeviceCaps {
	/** Primary pointer is coarse (touch): matches `isTouch()` / `(pointer: coarse)`. */
	coarse: boolean;
	/** Primary pointer can hover: matches `(hover: hover)`. */
	hover: boolean;
	/** Media ducking capability on this OS/runtime. */
	voiceDuck: MediaDuckCapability;
	/** The app has a tray (menu bar) icon. */
	tray?: boolean;
}

export type DeviceSettingGate = "desktopSend" | "touchHold" | "hover" | "voiceDuck" | "tray";

export const isTouchOnlyDevice = (c: Pick<SettingsDeviceCaps, "coarse" | "hover">): boolean =>
	touchOnly({ coarse: c.coarse, hover: c.hover });

export const showDesktopSendKeys = (c: Pick<SettingsDeviceCaps, "coarse">): boolean => !c.coarse;
export const showTouchHoldToQueue = (c: Pick<SettingsDeviceCaps, "coarse">): boolean => c.coarse;
export const showMentionHover = (c: Pick<SettingsDeviceCaps, "hover">): boolean => c.hover;
export const showVoiceDucking = (c: Pick<SettingsDeviceCaps, "voiceDuck">): boolean => c.voiceDuck !== "unsupported";
export const showVoiceDuckLevel = (c: Pick<SettingsDeviceCaps, "voiceDuck">): boolean =>
	c.voiceDuck !== "android" && c.voiceDuck !== "unsupported";

export function settingVisibleOnDevice(gate: DeviceSettingGate, c: SettingsDeviceCaps): boolean {
	switch (gate) {
		case "desktopSend":
			return showDesktopSendKeys(c);
		case "touchHold":
			return showTouchHoldToQueue(c);
		case "hover":
			return showMentionHover(c);
		case "voiceDuck":
			return showVoiceDucking(c);
		case "tray":
			return !!c.tray;
	}
}

export function readSettingsDeviceCaps(): SettingsDeviceCaps {
	const hasMatchMedia = typeof matchMedia === "function";
	return {
		coarse: hasMatchMedia ? matchMedia("(pointer: coarse)").matches : false,
		hover: hasMatchMedia ? matchMedia("(hover: hover)").matches : true,
		voiceDuck: mediaDuckCapability(),
		tray: hasTray(),
	};
}

/** Re-read pointer capabilities whenever the OS or browser switches input mode (e.g. tablet docking a mouse). */
export function subscribeSettingsDeviceCaps(onChange: (caps: SettingsDeviceCaps) => void): () => void {
	if (typeof matchMedia !== "function") return () => {};
	const coarseMq = matchMedia("(pointer: coarse)");
	const hoverMq = matchMedia("(hover: hover)");
	const update = () => onChange(readSettingsDeviceCaps());
	coarseMq.addEventListener?.("change", update);
	hoverMq.addEventListener?.("change", update);
	return () => {
		coarseMq.removeEventListener?.("change", update);
		hoverMq.removeEventListener?.("change", update);
	};
}
