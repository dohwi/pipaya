import { ACP_BRIDGE_PROXY_FLAG, ACP_TTY_HOOK_FLAG } from "./acp/bridge.ts";

// An agent CLI starts the MCP bridge helper (this binary with a flag) each time it opens a chat: load only what the
// helper needs. Importing the whole server first made every CLI start wait ~250ms longer.
if (process.argv[2] === ACP_BRIDGE_PROXY_FLAG) {
	const { runAcpBridgeProxy } = await import("./acp/bridge-proxy.ts");
	await runAcpBridgeProxy(process.argv[3]);
} else if (process.argv[2] === ACP_TTY_HOOK_FLAG) {
	// a leftover hook of the retired terminal mode: nothing to report to
} else {
	await startServer();
}

async function startServer() {
	// Before anything spawns: lets every descendant share one hidden console instead of flashing its own.
	const hiddenConsole = (await import("./windows-console.ts")).adoptHiddenConsole();
	const [{ registerBunOAuthFlows }, { buildApp }, { isLoopback }, { loadConfig }, { installCrashGuard }] = await Promise.all([
		import("@earendil-works/pi-ai/bun-oauth"), import("./app.ts"), import("./auth-throttle.ts"), import("./config.ts"), import("./crash-guard.ts"),
	]);
	// pi-ai loads its OAuth flows with a dynamic import, which a compiled single binary (the desktop sidecar) cannot resolve.
	// Registering them (a literal import the bundler embeds) is harmless when running from source.
	registerBunOAuthFlows();
	const cfg = loadConfig();
	// A canary started next to a stable install takes its configuration once, before the database is opened.
	let seeded: string | undefined;
	if (process.env.PIPAYA_SEED_FROM) {
		const { describeSeed, seedFromStable } = await import("./seed.ts");
		try {
			const r = seedFromStable({ dataDir: cfg.dataDir, dbPath: cfg.dbPath, sources: process.env.PIPAYA_SEED_FROM });
			if (r) seeded = describeSeed(r);
		} catch (e) {
			seeded = `could not import the stable configuration: ${e instanceof Error ? e.message : String(e)}`;
		}
	}
	const app = await buildApp(cfg);
	installCrashGuard(app.server.log);
	if (seeded) app.server.log.info(seeded);

	let stopping = false;
	const stop = async (signal: string) => {
		if (stopping) return;
		stopping = true;
		app.server.log.info(`${signal} received, shutting down`);
		const force = setTimeout(() => process.exit(1), 10_000);
		force.unref();
		await app.close();
		process.exit(0);
	};
	if (hiddenConsole) {
		// Nobody types into the hidden console: a Ctrl+C or Ctrl+Break there is a child signalling the whole console
		// (its own process group), not a request to stop the server. The desktop app ends the server by terminating it.
		process.on("SIGINT", () => {});
		process.on("SIGBREAK", () => {});
	} else {
		process.on("SIGINT", () => void stop("SIGINT"));
	}
	process.on("SIGTERM", () => void stop("SIGTERM"));

	await app.server.listen({ host: cfg.host, port: cfg.port });
	if (isLoopback(cfg.host) || cfg.host === "localhost") {
		app.server.log.info(`listening on ${cfg.host} only: other devices cannot connect. Set PIPAYA_HOST to this machine's private address (a Tailscale IP) or 0.0.0.0 to accept them`);
	}
	app.sessions.describeAll(); // sessions from before a system model was set get their title and role in the background
	app.server.log.info(`workspace: ${cfg.workspaceRoot}`);
	app.server.log.info(`db: ${cfg.dbPath}`);
	if (!process.env.PIPAYA_TOKEN) app.server.log.info(`auth token: ${cfg.dataDir}/token`);
}
