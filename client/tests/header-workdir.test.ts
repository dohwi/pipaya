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
	repo: false,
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
		expect(of({ empty: true, repo: true })).toMatchObject({ kind: "pick", existing: true });
	});
	test("existing git chat moves; fork icon when moved", () => {
		expect(of({ repo: true })).toMatchObject({ kind: "move", disabled: false, icon: "folder" });
		expect(of({ repo: true, moved: true }).icon).toBe("fork");
	});
	test("running or offline disables the move", () => {
		expect(of({ repo: true, running: true }).disabled).toBe(true);
		expect(of({ repo: true, offline: true }).disabled).toBe(true);
	});
	test("non-git chat is read-only", () => {
		expect(of({})).toMatchObject({ kind: "readonly", disabled: false });
	});
	test("group: multi-pane keeps the count, chat crumb is an existing chat, shell crumb keeps subtitle", () => {
		expect(of({ inGroup: true }).kind).toBe("none");
		expect(of({ inGroup: true, crumb: "shell" }).kind).toBe("none");
		expect(of({ inGroup: true, crumb: "chat", repo: true }).kind).toBe("move");
		expect(of({ inGroup: true, crumb: "chat" }).kind).toBe("readonly");
		expect(of({ inGroup: true, crumb: "chat", empty: true }).kind).toBe("readonly");
	});
	test("terminal, file and rename keep their own line", () => {
		expect(of({ hasTerm: true, hasSession: false }).kind).toBe("none");
		expect(of({ activeFile: true, repo: true }).kind).toBe("none");
		expect(of({ renaming: true, hasSession: false }).kind).toBe("none");
	});
	test("menu label only when editable", () => {
		const ko = { pick: "p", move: "m" };
		expect(workdirMenuLabel(of({ hasSession: false }), ko)).toBe("p");
		expect(workdirMenuLabel(of({ repo: true }), ko)).toBe("m");
		expect(workdirMenuLabel(of({ repo: true, running: true }), ko)).toBeNull();
		expect(workdirMenuLabel(of({}), ko)).toBeNull();
		expect(workdirMenuLabel(of({ hasSession: false, offline: true }), ko)).toBeNull();
	});
});
