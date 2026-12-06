/**
 * Windows only: give a console-less server (the desktop sidecar is a GUI-subsystem image) a console with no window.
 *
 * Without one, every console program started below the server that does not itself ask for a hidden console gets a
 * brand-new, visible console window: a flash. Our own spawns pass `windowsHide`, but an agent CLI's own children
 * (git, a shell, ripgrep, an adapter's helpers) and any spawn that inherits a stdio stream are out of its reach. Once the
 * server is attached to a windowless console, Windows hands that console down to all of them instead.
 *
 * Windows only creates a windowless console for a new process (CREATE_NO_WINDOW, which `windowsHide` with no inherited
 * stdio gives), so a short-lived `cmd.exe` is started that way and the server attaches to its console; the console lives
 * on while the server stays attached. The standard handles are kept: attaching would point them at the console.
 */

/** Shared by the server and the adapter preload (plain JS, no imports). `attach` returns true when it attached. */
const HELPERS = `function pipayaConsole() {
	const { dlopen } = require("bun:ffi");
	const k = dlopen("kernel32.dll", {
		GetConsoleCP: { args: [], returns: "u32" },
		AttachConsole: { args: ["u32"], returns: "i32" },
		FreeConsole: { args: [], returns: "i32" },
		GetStdHandle: { args: ["u32"], returns: "ptr" },
		SetStdHandle: { args: ["u32", "ptr"], returns: "i32" },
	}).symbols;
	const STD = [0xfffffff6, 0xfffffff5, 0xfffffff4];
	return {
		has: () => k.GetConsoleCP() !== 0,
		attach(pid) {
			const saved = STD.map((n) => k.GetStdHandle(n));
			const ok = k.AttachConsole(pid) !== 0;
			if (ok) STD.forEach((n, i) => k.SetStdHandle(n, saved[i]));
			return ok;
		},
		free: () => k.FreeConsole(),
	};
}`;

type Console = { has(): boolean; attach(pid: number): boolean; free(): void };
const load = new Function("require", `${HELPERS}\nreturn pipayaConsole();`) as (req: NodeJS.Require) => Console;

/**
 * Attach this process to a new windowless console when it has none. True when it did; false on other platforms, when
 * a console already exists (run from a terminal), or when Windows refused.
 */
export function adoptHiddenConsole(platform: NodeJS.Platform = process.platform): boolean {
	if (platform !== "win32") return false;
	let k: Console;
	try { k = load(require); } catch { return false; }
	if (k.has()) return false;
	let host: ReturnType<typeof spawnHost> | undefined;
	try {
		host = spawnHost();
		// The child sets its console up while starting, after CreateProcess returns: retry briefly until it exists.
		for (let i = 0; i < 100; i++) {
			if (k.attach(host.pid)) return true;
			if (host.exitCode !== null) return false;
			Bun.sleepSync(10);
		}
		return false;
	} catch {
		return false;
	} finally {
		// cmd /k reads commands from stdin: end of input ends it; the console stays while we are attached.
		try { host?.stdin.end(); } catch { /* already gone */ }
		const h = host;
		if (h) setTimeout(() => { try { h.kill(); } catch { /* already gone */ } }, 5_000).unref();
	}
}

// No stdio inherited + windowsHide: Bun (libuv) adds CREATE_NO_WINDOW, so cmd's console has no window.
const spawnHost = () =>
	Bun.spawn([process.env.ComSpec || "cmd.exe", "/d", "/q", "/k"], { windowsHide: true, stdin: "pipe", stdout: "ignore", stderr: "ignore" });

/**
 * Preloaded into JS adapters (see acp/tools.ts). On Windows the desktop runs them on the GUI-subsystem server binary,
 * which starts without a console even when its parent has one: attaching to the parent's hidden console makes the
 * adapter's own children share it too.
 */
export const ATTACH_PARENT_CONSOLE = `if (process.platform === "win32") {
	try {
		${HELPERS.replace(/\n/g, "\n\t\t")}
		const c = pipayaConsole();
		if (!c.has()) c.attach(0xffffffff);
	} catch {}
}
`;
