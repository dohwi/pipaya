import { readdirSync, readFileSync } from "node:fs";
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
			name: "preview-resources",
			apply: "build",
			// The Ogg and PDF readers look up named assets on demand, even offline.
			generateBundle() {
				const ogv = resolve(import.meta.dirname, "node_modules/ogv/dist");
				const codecs = ["demuxer-ogg", "decoder-video-theora", "decoder-audio-opus", "decoder-audio-vorbis"];
				const modules = codecs.flatMap(codec => ["js", "wasm"].map(ext => `ogv-${codec}-wasm.${ext}`));
				for (const name of ["ogv.js", ...modules, ...readdirSync(ogv).filter(n => n.startsWith("COPYING"))]) {
					this.emitFile({ type: "asset", fileName: `ogv/${name}`, source: readFileSync(resolve(ogv, name)) });
				}
				const root = resolve(import.meta.dirname, "node_modules/pdfjs-dist");
				for (const dir of ["cmaps", "standard_fonts", "wasm", "iccs"]) {
					for (const name of readdirSync(resolve(root, dir))) {
						if (name.startsWith("quickjs")) continue; // No PDF scripting.
						this.emitFile({ type: "asset", fileName: `pdfjs/${dir}/${name}`, source: readFileSync(resolve(root, dir, name)) });
					}
				}
				this.emitFile({ type: "asset", fileName: "pdfjs/LICENSE", source: readFileSync(resolve(root, "LICENSE")) });
			},
		}, {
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
