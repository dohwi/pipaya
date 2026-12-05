import { expect, test } from "bun:test";
import { AcpRpc } from "../src/acp/rpc.ts";

// Ask the real Windows child about its console window, through the same stdio transport a CLI uses.
// A headless runner may not have a console at all; both that and an invisible console are valid.
const probe = `
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class ConsoleProbe {
  [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
}
'@
$request = [Console]::ReadLine() | ConvertFrom-Json
$visible = [ConsoleProbe]::IsWindowVisible([ConsoleProbe]::GetConsoleWindow())
[Console]::WriteLine((@{jsonrpc="2.0"; id=$request.id; result=@{visible=$visible}} | ConvertTo-Json -Compress))
`;

test.skipIf(process.platform !== "win32")("a Windows ACP child answers via pipes without a visible console", async () => {
	const rpc = new AcpRpc({ command: "powershell.exe", args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(probe, "utf16le").toString("base64")], env: { SystemRoot: process.env.SystemRoot!, PATH: process.env.PATH!, TEMP: process.env.TEMP!, TMP: process.env.TMP! } }, process.cwd(), () => {}, async () => ({}));
	try { expect(await rpc.request("probe", {})).toEqual({ visible: false }); }
	finally { await rpc.close(); }
}, 30000);
