import { flushUpdateDrafts } from "./composer/draft-flush";
import { prepareUpdateWindows } from "./session-windows.svelte";
import { isTauri, openExternal } from "./tauri";
import { attended, notificationPlatform } from "./notifications";
import { APK_NAME, DOWNLOAD_PREFIX, fetchLatestRelease, isNewer } from "./update-check";
import { LocalizedError, t } from "./i18n";
import { serverUpdater } from "./server-update.svelte";
import type { Api } from "./api";

/**
 * Update flow for the installed app.
 *  - Windows / macOS: Tauri updater. The bundle is verified against the public key in tauri.conf.json, installed,
 *    and the app restarts. Nothing is installed without the user pressing the button.
 *  - Android: after the user requests an update, Android 12+ can install it without another prompt.
 *    The system may still require confirmation. Older versions open the APK viewer directly.
 *  - iOS and the browser: nothing to update from here.
 *
 * "Update the server too": when the connected server can update itself (see server-update.svelte.ts) and the user agrees,
 * the server goes first. The app's own install restarts the app, so anything after it would never run, and a new app
 * against an old server is the mismatch this exists to prevent.
 */
type Phase = "idle" | "checking" | "available" | "downloading" | "ready" | "ready-install" | "install-error" | "restart-error" | "error";

const AUTO = "pipaya.update.auto"; // "0" turns the startup check off

const NOTIFY = "pipaya.update.notify";

type Mode = "desktop" | "android" | "none";
function mode(): Mode {
	if (!isTauri()) return "none";
	const p = notificationPlatform();
	return p === "desktop" ? "desktop" : p === "android" ? "android" : "none";
}

class Updater {
	upToDate = $state(false);
	private retrying = $state(false);
	// The busy phase also covers preflight, the optional server update and native installation.
	stage = $state<"checking" | "server" | "download" | "installing">("download");
	phase = $state<Phase>("idle");
	version = $state("");
	current = $state("");
	progress = $state(0); // 0..1, 0 while the size is unknown
	error = $state("");
	/** A desktop startup prompt must not mount a focus-taking modal in a background webview. */
	private prompt = $state<"settings" | "pending" | "open">("settings");
	auto = $state(localStorage.getItem(AUTO) !== "0");
	notify = $state(localStorage.getItem(NOTIFY) !== "0");
	supported = mode() !== "none";

	/** Gives the open server connection; set by the app so this file need not import the store. */
	connection: (() => { api: Api | null; serverId: string | null }) | null = null;
	/** The sidecar belongs to this process even while a remote server is in view. */
	desktopTarget?: () => { checked: boolean; local: Api | null; sending: boolean; unsavedFiles: boolean };
	/** The result of the server step of the last install, for the dialog to explain. */
	serverStep = $state<"" | "updated" | "pending" | "skipped" | "failed">("");

	private update: import("@tauri-apps/plugin-updater").Update | null = null;
	private apkUrl: string | null = null;
	private busy = false;

	constructor() {
		// Show the installed version right away instead of waiting for the first update check.
		if (this.supported) {
			void import("@tauri-apps/api/app")
				.then(({ getVersion }) => getVersion())
				.then((v) => { if (!this.current) this.current = v; })
				.catch(() => {});
		}
	}

	get progressLabel(): string {
		if (this.phase === "ready") return t("재시작하는 중…");
		if (this.phase === "checking") return t("확인하는 중…");
		if (this.phase !== "downloading") return "";
		if (this.stage === "checking") return t("확인하는 중…");
		if (this.stage === "server") return serverUpdater.progressLabel || t("서버를 업데이트하는 중…");
		if (this.stage === "installing") return t("설치하는 중…");
		return t("업데이트를 내려받는 중…");
	}

	get visible(): boolean {
		return (this.retrying || this.phase === "restart-error" || this.phase === "available" || this.phase === "downloading" || this.phase === "ready" || this.phase === "ready-install" || this.phase === "install-error") && this.prompt === "open";
	}

	setAuto(on: boolean) {
		this.auto = on;
		if (!on && this.prompt === "pending") this.dismiss();
		localStorage.setItem(AUTO, on ? "1" : "0");
	}

	setNotify(on: boolean) {
		this.notify = on;
		if (!on && this.prompt === "pending") this.dismiss();
		localStorage.setItem(NOTIFY, on ? "1" : "0");
	}

	/** Focus and visibility can return in either order when restoring from the taskbar. */
	resumeOffer() {
		if (this.prompt === "pending" && this.phase === "available" && attended()) this.showOffer();
	}

	showOffer() {
		if (this.phase === "available" || this.phase === "ready-install" || this.phase === "install-error") this.prompt = "open";
	}

	dismiss() {
		this.prompt = "settings";
	}

	/** Called at every launch: respects the setting; a newer version can be offered silently. */
	autoCheck() {
		if (!this.supported || !this.auto || this.phase !== "idle") return;
		void this.check(false);
	}

	/** `manual` shows "up to date" and errors; a background check stays silent. */
	async check(manual = true): Promise<void> {
		if (!this.supported || this.busy || this.phase === "downloading" || this.phase === "ready" || this.phase === "restart-error") return;
		if (this.phase === "ready-install") {
			this.showOffer();
			return;
		}
		this.retrying = this.visible && this.phase === "install-error";
		this.busy = true;
		this.error = "";
		this.serverStep = "";
		this.upToDate = false;
		this.phase = "checking";
		try {
			const { getVersion } = await import("@tauri-apps/api/app");
			this.current = await getVersion();
			if (mode() === "desktop") {
				const { check } = await import("@tauri-apps/plugin-updater");
				const found = await check({ timeout: 15000 });
				await this.update?.close().catch(() => {});
				this.update = found;
				if (found) this.found(found.version, manual);
				else this.none();
			} else {
				const info = await fetchLatestRelease();
				this.apkUrl = info.apkUrl;
				if (isNewer(info.version, this.current)) this.found(info.version, manual);
				else this.none();
			}
		} catch (e) {
			this.phase = this.retrying ? "install-error" : manual ? "error" : "idle";
			if (manual) this.error = e instanceof LocalizedError ? e.message : t("업데이트를 확인하지 못했습니다");
		} finally {
			this.retrying = false;
			this.busy = false;
		}
	}

	private found(version: string, manual: boolean) {
		this.version = version;
		this.phase = "available";
		if (!manual && !(this.auto && this.notify)) this.prompt = "settings";
		else if (!manual && mode() === "desktop" && !attended()) this.prompt = "pending";
		else this.prompt = "open";
	}

	private none() {
		this.upToDate = true;
		this.prompt = "settings";
		this.phase = "idle";
		this.version = "";
	}

	/** Only a link from this repository's latest release is ever used (checked when the release is parsed). */
	private apkLink(): string {
		return this.apkUrl && this.apkUrl.startsWith(DOWNLOAD_PREFIX) ? this.apkUrl : `${DOWNLOAD_PREFIX}${APK_NAME}`;
	}

	/** Android: download inside the app, then request installation. */
	private async installAndroid(): Promise<void> {
		const { invoke } = await import("@tauri-apps/api/core");
		this.phase = "downloading";
		this.progress = 0;
		this.error = "";
		try {
			await invoke("plugin:pipaya-push|download_apk", { url: this.apkLink() });
			for (let i = 0; i < 20 * 60 * 10; i++) {
				const s = await invoke<{ state: string; done: number; total: number; error: string }>("plugin:pipaya-push|update_progress");
				if (s.state === "error") throw new Error(s.error || "download failed");
				if (s.total > 0) this.progress = Math.min(1, s.done / s.total);
				if (s.state === "done") break;
				if (s.state === "installing") { this.phase = "available"; return; }
				if (i === 20 * 60 * 10 - 1) throw new Error("download timeout");
				await new Promise((r) => setTimeout(r, 300));
			}
			this.progress = 1;
			await this.openInstaller(invoke);
		} catch {
			// The native side is missing or the download failed: the browser can still fetch the APK.
			this.phase = "available";
			await openExternal(this.apkLink());
		}
	}

	/** Requests installation. The first time, Android asks the user to allow installs from this app; then try again. */
	private async openInstaller(invoke: typeof import("@tauri-apps/api/core").invoke): Promise<void> {
		this.stage = "installing";
		const r = await invoke<{ needsPermission?: boolean; failed?: boolean }>("plugin:pipaya-push|install_apk");
		if (r?.failed) {
			this.error = t("업데이트를 설치하지 못했습니다");
			this.phase = "available";
			return;
		}
		if (r?.needsPermission) {
			// the settings page is open; when the user comes back with the switch on, install again
			this.phase = "ready-install";
			this.waitForReturn(invoke);
			return;
		}
		// Cancelled, or handed off to the legacy installer.
		this.phase = "available";
	}

	private waitForReturn(invoke: typeof import("@tauri-apps/api/core").invoke) {
		const again = async () => {
			if (document.visibilityState !== "visible") return;
			document.removeEventListener("visibilitychange", again);
			this.phase = "downloading";
			try { await this.openInstaller(invoke); } catch { this.phase = "available"; await openExternal(this.apkLink()); }
		};
		document.addEventListener("visibilitychange", again);
	}

	/** The open server offers to update itself, so the dialog can ask. */
	get serverOffer(): boolean {
		return serverUpdater.available && Boolean(this.connection?.().api);
	}

	/**
	 * Updates the server first when the user agreed. A server that could not be updated never blocks the app update:
	 * the app is newer-or-equal on the wire (protocol is backward compatible), so the user is told and can retry later.
	 */
	private async updateServerFirst(): Promise<void> {
		this.serverStep = "";
		const conn = this.connection?.();
		if (!conn?.api || !serverUpdater.available || !serverUpdater.withApp) return;
		this.stage = "server";
		const outcome = await serverUpdater.apply(conn.api);
		this.serverStep = outcome === "updated" ? "updated" : outcome === "pending" ? "pending" : serverUpdater.error ? "failed" : "skipped";
	}

	private checkEditors() {
		const target = this.desktopTarget?.();
		const unknown = () => new LocalizedError(t("로컬 서버 상태를 확인하지 못했습니다. 잠시 후 다시 시도하세요."));
		if (!target?.checked) throw unknown();
		if (target.sending) throw new LocalizedError(t("이전 메시지를 보내는 중입니다. 잠시 후 다시 시도하세요"));
		if (target.unsavedFiles) throw new LocalizedError(t("편집 중인 파일을 저장하거나 변경을 취소한 뒤 업데이트하세요."));
		return target;
	}

	private async checkDesktop(): Promise<void> {
		const target = this.checkEditors();
		const unknown = () => new LocalizedError(t("로컬 서버 상태를 확인하지 못했습니다. 잠시 후 다시 시도하세요."));
		if (!target.local) return; // no sidecar started in this app
		const status = await target.local.serverUpdateStatus(AbortSignal.timeout(5000)).catch(() => { throw unknown(); });
		switch (status.restartBlocker) {
			case "goal": throw new LocalizedError(t("로컬 서버에서 목표가 진행 중입니다. 완료하거나 일시정지한 뒤 업데이트하세요."));
			case "terminal": throw new LocalizedError(t("업데이트하면 로컬 터미널이 종료됩니다. 작업을 저장하고 터미널을 닫은 뒤 다시 시도하세요."));
			case "work": throw new LocalizedError(t("로컬 서버 작업이 끝난 뒤 업데이트하세요."));
			case null: return;
			default: throw unknown();
		}
	}

	/** Desktop: download, verify, install, restart. Android: download in the app and request installation. */
	async install(): Promise<void> {
		if (this.phase !== "available" || this.busy) return;
		const android = mode() === "android";
		const update = this.update;
		if (!android && !update) return;
		this.error = "";
		this.progress = 0;
		this.stage = "checking";
		this.phase = "downloading";
		try {
			if (!android) await this.checkDesktop();
			await this.updateServerFirst();
			this.stage = "download";
			if (android) return this.installAndroid();
			if (!update) return;
			let total = 0;
			let got = 0;
			await update.download((event) => {
				if (event.event === "Started") total = event.data.contentLength ?? 0;
				else if (event.event === "Progress") {
					got += event.data.chunkLength;
					this.progress = total ? Math.min(1, got / total) : 0;
				}
			});
			this.stage = "checking";
			const unsaved = () => new LocalizedError(t("열린 대화의 초안이나 첨부파일을 저장하지 못했습니다. 확인 후 다시 시도하세요."));
			if (!await prepareUpdateWindows()) throw unsaved();
			await this.checkDesktop();
			// On Windows install() may exit without pagehide or another JavaScript turn.
			if (!await flushUpdateDrafts()) throw unsaved();
			this.checkEditors();
			this.stage = "installing";
			await update.install();
			this.phase = "ready";
			const { relaunch } = await import("@tauri-apps/plugin-process");
			await relaunch();
		} catch (e) {
			if (this.phase === "ready") {
				this.phase = "restart-error";
				this.error = t("설치가 끝났습니다. 앱을 종료한 뒤 다시 열어 주세요.");
			} else {
				// Retry checks fetch a fresh resource. Don't retain a blocked download in native memory.
				await update?.close().catch(() => {});
				this.update = null;
				this.phase = "install-error";
				this.error = e instanceof LocalizedError ? e.message : t("업데이트를 설치하지 못했습니다");
			}
		}
	}
}

export const updater = new Updater();
