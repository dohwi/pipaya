import { LocalizedError, t } from "../i18n";
import type { ListStorage } from "./server-store";

/** One key per choice: writes from another window or an idle editor cannot clobber sibling choices. */
export const pauseKey = (serverId: string | null, id: string) => `pipaya.extensions.paused.${JSON.stringify([serverId, id])}`;

/** Neither a server flag nor an approval. Unknown values fail closed until the user explicitly follows the server. */
export function devicePaused(storage: ListStorage, serverId: string | null, id: string): boolean {
	try { return storage.getItem(pauseKey(serverId, id)) !== null; }
	catch { return true; }
}

/** Commit before changing the runtime: a failed write must not make a temporary choice look permanent. */
export function setDevicePaused(storage: ListStorage, serverId: string | null, id: string, paused: boolean): void {
	const key = pauseKey(serverId, id);
	try {
		if (paused) storage.setItem(key, "1");
		else storage.removeItem(key);
	} catch {
		throw new LocalizedError(t("이 기기의 실행 설정을 저장하지 못했습니다."));
	}
}
