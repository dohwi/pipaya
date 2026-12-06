import { expect, test } from "bun:test";
import { join } from "node:path";
import { ATTACH_PARENT_CONSOLE, adoptHiddenConsole } from "../src/windows-console.ts";

test("does nothing off Windows", () => {
	expect(adoptHiddenConsole("linux")).toBe(false);
	expect(adoptHiddenConsole("darwin")).toBe(false);
});

test("the adapter preload is valid JS and a no-op off Windows", () => {
	expect(() => new Function("require", "process", ATTACH_PARENT_CONSOLE)(require, { platform: "linux" })).not.toThrow();
});

// A grandchild started WITHOUT windowsHide (as an agent CLI starts git) must land in the server's hidden console,
// not get a visible console of its own.
const probe = `
import { dlopen } from 'bun:ffi';
const { GetConsoleWindow } = dlopen('kernel32.dll', {GetConsoleWindow:{args:[], returns:'ptr'}}).symbols;
const { IsWindowVisible } = dlopen('user32.dll', {IsWindowVisible:{args:['ptr'], returns:'i32'}}).symbols;
const hwnd = GetConsoleWindow();
console.log(JSON.stringify({ hwnd: Number(hwnd ?? 0), visible: !!(hwnd && IsWindowVisible(hwnd)) }));`;

const server = (adopt: boolean) => `
import { adoptHiddenConsole } from ${JSON.stringify(join(import.meta.dir, "../src/windows-console.ts"))};
import { dlopen } from 'bun:ffi';
const { GetConsoleWindow } = dlopen('kernel32.dll', {GetConsoleWindow:{args:[], returns:'ptr'}}).symbols;
const adopted = ${adopt} ? adoptHiddenConsole() : false;
const own = Number(GetConsoleWindow() ?? 0);
const kid = Bun.spawn([process.execPath, "-e", ${JSON.stringify(probe)}], { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
const out = await new Response(kid.stdout).text();
console.log(JSON.stringify({ adopted, own, kid: JSON.parse(out) }));`;

// detached on Windows = DETACHED_PROCESS: starts with no console, like the GUI-subsystem desktop sidecar.
const run = async (adopt: boolean) => {
	const p = Bun.spawn([process.execPath, "-e", server(adopt)], { windowsHide: true, detached: true, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
	const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
	if (!out.trim()) throw new Error(err);
	return JSON.parse(out) as { adopted: boolean; own: number; kid: { hwnd: number; visible: boolean } };
};

test.skipIf(process.platform !== "win32")("children of a console-less server share its hidden console", async () => {
	const r = await run(true);
	expect(r.adopted).toBe(true);
	expect(r.own).not.toBe(0);
	expect(r.kid).toEqual({ hwnd: r.own, visible: false });
}, 30000);

test.skipIf(process.platform !== "win32")("without it the same child gets a console of its own", async () => {
	const r = await run(false);
	expect(r.own).toBe(0);
	expect(r.kid.hwnd).not.toBe(0);
}, 30000);
