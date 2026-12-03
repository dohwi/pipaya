import { resolve } from "node:path";
import { defineConfig, loadEnv } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import { eachGuard } from "./scripts/each-guard-plugin.ts";

// Tauri sets TAURI_DEV_HOST when running on a physical mobile device.
const host = process.env.TAURI_DEV_HOST;

export default defineConfig(({ mode }) => {
	const canary = loadEnv(mode, import.meta.dirname).VITE_PIPAYA_CHANNEL === "canary";
	return {
		plugins: [svelte(), eachGuard(), {
			name: "pipaya-channel-icons",
			// Select links before the browser reads the head, including Safari's install icon.
			transformIndexHtml: (html) => canary
				? html.replaceAll('href="/brand/stable/', 'href="/brand/canary/') : html,
		}], // a repeated each key is reported, not a crash (src/lib/each-guard.ts)
		resolve: {
			alias: {
				"@shared": resolve(import.meta.dirname, "../server/src/shared"),
			},
		},
		clearScreen: false,
		envPrefix: ["VITE_", "TAURI_ENV_*"],
		server: {
			host: host || "0.0.0.0", // reachable over Tailscale
			port: 1420,
			strictPort: true,
			allowedHosts: true,
			hmr: host ? { protocol: "ws", host, port: 1421 } : undefined,
			watch: { ignored: ["**/src-tauri/**"] },
		},
		build: {
			target: "es2022",
			sourcemap: !!process.env.TAURI_ENV_DEBUG,
			minify: !process.env.TAURI_ENV_DEBUG,
		},
	};
});
