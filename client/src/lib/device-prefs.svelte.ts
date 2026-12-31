/** Live link between this device's preferences and every connected server (see device-prefs.ts). */
import type { DevicePrefChange } from "@shared/device-prefs";
import type { Api } from "./api";
import { type ApplyResult, applyDevicePrefChange, buildReport, type DevicePrefsHost } from "./device-prefs";
import { getLangPref, languages, t } from "./i18n";

interface Target { api: Api; serverId: string }

/** Reports to every connected server (on connect, on a change, and every few minutes) and applies what they queue. */
export class DevicePrefsLink {
	private targets = new Map<string, Target>();
	private timer?: ReturnType<typeof setTimeout>;
	private applying = new Set<string>();
	/** Changes already applied here, so a lost acknowledgement never applies one twice. */
	private done = new Map<string, ApplyResult>();
	private stopWatch?: () => void;

	constructor(
		private host: DevicePrefsHost,
		private deviceId: () => string,
		private notice: (text: string) => void,
		private app?: () => string | undefined,
	) {}

	/** Report again whenever a preference changes here (by hand or otherwise). */
	watch() {
		this.stopWatch?.();
		let first = true;
		this.stopWatch = $effect.root(() => {
			$effect(() => {
				JSON.stringify([this.host.prefs.captureFull(), this.host.prefs.bindings, getLangPref(), languages()]);
				if (first) { first = false; return; }
				this.changed();
			});
		});
	}

	/** Start reporting to a server (again after a reconnect); an older server without the route is left alone. */
	attach(serverId: string, api: Api) {
		this.targets.set(serverId, { api, serverId });
		void this.reportTo(this.targets.get(serverId)!);
		if (!this.timer) this.schedule();
	}

	detach(serverId: string) {
		this.targets.delete(serverId);
	}

	/** Something changed on this device: tell the servers soon, so an agent reads what is true. */
	changed() {
		clearTimeout(this.timer);
		this.timer = setTimeout(() => { this.reportAll(); this.schedule(); }, 800);
	}

	/** `device_prefs_requested` from one server: only the device it names fetches and applies. */
	onEvent(serverId: string, data: { deviceId?: unknown; id?: unknown }) {
		if (data.deviceId !== this.deviceId()) return;
		const target = this.targets.get(serverId);
		if (target) void this.pull(target);
	}

	dispose() {
		clearTimeout(this.timer);
		this.timer = undefined;
		this.stopWatch?.();
		this.targets.clear();
	}

	private schedule() {
		clearTimeout(this.timer);
		// inside the server's 10-minute presence window
		this.timer = setTimeout(() => { this.reportAll(); this.schedule(); }, 4 * 60_000);
	}

	private reportAll() {
		for (const target of this.targets.values()) void this.reportTo(target);
	}

	private async reportTo(target: Target) {
		if (this.targets.get(target.serverId) !== target) return;
		try {
			const { pending } = await target.api.reportDevicePrefs(this.deviceId(), buildReport(this.host, target.serverId, this.app?.()));
			for (const p of pending) await this.applyOne(target, p);
		} catch { /* older server or offline: nothing to report to */ }
	}

	private async pull(target: Target) {
		try {
			const { pending } = await target.api.pendingDevicePrefs(this.deviceId());
			for (const p of pending) await this.applyOne(target, p);
		} catch { /* offline */ }
	}

	private async applyOne(target: Target, p: DevicePrefChange & { id: string; quiet?: boolean; trackChanges?: boolean }) {
		const key = `${target.serverId}\0${p.id}`;
		if (this.targets.get(target.serverId) !== target || this.applying.has(key)) return;
		const previous = this.done.get(key);
		if (previous) { await target.api.ackDevicePrefs(this.deviceId(), p.id, previous).catch(() => {}); return; }
		this.applying.add(key);
		try {
			// A newer server asks for a diff (`trackChanges`); a repeated delivery acks this same stored result.
			const result = applyDevicePrefChange(this.host, target.serverId, p, p.trackChanges === true);
			this.done.set(key, result);
			if (this.done.size > 50) this.done.delete(this.done.keys().next().value!);
			await target.api.ackDevicePrefs(this.deviceId(), p.id, result).catch(() => {});
			if ((result.changes ?? result.applied).length && !p.quiet) this.notice(t("에이전트가 앱 설정을 바꿨습니다"));
			void this.reportTo(target);
		} finally {
			this.applying.delete(key);
		}
	}
}
