import { K, read, write } from "../persist";
import { draftStorageKey } from "./saved-drafts";

// Same scope as a draft, but clearing the draft must not unlock the composer.
function load(): string[] {
	const keys = read<unknown>(K.sendLocks, []);
	return Array.isArray(keys) ? keys.filter(key => typeof key === "string") : [];
}

let locks = $state.raw(load());
if (typeof window !== "undefined" && window.addEventListener) window.addEventListener("storage", e => {
	if (e.key === K.sendLocks || e.key === null) locks = load();
});

export function sendLocked(...scope: Parameters<typeof draftStorageKey>) {
	return locks.includes(draftStorageKey(...scope));
}

export function toggleSendLock(...scope: Parameters<typeof draftStorageKey>) {
	const key = draftStorageKey(...scope);
	locks = locks.includes(key) ? locks.filter(k => k !== key) : [...locks, key];
	write(K.sendLocks, locks);
}
