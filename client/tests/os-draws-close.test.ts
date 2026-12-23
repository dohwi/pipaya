import { expect, test } from "bun:test";
import { osDrawsClose } from "../src/lib/tauri";

const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)";
const cases: [name: string, userAgent: string, platform: string, maxTouchPoints: number, drawn: boolean][] = [
	["Windows WebView2", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0", "Win32", 0, true],
	["Windows touch laptop", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36", "Win32", 10, true],
	["macOS WKWebView", MAC, "MacIntel", 0, true],
	["macOS Chrome with touch emulation", `${MAC} Chrome/140.0.0.0 Safari/537.36`, "MacIntel", 5, true],
	["Linux WebKitGTK", "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15", "Linux x86_64", 0, false],
	["ChromeOS", "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36", "Linux x86_64", 0, false],
	["iPad as a Mac", `${MAC} Version/18.0 Safari/605.1.15`, "MacIntel", 5, false],
	["Android tablet", "Mozilla/5.0 (Linux; Android 15; Tablet) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36", "Linux armv8l", 5, false],
];
for (const [name, userAgent, platform, maxTouchPoints, drawn] of cases) {
	test(`separate window close button is the OS's own: ${name}`, () => {
		expect(osDrawsClose({ userAgent, platform, maxTouchPoints })).toBe(drawn);
	});
}
