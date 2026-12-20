/** Docking must not close a window before its attachment transaction commits. */
const writers = new Set<() => Promise<boolean>>();

export function registerDraftWriter(writer: () => Promise<boolean>) {
	writers.add(writer);
	return () => { writers.delete(writer); };
}

export async function flushDrafts(): Promise<boolean> {
	try {
		return (await Promise.all([...writers].map(write => write()))).every(Boolean);
	} catch {
		return false;
	}
}
