import { existsSync, lstatSync, watch, type FSWatcher } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { EventBus } from "./events.ts";
import { repoOf } from "./git-info.ts";
import { findRepoRoot } from "./skills.ts";

/**
 * Watches the folders skills, AGENTS.md and extension files are read from (`~/.agents`, and `.agents` / `.pi`
 * from each known working directory up to its repository root) and publishes `skills_updated` when something
 * in them changes, so open clients re-read skills, extension commands, folder icons and the footer counts without a reload.
 * The set of watched folders is re-evaluated periodically, so a folder created later is picked up too.
 */
export class AgentsWatcher {
	private watchers = new Map<string, FSWatcher>();
	private timer: ReturnType<typeof setTimeout> | null = null;
	private rescan: ReturnType<typeof setInterval> | null = null;
	private stopped = false;
	private icons?: FSWatcher;
	private iconTimer?: ReturnType<typeof setTimeout>;
	private scannedIcons = false;
	private scanned = false;

	constructor(
		private bus: EventBus,
		private opts: { home?: string; iconDir?: string; workdirs: () => string[]; debounceMs?: number; rescanMs?: number },
	) {}

	start(): void {
		this.sync();
		this.rescan = setInterval(() => this.sync(), this.opts.rescanMs ?? 15_000);
		this.rescan.unref?.();
	}

	stop(): void {
		this.stopped = true;
		if (this.timer) clearTimeout(this.timer);
		if (this.rescan) clearInterval(this.rescan);
		if (this.iconTimer) clearTimeout(this.iconTimer);
		this.icons?.close();
		for (const w of this.watchers.values()) w.close();
		this.watchers.clear();
	}

	private targets(): string[] {
		const out = new Set<string>([join(this.opts.home ?? homedir(), ".agents")]);
		for (const cwd of this.opts.workdirs()) {
			const repo = findRepoRoot(cwd);
			// a worktree shows the icon file of its main checkout
			const main = repoOf(cwd, this.opts.home)?.root;
			if (main) out.add(join(main, ".agents"));
			for (let dir = cwd; ; dir = dirname(dir)) {
				out.add(join(dir, ".agents"));
				out.add(join(dir, ".pi"));
				if (dir === repo || dirname(dir) === dir) break;
			}
		}
		return [...out].filter((d) => existsSync(d));
	}

	/** The same refresh works for a manual file copy, a restore, or any extension's writes. */
	private watchIcons(dir: string): void {
		const changed = () => {
			if (this.stopped) return;
			if (this.iconTimer) clearTimeout(this.iconTimer);
			this.iconTimer = setTimeout(() => this.bus.publish(null, "tool_icons_updated", {}, { ephemeral: true }), this.opts.debounceMs ?? 300);
			this.iconTimer.unref?.();
		};
		try {
			if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
				if (this.icons) { this.icons.close(); this.icons = undefined; changed(); }
			} else if (!this.icons) {
				const watcher = watch(dir, { recursive: true }, changed);
				watcher.on("error", () => { watcher.close(); if (this.icons === watcher) this.icons = undefined; });
				this.icons = watcher;
				if (this.scannedIcons) changed();
			}
		} catch { /* a missing or unreadable icon folder is retried on the next rescan */ }
		this.scannedIcons = true;
	}

	private sync(): void {
		if (this.stopped) return;
		if (this.opts.iconDir) this.watchIcons(this.opts.iconDir);
		let wanted: string[];
		try { wanted = this.targets(); } catch { return; }
		const set = new Set(wanted);
		for (const [dir, w] of this.watchers) {
			if (!set.has(dir)) { w.close(); this.watchers.delete(dir); }
		}
		let added = false;
		for (const dir of wanted) {
			if (this.watchers.has(dir)) continue;
			try {
				const w = watch(dir, { recursive: true }, () => this.changed());
				w.on("error", () => { w.close(); this.watchers.delete(dir); });
				this.watchers.set(dir, w);
				added = true;
			} catch { /* unreadable or limit reached: retried on the next rescan */ }
		}
		// A folder that appeared since the last scan may already hold files.
		if (added && this.scanned) this.changed();
		this.scanned = true;
	}

	private changed(): void {
		if (this.stopped) return;
		if (this.timer) clearTimeout(this.timer);
		this.timer = setTimeout(() => {
			this.timer = null;
			this.bus.publish(null, "skills_updated", { name: "", scope: "global", project: "", source: "files" });
		}, this.opts.debounceMs ?? 300);
		this.timer.unref?.();
	}
}
