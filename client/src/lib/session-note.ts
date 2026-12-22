/** Device-only notes: not part of a session request, prompt, preference sync or settings export. */
const prefix = (server: string) => `pipaya-note:${encodeURIComponent(server)}:`;
const key = (server: string, id: string) => prefix(server) + encodeURIComponent(id);

export function sessionNote(server: string, id: string): string {
	try { return localStorage.getItem(key(server, id)) ?? ""; } catch { return ""; }
}

export function saveSessionNote(server: string, id: string, note: string): boolean {
	try {
		if (note.trim()) localStorage.setItem(key(server, id), note);
		else localStorage.removeItem(key(server, id));
		return true;
	} catch { return false; }
}

export function forgetServerNotes(server: string) {
	try {
		const start = prefix(server);
		for (let i = localStorage.length - 1; i >= 0; i--) {
			const name = localStorage.key(i);
			if (name?.startsWith(start)) localStorage.removeItem(name);
		}
	} catch { /* The storage may be disabled. */ }
}
