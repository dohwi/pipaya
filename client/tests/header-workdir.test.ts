import { describe, expect, test } from "bun:test";
import { headerWorkdir, workdirMenuLabel, type HeaderWorkdirInput } from "../src/lib/header-workdir";

const base: HeaderWorkdirInput = {
	activeFile: false,
	renaming: false,
	hasSession: true,
	hasTerm: false,
	inGroup: false,
	crumb: null,
	empty: false,
	moved: false,
	running: false,
	offline: false,
};
const of = (o: Partial<HeaderWorkdirInput>) => headerWorkdir({ ...base, ...o });

describe("header workdir", () => {
	test("brand-new chat picks the folder; offline disables", () => {
		expect(of({ hasSession: false })).toMatchObject({ kind: "pick", disabled: false });
		expect(of({ hasSession: false, offline: true })).toMatchObject({ kind: "pick", disabled: true });
	});
	test("fresh empty session picks the folder", () => {
		expect(of({ empty: true })).toMatchObject({ kind: "pick", existing: true });
		expect(of({ empty: true, moved: true })).toMatchObject({ kind: "move", icon: "fork" });
	});
	test("existing chat moves without git; fork icon when moved", () => {
		expect(of({})).toMatchObject({ kind: "move", disabled: false, icon: "folder" });
		expect(of({ moved: true }).icon).toBe("fork");
	});
	test("running or offline disables the move", () => {
		expect(of({ running: true }).disabled).toBe(true);
		expect(of({ offline: true }).disabled).toBe(true);
	});
	test("group: multi-pane keeps the count, chat crumb is an existing chat, shell crumb keeps subtitle", () => {
		expect(of({ inGroup: true }).kind).toBe("none");
		expect(of({ inGroup: true, crumb: "shell" }).kind).toBe("none");
		expect(of({ inGroup: true, crumb: "chat" }).kind).toBe("move");
		expect(of({ inGroup: true, crumb: "chat", empty: true }).kind).toBe("move");
	});
	test("terminal, file and rename keep their own line", () => {
		expect(of({ hasTerm: true, hasSession: false }).kind).toBe("none");
		expect(of({ activeFile: true }).kind).toBe("none");
		expect(of({ renaming: true, hasSession: false }).kind).toBe("none");
	});
	test("menu label only when editable", () => {
		const ko = { pick: "p", move: "m" };
		expect(workdirMenuLabel(of({ hasSession: false }), ko)).toBe("p");
		expect(workdirMenuLabel(of({}), ko)).toBe("m");
		expect(workdirMenuLabel(of({ running: true }), ko)).toBeNull();
		expect(workdirMenuLabel(of({ hasSession: false, offline: true }), ko)).toBeNull();
	});
});
