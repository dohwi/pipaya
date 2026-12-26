import { SvelteSet } from "svelte/reactivity";
import { K, read, write } from "../persist";
import { draftStorageKey } from "./saved-drafts";

// Same scope as a draft, but clearing the draft must not unlock the composer.
function load(): string[] {
	const keys = read<unknown>(K.sendLocks, []);
	return Array.isArray(keys) ? keys.filter(key => typeof key === "string") : [];
}

const locks = new SvelteSet(load());
if (typeof window !== "undefined" && window.addEventListener) window.addEventListener("storage", e => {
	if (e.key !== K.sendLocks && e.key !== null) return;
	locks.clear();
	for (const key of load()) locks.add(key);
});

export function sendLocked(...scope: Parameters<typeof draftStorageKey>) {
	return locks.has(draftStorageKey(...scope));
}

export function toggleSendLock(...scope: Parameters<typeof draftStorageKey>) {
	const key = draftStorageKey(...scope);
	if (!locks.delete(key)) locks.add(key);
	write(K.sendLocks, [...locks]);
}
