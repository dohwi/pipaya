import { expect, test } from "bun:test";
import { AcpRpc } from "../src/acp/rpc.ts";

// Query the actual window of the child that receives an ACP frame, not a separate helper process.
// No HWND at all (normal for a headless runner) and an invisible HWND are both acceptable.
const probe = `
import { dlopen } from 'bun:ffi';
import { createInterface } from 'node:readline';
const { GetConsoleWindow } = dlopen('kernel32.dll', {GetConsoleWindow:{args:[], returns:'ptr'}}).symbols;
const { IsWindowVisible } = dlopen('user32.dll', {IsWindowVisible:{args:['ptr'], returns:'i32'}}).symbols;
for await (const line of createInterface({input:process.stdin})) {
  const hwnd = GetConsoleWindow();
  console.log(JSON.stringify({jsonrpc:'2.0', id:JSON.parse(line).id, result:{visible:!!(hwnd && IsWindowVisible(hwnd))}}));
  break;
}`;

test.skipIf(process.platform !== "win32")("a Windows ACP child answers via pipes without a visible console", async () => {
	const rpc = new AcpRpc({ command: process.execPath, args: ["-e", probe], env: { SystemRoot: process.env.SystemRoot! } }, process.cwd(), () => {}, async () => ({}));
	try { expect(await rpc.request("probe", {})).toEqual({ visible: false }); }
	finally { await rpc.close(); }
}, 15000);
