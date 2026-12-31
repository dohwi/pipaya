import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { APK_NAME, DOWNLOAD_PREFIX, RELEASE_API, fetchLatestRelease, isNewer, parseRelease, parseVersion } from "../src/lib/update-check";

const body = "Rolling client build from `main`.\n\nCommit: abc\nVersion: 0.1.12\nBuild: [GitHub Actions](https://example.test)";
const release = (over: Record<string, unknown> = {}) => ({
	body,
	assets: [{ name: APK_NAME, browser_download_url: `${DOWNLOAD_PREFIX}${APK_NAME}` }],
	...over,
});

describe("version comparison", () => {
	test("parses plain, v-prefixed and beta/canary versions, and nothing else", () => {
		expect(parseVersion("0.1.12")).toEqual([0, 1, 12]);
		expect(parseVersion(" v1.2.3 ")).toEqual([1, 2, 3]);
		expect(parseVersion("1.2.3-canary.4")).toEqual([1, 2, 3, 4]);
		expect(parseVersion("1.2.3-beta.4")).toEqual([1, 2, 3, 4]);
		for (const bad of ["", "1.2", "1.2.3-rc.1", "1.2.3-beta", "1.2.3-beta.01", "a.b.c", "1.2.3.4"]) expect(parseVersion(bad)).toBeNull();
	});
	test("compares numerically, not as text", () => {
		expect(isNewer("0.1.10", "0.1.9")).toBe(true);
		expect(isNewer("0.2.0", "0.1.99")).toBe(true);
		expect(isNewer("1.0.0", "0.9.9")).toBe(true);
		expect(isNewer("0.1.9", "0.1.10")).toBe(false);
		expect(isNewer("0.1.6", "0.1.6")).toBe(false);
	});
	test("orders canary builds and rejects links for the other channel", () => {
		expect(isNewer("1.2.3-canary.10", "1.2.3-canary.9")).toBe(true);
		expect(isNewer("1.2.3-canary.10", "1.2.3")).toBe(false);
		const canary = process.env.VITE_PIPAYA_CHANNEL === "canary";
		const tag = canary ? "canary" : "latest";
		expect(RELEASE_API).toEndWith(`/tags/${tag}`);
		expect(DOWNLOAD_PREFIX).toEndWith(`/download/${tag}/`);
		expect(APK_NAME).toBe(canary ? "pipaya-canary-android-arm64.apk" : "pipaya-android-arm64.apk");
		const wrong = DOWNLOAD_PREFIX.replace(`/${tag}/`, canary ? "/latest/" : "/canary/") + APK_NAME;
		expect(parseRelease({ body: "Version: 1.2.3-canary.10", assets: [{ name: APK_NAME, browser_download_url: wrong }] })).toEqual({ version: "1.2.3-canary.10", apkUrl: null });
	});
	test("orders beta builds below canary builds and both below stable", () => {
		expect(isNewer("1.2.3-canary.1", "1.2.3-beta.9")).toBe(true);
		expect(isNewer("1.2.3-beta.9", "1.2.3-canary.1")).toBe(false);
		expect(isNewer("1.2.3-beta.2", "1.2.3-beta.1")).toBe(true);
		expect(isNewer("1.2.3-beta.1", "1.2.3-beta.1")).toBe(false);
		expect(isNewer("1.2.3-beta.1", "1.2.3")).toBe(false);
		expect(isNewer("1.2.3", "1.2.3-canary.1")).toBe(true);
		expect(isNewer("1.2.4-beta.1", "1.2.3-canary.9")).toBe(true); // a new base beats any run of the old one
	});
	test("an Android release body names a beta version like any other", () => {
		const beta = "Version: 1.2.3-beta.4\nBuild: [actions](https://example.test)";
		expect(parseRelease(release({ body: beta }))).toEqual({ version: "1.2.3-beta.4", apkUrl: `${DOWNLOAD_PREFIX}${APK_NAME}` });
		expect(parseRelease({ body: "Version: 1.2.3-beta" })).toBeNull();
		expect(parseRelease({ body: "Version: 1.2.3-beta.04" })).toBeNull();
	});
	test("an unreadable version never counts as an update", () => {
		expect(isNewer("garbage", "0.1.0")).toBe(false);
		expect(isNewer("0.1.1", "")).toBe(false);
		expect(isNewer("1.2.3-beta.x", "1.2.3-beta.1")).toBe(false);
	});
});

describe("release parsing", () => {
	test("reads the version and the APK link", () => {
		expect(parseRelease(release())).toEqual({ version: "0.1.12", apkUrl: `${DOWNLOAD_PREFIX}${APK_NAME}` });
	});
	test("ignores an APK link that does not point at this repository's latest release", () => {
		const evil = release({ assets: [{ name: APK_NAME, browser_download_url: "https://evil.example/pipaya.apk" }] });
		expect(parseRelease(evil)).toEqual({ version: "0.1.12", apkUrl: null });
		const other = release({ assets: [{ name: APK_NAME, browser_download_url: "https://github.com/someone/else/releases/download/latest/x.apk" }] });
		expect(parseRelease(other)?.apkUrl).toBeNull();
	});
	test("rejects responses that are not our release", () => {
		for (const bad of [null, "x", {}, { body: 5 }, { body: "no version here" }, { body: "Version: latest" }]) expect(parseRelease(bad)).toBeNull();
	});
	test("a missing asset list still yields the version", () => {
		expect(parseRelease({ body })).toEqual({ version: "0.1.12", apkUrl: null });
	});
});

describe("fetching", () => {
	const reply = (status: number, payload: unknown) => (async () => new Response(JSON.stringify(payload), { status })) as unknown as typeof fetch;
	test("returns the parsed release", async () => {
		expect((await fetchLatestRelease(reply(200, release()))).version).toBe("0.1.12");
	});
	test("fails on HTTP errors and unexpected bodies", async () => {
		await expect(fetchLatestRelease(reply(403, {}))).rejects.toThrow("403");
		await expect(fetchLatestRelease(reply(200, { body: "x" }))).rejects.toThrow("Unexpected");
	});
});

describe("updater configuration", () => {
	const conf = JSON.parse(readFileSync(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"));
	test("verifies updates with a public key and downloads over HTTPS from this repository", () => {
		const u = conf.plugins.updater;
		expect(u.pubkey).toMatch(/^[A-Za-z0-9+/=]{100,}$/);
		expect(u.endpoints).toEqual([`https://github.com/dohwi/pipaya/releases/download/latest/latest.json`]);
	});
	test("update artifacts are produced only by the release workflow, so local builds need no private key", () => {
		expect(conf.bundle.createUpdaterArtifacts).toBeUndefined();
		const workflow = readFileSync(new URL("../../.github/workflows/client-release.yml", import.meta.url), "utf8");
		expect(workflow).toContain('bun scripts/release-config.ts windows');
		expect(readFileSync(new URL('../scripts/release-config.ts', import.meta.url), 'utf8')).toContain('createUpdaterArtifacts: true');
	});
	test("the updater is a desktop-only dependency and capability, so Android and iOS builds are unaffected", () => {
		const cargo = readFileSync(new URL("../src-tauri/Cargo.toml", import.meta.url), "utf8");
		expect(cargo).toMatch(/\[target\.'cfg\(not\(any\(target_os = "android", target_os = "ios"\)\)\)'\.dependencies\][^[]*tauri-plugin-updater/);
		const desktop = JSON.parse(readFileSync(new URL("../src-tauri/capabilities/desktop.json", import.meta.url), "utf8"));
		expect(desktop.platforms).toEqual(["linux", "macOS", "windows"]);
		expect(desktop.permissions).toEqual(["core:window:allow-set-fullscreen", "core:window:allow-is-fullscreen", "updater:default", "process:allow-restart"]);
		const base = JSON.parse(readFileSync(new URL("../src-tauri/capabilities/default.json", import.meta.url), "utf8"));
		expect(JSON.stringify(base)).not.toContain("updater");
	});
});

describe("in-app Android update wiring", () => {
	const plugin = "src-tauri/plugins/push";
	const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
	const commands = ["download_apk", "update_progress", "install_apk"];

	test("each command is built, exposed to the app, and allowed by the default permission set", () => {
		const build = read(`${plugin}/build.rs`), lib = read(`${plugin}/src/lib.rs`), perms = read(`${plugin}/permissions/default.toml`);
		for (const c of commands) {
			expect(build).toContain(`"${c}"`);
			expect(lib).toContain(`fn ${c}<`);
			expect(lib).toMatch(new RegExp(`generate_handler!\\[[^\\]]*\\b${c}\\b`));
			expect(perms).toContain(`allow-${c.replace(/_/g, "-")}`);
		}
	});

	test("Android 12+ requests unattended self-updates without exporting the result receiver", () => {
		const manifest = read(`${plugin}/android/src/main/AndroidManifest.xml`);
		const push = read(`${plugin}/android/src/main/java/PushPlugin.kt`);
		const receiver = read(`${plugin}/android/src/main/java/UpdateReceiver.kt`);
		expect(manifest).toContain("android.permission.REQUEST_INSTALL_PACKAGES");
		expect(manifest).toContain("android.permission.UPDATE_PACKAGES_WITHOUT_USER_ACTION");
		expect(manifest).toContain('android:name="pipaya.push.UpdateReceiver" android:exported="false"');
		expect(push).toContain("getPackageArchiveInfo(file.path, 0)?.packageName == activity.packageName");
		expect(push).toMatch(/SDK_INT >= Build.VERSION_CODES.S ->\s+UpdateReceiver.install/);
		expect(receiver).toContain("setAppPackageName(context.packageName)");
		expect(receiver).toContain("setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)");
		expect(receiver).toContain("Intent(context, UpdateReceiver::class.java)");
	});

	test("confirmation uses Android's prompt; cancellation does not retry the viewer", () => {
		const receiver = read(`${plugin}/android/src/main/java/UpdateReceiver.kt`);
		expect(receiver).toContain("PackageInstaller.STATUS_PENDING_USER_ACTION");
		expect(receiver).toContain("Intent.EXTRA_INTENT");
		expect(receiver).toContain("PackageInstaller.STATUS_FAILURE_ABORTED");
		expect(receiver.slice(receiver.indexOf("override fun onReceive"))).not.toContain("fallback()");
	});

	test("the native side takes only this repository's latest-release link, the same one the app checks", () => {
		const kt = read(`${plugin}/android/src/main/java/PushPlugin.kt`);
		expect(kt).toContain('activity.packageName == "work.pipaya.app.canary"');
		expect(kt).toContain('url == "https://github.com/dohwi/pipaya/releases/download/$tag/$product-android-arm64.apk"');
	});

	test("the APK is shared through the FileProvider the app already declares, with read access only", () => {
		const kt = read(`${plugin}/android/src/main/java/PushPlugin.kt`);
		expect(kt).toContain('packageName + ".fileprovider"');
		expect(kt).toContain("FLAG_GRANT_READ_URI_PERMISSION");
		// src-tauri/gen is generated by `tauri android init` and not committed, so it only exists after that step.
		const paths = new URL("../src-tauri/gen/android/app/src/main/res/xml/file_paths.xml", import.meta.url);
		if (existsSync(paths)) expect(readFileSync(paths, "utf8")).toContain("cache-path");
	});
});

describe("update offers and Android install results", () => {
	// Exercise the updater without starting a webview or changing global Tauri mocks.
	function fixture(storage = new Map<string, string>()) {
		const ts = readFileSync(new URL("../src/lib/updater.svelte.ts", import.meta.url), "utf8")
			.replace(/^import .*$/gm, "").replace("export const updater", "const updater")
			.replace('import("@tauri-apps/api/app")', 'Promise.reject(new Error("check failed"))')
			.replace('import("@tauri-apps/plugin-process")', 'Promise.reject(new Error("restart"))');
		const js = new Bun.Transpiler({ loader: "ts" }).transformSync(ts);
		const events = new EventTarget();
		const doc = Object.assign(events, { visibilityState: "visible", focused: true, platform: "desktop" });
		const server = { available: false, withApp: true, progressLabel: "", error: "", apply: async () => "updated" };
		const create = new Function("serverUpdater", "$state", "isTauri", "localStorage", "document", "t", "LocalizedError", "prepareUpdateWindows", "flushUpdateDrafts", `const notificationPlatform = () => document.platform; const attended = () => document.visibilityState === "visible" && document.focused;\n${js}\nreturn updater;`);
		const saves = { windows: true, drafts: true, prepared: false, flushed: false };
		const app = create(server, (v: unknown) => v, () => true, { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage) }, doc, (s: string) => s, Error, async () => { saves.prepared = true; return saves.windows; }, async () => { saves.flushed = true; return saves.drafts; });
		app.desktopTarget = () => ({ checked: true, local: null, sending: false });
		app.phase = "downloading";
		return { app, doc, saves, server };
	}

	test("silent launch checks keep an offer for settings, without suppressing manual checks", () => {
		const storage = new Map<string, string>();
		const first = fixture(storage).app;
		first.found("2.0.0", false);
		expect(first.visible).toBe(true);
		first.setNotify(false);
		const { app } = fixture(storage);
		expect(app.auto).toBe(true);
		app.found("2.0.0", false);
		expect(app.visible).toBe(false);
		expect(app.phase).toBe("available");
		app.showOffer();
		expect(app.visible).toBe(true);
		app.dismiss();
		expect(app.visible).toBe(false);
		app.found("2.0.0", true);
		expect(app.visible).toBe(true);
		app.setNotify(true);
		expect(fixture(storage).app.notify).toBe(true);
	});

	test("a desktop startup offer waits for both visibility and focus in either restore order, then opens once", () => {
		for (const focusFirst of [true, false]) {
			const { app, doc } = fixture();
			doc.visibilityState = "hidden";
			doc.focused = false;
			app.found("2.0.0", false);
			expect(app.phase).toBe("available");
			expect(app.visible).toBe(false);
			if (focusFirst) doc.focused = true;
			else doc.visibilityState = "visible";
			app.resumeOffer();
			expect(app.visible).toBe(false);
			doc.focused = true;
			doc.visibilityState = "visible";
			app.resumeOffer();
			expect(app.visible).toBe(true);
			app.dismiss();
			app.resumeOffer();
			expect(app.visible).toBe(false);
		}
	});

	test("manual and mobile offers stay immediate; disabling a pending notification keeps it in settings", () => {
		for (const manual of [true, false]) {
			const { app, doc } = fixture();
			doc.focused = false;
			if (!manual) doc.platform = "android";
			app.found("2.0.0", manual);
			expect(app.visible).toBe(true);
		}
		for (const disable of ["setAuto", "setNotify"]) {
			const { app, doc } = fixture();
			doc.focused = false;
			app.found("2.0.0", false);
			expect(app.visible).toBe(false);
			app[disable](false);
			doc.focused = true;
			app.resumeOffer();
			expect(app.visible).toBe(false);
			app.showOffer();
			expect(app.visible).toBe(true);
		}
	});

	test("only a completed check can report up to date", () => {
		const { app } = fixture();
		expect(app.upToDate).toBe(false);
		app.none();
		expect(app.upToDate).toBe(true);
	});

	test("failed desktop installs stay visible until dismissed, unlike check errors", () => {
		const { app } = fixture();
		app.found("2.0.0", true);
		app.phase = "install-error";
		expect(app.visible).toBe(true);
		app.dismiss();
		expect(app.visible).toBe(false);
		app.phase = "error";
		app.showOffer();
		expect(app.visible).toBe(false);
	});

	test("retrying in the dialog keeps check failures visible, background failures stay quiet", async () => {
		const { app } = fixture();
		app.supported = true;
		app.found("2.0.0", true);
		app.phase = "install-error";
		const retry = app.check();
		expect(app.visible).toBe(true);
		await retry;
		expect(app.visible).toBe(true);
		expect(app.error).toBeTruthy();
		app.dismiss();
		await app.check(false);
		expect(app.visible).toBe(false);
		expect(app.upToDate).toBe(false);
		expect(app.error).toBe("");
	});

	test("desktop preflight checks the sidecar, not the selected server, and fails closed", async () => {
		for (const restartBlocker of ["work", "goal", "terminal", undefined, "offline"]) {
			const { app } = fixture();
			app.found("2.0.0", true);
			let started = false;
			app.connection = () => { started = true; return null; };
			app.desktopTarget = () => ({ checked: true, local: { serverUpdateStatus: async () => {
				if (restartBlocker === "offline") throw new Error("offline");
				return { restartBlocker };
			} } });
			app.update = { download: async () => { started = true; }, close: async () => {} };
			await app.install();
			expect(app.phase).toBe("install-error");
			expect(app.error).toContain("로컬");
			expect(started).toBe(false);
		}
	});

	test("desktop rechecks after download and releases blocked native packages", async () => {
		for (const cause of ["work", "upload", "files", "windows", "drafts", "lateFile", "lateWork", "idle"]) {
			const { app, saves } = fixture();
			app.found("2.0.0", true);
			const events: string[] = [];
			let downloaded = false;
			app.desktopTarget = () => ({ checked: true, sending: downloaded && cause === "upload", unsavedFiles: (downloaded && cause === "files") || (saves.flushed && cause === "lateFile"), local: {
				serverUpdateStatus: async () => ({ restartBlocker: (downloaded && cause === "work") || (saves.prepared && cause === "lateWork") ? "work" : null }),
			} });
			app.update = {
				download: async () => {
					events.push("download");
					downloaded = true;
					saves.windows = cause !== "windows";
					saves.drafts = cause !== "drafts";
				},
				install: async () => { events.push("install"); },
				close: async () => { events.push("close"); },
			};
			await Promise.all([app.install(), app.install()]);
			expect(events).toEqual(["download", cause === "idle" ? "install" : "close"]);
			expect(app.phase).toBe(cause === "idle" ? "restart-error" : "install-error");
		}
	});

	test("server progress is scoped to its step and a failure does not block the app", async () => {
		const { app, server } = fixture();
		app.found("2.0.0", true);
		app.connection = () => ({ api: {} });
		server.available = true;
		server.progressLabel = "서버를 업데이트하는 중…";
		const labels: string[] = [];
		server.apply = async () => {
			labels.push(app.progressLabel);
			server.error = "offline";
			return "failed";
		};
		app.update = { download: async () => labels.push(app.progressLabel), install: async () => labels.push(app.progressLabel) };
		await app.install();
		expect(labels).toEqual([server.progressLabel, "업데이트를 내려받는 중…", "설치하는 중…"]);
		expect(app.serverStep).toBe("failed");
	});

	test("desktop shows distinct check, download and install steps for the same Canary offer", async () => {
		const { app } = fixture();
		app.found("2.0.0-canary.123", true);
		const labels: string[] = [];
		app.desktopTarget = () => {
			labels.push(app.progressLabel);
			return { checked: true, local: null, sending: false };
		};
		app.update = {
			download: async () => labels.push(app.progressLabel),
			install: async () => labels.push(app.progressLabel),
		};
		await app.install();
		expect(labels).toEqual(["확인하는 중…", "업데이트를 내려받는 중…", "확인하는 중…", "확인하는 중…", "설치하는 중…"]);
		expect(app.progressLabel).toBe("");
		expect(app.version).toBe("2.0.0-canary.123");
	});

	test("desktop download failures keep the dialog open; restart failures never reinstall", async () => {
		const { app } = fixture();
		app.found("2.0.0", true);
		app.update = { close: async () => {}, download: async () => { throw new Error("download"); } };
		await app.install();
		expect(app.phase).toBe("install-error");
		expect(app.visible).toBe(true);
		app.found("2.0.0", true);
		app.update = { close: async () => {}, download: async () => {}, install: async () => {} };
		// No native process plugin in the fixture: relaunch fails after installation.
		await app.install();
		expect(app.phase).toBe("restart-error");
		expect(app.visible).toBe(true);
		app.dismiss();
		expect(app.visible).toBe(false);
	});

	test("a failed install allows retry, while cancellation is not an error", async () => {
		for (const failed of [true, false]) {
			const { app } = fixture();
			await app.openInstaller(async () => ({ failed }));
			expect(app.phase).toBe("available");
			expect(Boolean(app.error)).toBe(failed);
		}
	});

	test("returning from install permission settings retries only once", async () => {
		const { app, doc } = fixture();
		let calls = 0;
		await app.openInstaller(async () => ++calls === 1 ? { needsPermission: true } : {});
		expect(app.phase).toBe("ready-install");
		doc.visibilityState = "hidden";
		doc.dispatchEvent(new Event("visibilitychange"));
		expect(calls).toBe(1);
		doc.visibilityState = "visible";
		doc.dispatchEvent(new Event("visibilitychange"));
		doc.dispatchEvent(new Event("visibilitychange"));
		await Promise.resolve();
		expect(calls).toBe(2);
		expect(app.phase).toBe("available");
	});
});
