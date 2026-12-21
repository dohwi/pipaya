import { CONFIG_REQUIRED, extensions, type ExtensionHost, type InstalledExtension } from "./host.svelte";
import { LocalizedError, t } from "../i18n";
import type { ServerExtensionStore, StoredExtension } from "./server-store";
import type { ExtensionPackage } from "./schema";
import { approve, canAutoApproveUpdate, hasApproved, IN_APP_PERMISSIONS, isApproved, revokeApproval } from "./approvals";

/**
 * Where the extension pane reads and writes: the extension host (the open server's extensions, which run here) or the
 * idle editor of another saved server's list (nothing runs; the choices wait for that server to open). One shape for
 * both, so the pane never has to ask which one it is talking to.
 */
export interface ExtensionRow {
	package: ExtensionPackage;
	enabled: boolean;
	/** "disabled" for a server that is not open: its extensions are not running here */
	state: InstalledExtension["state"];
	error?: string;
	settings: Record<string, unknown>;
	configured: boolean;
}

export interface ExtensionSource {
	/** True for the open server: its extensions run here */
	readonly runs: boolean;
	list(): ExtensionRow[];
	unreadable(): { raw: unknown; id?: string; name?: string; reason: string; index: number }[];
	find(id: string): ExtensionRow | undefined;
	configRequired(id: string): boolean;
	settingsProblem(id: string): string;
	/** The shared switch, independent of whether this device is running or has approved the package. */
	serverEnabled(id: string): boolean;
	devicePaused(id: string): boolean;
	setDevicePaused(id: string, paused: boolean): void;
	/** A direct enable approves this package here unless execution on this device is paused. */
	enable(id: string): Promise<void>;
	disable(id: string): void;
	/** Switched on elsewhere, waiting for this device's approval before it runs here. */
	needsApproval(id: string): boolean;
	approvalReason(id: string): "new" | "updated" | null;
	install(pkg: ExtensionPackage, opts?: { keepState?: boolean }): string;
	remove(id: string, opts: { keepSettings: boolean }): void | Promise<void>;
	removeUnreadable(index: number, opts: { keepSettings: boolean }): void | Promise<void>;
	setSettings(id: string, settings: Record<string, unknown>): Promise<void>;
	canResume(pkg: ExtensionPackage): boolean;
	/** Failed to read the stored list */
	loadError(): string;
}

/** The host itself: every method is the host's own (the pane used to call it directly). */
export function hostSource(host: ExtensionHost): ExtensionSource {
	return {
		runs: true,
		list: () => host.installed,
		unreadable: () => host.unreadable.map((u, index) => ({ ...u, index })),
		find: (id) => host.installed.find((e) => e.package.manifest.id === id),
		configRequired: (id) => host.configRequired(id),
		settingsProblem: (id) => host.settingsProblem(id),
		serverEnabled: (id) => host.serverEnabled(id),
		devicePaused: (id) => host.devicePaused(id),
		setDevicePaused: (id, paused) => host.setDevicePaused(id, paused),
		enable: (id) => host.enable(id),
		disable: (id) => host.disable(id),
		needsApproval: (id) => host.needsApproval(id),
		approvalReason: (id) => host.approvalReason(id),
		install: (pkg, opts) => host.install(pkg, opts),
		remove: (id, opts) => host.remove(id, opts),
		removeUnreadable: (index, opts) => host.removeUnreadable(index, opts),
		setSettings: (id, settings) => host.setSettings(id, settings),
		canResume: (pkg) => host.canResume(pkg),
		loadError: () => host.loadError,
	};
}

/**
 * A server that is not open. Its extensions are never running here (`state` stays "disabled"), "on" only records the
 * choice for the next time that server is opened.
 */
export function storeSource(
	store: ServerExtensionStore,
	opts?: { safeMode?: () => boolean; trustUpdates?: () => boolean; storage?: Storage },
): ExtensionSource {
	const safeMode = opts?.safeMode ?? (() => extensions.safeMode);
	const trustUpdates = opts?.trustUpdates ?? (() => extensions.trustUpdates);
	const storage = opts?.storage;
	const needsApproval = (id: string) => {
		if (store.devicePaused(id) || !store.serverEnabled(id)) return false;
		const pkg = store.find(id).package;
		const scope = { serverId: store.serverId, storage };
		return !isApproved(pkg, scope) && !canAutoApproveUpdate(pkg, { ...scope, trustInApp: trustUpdates() });
	};
	const row = (e: StoredExtension): ExtensionRow => ({ package: e.package, enabled: e.enabled, state: "disabled", settings: e.settings, configured: e.configured });
	return {
		runs: false,
		list: () => store.installed.map(row),
		unreadable: () => store.unreadable.map((u, index) => ({ ...u, index })),
		find: (id) => { const e = store.installed.find((x) => x.package.manifest.id === id); return e ? row(e) : undefined; },
		configRequired: (id) => store.configRequired(id),
		settingsProblem: (id) => store.settingsProblem(id),
		serverEnabled: (id) => store.serverEnabled(id),
		devicePaused: (id) => store.devicePaused(id),
		setDevicePaused: (id, paused) => store.setDevicePaused(id, paused),
		enable: async (id) => {
			if (store.configRequired(id)) throw new LocalizedError(t(CONFIG_REQUIRED));
			const problem = store.settingsProblem(id);
			if (problem) throw new Error(problem);
			// Switched on here by the user: this device agrees to run it once that server is open.
			const entry = store.installed.find((x) => x.package.manifest.id === id);
			if (entry && !store.devicePaused(id)) approve(entry.package, { serverId: store.serverId, storage });
			store.setEnabled(id, true);
		},
		disable: (id) => store.setEnabled(id, false),
		needsApproval,
		approvalReason: (id) => !needsApproval(id) ? null : hasApproved(id, { serverId: store.serverId, storage }) ? "updated" : "new",
		install: (pkg, installOpts) => store.install(pkg, installOpts),
		remove: async (id, removeOpts) => {
			await store.remove(id, removeOpts);
			revokeApproval(id, { serverId: store.serverId, storage });
		},
		removeUnreadable: async (index, removeOpts) => {
			const id = store.unreadable[index]?.id;
			await store.removeUnreadable(index, removeOpts);
			if (id && !store.installed.some((e) => e.package.manifest.id === id)) revokeApproval(id, { serverId: store.serverId, storage });
		},
		setSettings: (id, settings) => store.setSettings(id, settings),
		canResume: (pkg) => {
			if (safeMode()) return false;
			const old = store.installed.find((x) => x.package.manifest.id === pkg.manifest.id);
			if (!old) return false;
			if (!isApproved(old.package, { serverId: store.serverId, storage }) && !canAutoApproveUpdate(old.package, { serverId: store.serverId, trustInApp: trustUpdates(), storage })) return false;
			if (!trustUpdates() && pkg.manifest.permissions.some((p) => IN_APP_PERMISSIONS.includes(p))) return false;
			return store.canResume(pkg);
		},
		loadError: () => store.loadError,
	};
}
