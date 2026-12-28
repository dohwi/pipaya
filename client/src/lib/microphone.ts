import { getLang, onLangChange, t } from "./i18n";
import { isDesktopTauri } from "./tauri";

/** The page may inspect or reset an existing permission but cannot grant one. No probe opens the mic. */
export function windowsMicrophone(): boolean {
	return isDesktopTauri() && location.origin === "http://tauri.localhost" && /Windows/i.test(navigator.userAgent);
}

export function syncMicrophoneLanguage() {
	if (!windowsMicrophone()) return;
	const sync = () => void import("@tauri-apps/api/core")
		.then(({ invoke }) => invoke("microphone_language", { korean: getLang() === "ko" }))
		.catch(() => {});
	sync();
	onLangChange(sync);
}

/** A blur may be the native permission dialog consuming the pointer/key release. Fail closed. */
export async function microphonePromptOpen(): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const result = import("@tauri-apps/api/core").then(({ invoke }) => invoke<boolean>("microphone_prompt_open"));
		const timeout = new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), 1500); });
		return await Promise.race([result, timeout]) === true;
	} catch { return false; }
	finally { clearTimeout(timer); }
}

/** Restoring WebView focus may trail the native dialog by a message turn. Never wait for a later visit. */
export function restoredMicFocus(page = document, host: EventTarget = window): Promise<boolean> {
	if (page.hasFocus()) return Promise.resolve(true);
	return new Promise(resolve => {
		const finish = () => {
			clearTimeout(timer);
			host.removeEventListener("focus", finish);
			resolve(page.hasFocus());
		};
		const timer = setTimeout(finish, 250);
		host.addEventListener("focus", finish);
	});
}

export function watchMicrophone(
	update: (state: PermissionState | null) => void,
	query = () => navigator.permissions.query({ name: "microphone" as PermissionName }),
	host: EventTarget = window,
) {
	let current: PermissionStatus | undefined;
	let seq = 0;
	const changed = () => update(current?.state ?? null);
	const refresh = async () => {
		const id = ++seq;
		let status: PermissionStatus | undefined;
		try {
			status = await query();
		} catch { /* WebKit and older WebViews may not support this descriptor. */ }
		if (id !== seq) return;
		current?.removeEventListener("change", changed);
		current = status;
		current?.addEventListener("change", changed);
		changed();
	};
	void refresh();
	host.addEventListener("focus", refresh);
	return () => {
		seq++;
		current?.removeEventListener("change", changed);
		host.removeEventListener("focus", refresh);
	};
}

export function microphoneHint(state: PermissionState | null, ua = navigator.userAgent) {
	if (state === "granted") return t("이 기기에서 마이크 사용이 허용되어 있습니다.");
	if (state === "prompt") return t("음성 입력이나 녹음을 시작할 때 허용 여부를 묻습니다.");
	if (state === "denied") {
		if (/Windows/i.test(ua) && isDesktopTauri()) return t("차단됨 · 다시 묻기를 누른 뒤에도 차단되면 Windows 설정 → 개인 정보 및 보안 → 마이크를 확인하세요.");
		if (/Macintosh/i.test(ua) && isDesktopTauri()) return t("차단됨 · 시스템 설정 → 개인정보 보호 및 보안 → 마이크에서 pipaya를 허용하세요.");
		return t("차단됨 · 사이트 또는 기기 설정에서 마이크를 허용하세요.");
	}
	return t("기기 또는 사이트 설정에서 마이크 권한을 확인하세요.");
}
