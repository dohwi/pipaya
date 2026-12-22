import { expect, test } from "bun:test";
import { forgetServerNotes, saveSessionNote, sessionNote } from "../src/lib/session-note";

test("private notes are local to one server and chat and can be removed independently", () => {
	const prev = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
	const values = new Map<string, string>();
	const storage = {
		get length() { return values.size; }, key: (i: number) => [...values.keys()][i] ?? null,
		getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value), removeItem: (key: string) => values.delete(key),
	};
	try {
		Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true });
		expect(saveSessionNote("a:b", "c", "private")).toBe(true);
		expect(sessionNote("a", "b:c")).toBe("");
		saveSessionNote("a", "b:c", "other");
		saveSessionNote("a", "d", "second");
		forgetServerNotes("a");
		expect(values.size).toBe(1);
		expect(sessionNote("a:b", "c")).toBe("private");
		saveSessionNote("a:b", "c", " ");
		expect(values.size).toBe(0);
	} finally {
		if (prev) Object.defineProperty(globalThis, "localStorage", prev);
		else Reflect.deleteProperty(globalThis, "localStorage");
	}
});
