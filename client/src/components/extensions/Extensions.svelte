<script lang="ts">
	import { listDetail } from "../../lib/dialog";
	import { ApiError, errorText, type ExtensionExecutionChange } from "../../lib/api";
	import Button from "../ui/Button.svelte";
	import { LocalizedError, t } from "../../lib/i18n";
	import Icon from "../ui/Icon.svelte";
	import Badge from "../ui/Badge.svelte";
	import EmptyState from "../ui/EmptyState.svelte";
	import Notice from "../ui/Notice.svelte";
	import VersionBump from "./VersionBump.svelte";
	import Switch from "../ui/Switch.svelte";
	import { download } from "../../lib/download";
	import { onDestroy, tick, untrack } from "svelte";
	import { app } from "../../lib/store.svelte";
	import { APPROVAL_HINT, APPROVAL_UPDATE_HINT, CONFIG_REQUIRED, extensions } from "../../lib/extensions/host.svelte";
	import { hostSource, storeSource, type ExtensionRow as Installed } from "../../lib/extensions/source";
	import { parsePackage, PackageError, MAX_PACKAGE_BYTES, type ExtensionPackage } from "../../lib/extensions/schema";
	import { PageSettings } from "../../lib/extensions/page-settings";
	import { serverFields, serverProvides, serverText, serverTitle, srvKey, type ServerExt } from "../../lib/server-extension";
	import { planPartialSave } from "../../lib/extensions/settings-save";
	import { formKeys } from "../../lib/extensions/settings-store";
	import Marketplace from "./Marketplace.svelte";
	import { fetchCompanion, hasMarketUpdate, fetchPackage, type MarketEntry } from "../../lib/extensions/marketplace";
	import { extensionUpdates } from "../../lib/extension-updates.svelte";
	import ImportDialogs from "./ImportDialogs.svelte";
	import InstalledDetail from "./InstalledDetail.svelte";
	import ServerDetail from "./ServerDetail.svelte";
	import ExtensionRow from "./ExtensionRow.svelte";
	import UnreadableCard from "./UnreadableCard.svelte";
	import { ExtensionTasks } from "../../lib/extension-tasks.svelte";
	import { manifestDescription, manifestName } from "../../lib/extensions/translations";
	import { sortActiveFirst } from "../../lib/list-order";
	import { reflow } from "../../lib/motion";
	import { clientDraftKey, extensionDrafts, serverDraftKey } from "../../lib/extensions/form-draft";

	/** Every extension of one server, whichever kind it is underneath (a package this app runs, or code inside the server): one list, one "확장". */
	let { selected = $bindable(null), marketFor = $bindable(null), installFor = $bindable(null), serverId = null }: { /** The server whose extensions this lists (the one picked in the settings window); the open server when unset */ serverId?: string | null; /** The extension whose detail is open (chosen in the settings sidebar or from a row); null shows the list */ selected?: string | null; /** A server extension to look up in the marketplace as soon as the tab opens */ marketFor?: string | null; /** A client extension to fetch and preview for install as soon as the tab opens */ installFor?: string | null } = $props();
	let marketQuery = $state("");
	$effect(() => { if (installFor) { const id = installFor; installFor = null; void installCompanion(id); } });
	$effect(() => { if (marketFor) { marketQuery = marketFor; market = true; marketFor = null; } });
	let preview = $state<ExtensionPackage | null>(null);
	/** The connection of the server being listed: the one picked in the settings window, else the open one. */
	const srvApi = $derived(serverId ? app.links[serverId]?.api ?? null : app.api);
	const serverName = $derived(app.servers.find((s) => s.id === (serverId ?? app.serverId))?.name ?? "");
	/**
	 * Where this pane reads and writes. The open server is the extension host. Any other saved server is its own idle
	 * editor: its list, its connection, its sync, so nothing here can touch the open server.
	 */
	const store = $derived(app.extensionStoreOf(serverId));
	// Idle editors are plain objects. Refresh detail and row controls even when the selected id did not change.
	const src = $derived(store ? (void app.extensionStoreTick, storeSource(store)) : hostSource(extensions));
	/** A server other than the open one whose editor is not ready yet (its list is still being read) */
	const pendingStore = $derived(!!serverId && serverId !== app.serverId && !store);
	// Re-run when the open server changes: the one just left now needs its own editor, the one just opened has the host.
	// Also when the connection arrives: without one attach does nothing, and the pane would wait for its list forever.
	$effect(() => { void app.serverId; if (serverId && app.links[serverId]?.api) void app.attachExtensionStore(serverId); });
	const isEntryOn = (entry: Installed) => (src.runs ? entry.state === "active" || entry.state === "starting" : src.serverEnabled(entry.package.manifest.id) && !src.devicePaused(entry.package.manifest.id) && !src.needsApproval(entry.package.manifest.id));
	// While another server's list is still being read, show nothing rather than the open server's list.
	const rows = $derived((void app.extensionStoreTick, pendingStore ? [] : src.list()));
	const list = $derived(sortActiveFirst(rows, isEntryOn));
	const unreadable = $derived((void app.extensionStoreTick, pendingStore ? [] : src.unreadable()).map((item) => ({ item, index: item.index })));
	let filename = $state("");
	let market = $state(false);
	/** Extensions that run on the listed server. */
	let serverSide = $state<ServerExt[]>([]);
	/** A server extension whose client half is not installed on this server runs only half: say so. */
	const missingClient = (companion?: string) => !!companion && !app.clientExtensionsOf(serverId ?? app.serverId).some((e) => e.id === companion);
	const orderedServerSide = $derived(sortActiveFirst(serverSide, (ext) => ext.enabled !== false && !ext.error && !missingClient(ext.companion)));
	/** The server being listed, whether or not it is the open one: its events (settings saved, page changed, reloaded) keep the pages current. */
	const listed = $derived(serverId ?? app.serverId);
	const tasks = new ExtensionTasks();
	let canManage = $state<boolean>();
	let readProblem = $state("");
	let latestRead: Promise<ServerExt[] | undefined> | undefined;
	const serverSettings = $derived(new PageSettings(listed, srvApi));
	let owner = $state.raw<PageSettings | null>(null);
	const mayInstall = $derived(!!srvApi && owner === serverSettings && canManage === true);
	const adminHint = $derived(t("서버 확장 설치와 업데이트는 관리자만 할 수 있습니다."));
	const openServer = $derived(owner === serverSettings && selected?.startsWith("srv:") ? serverSide.find((e) => srvKey(e.name) === selected) : undefined);
	let alive = true;
	onDestroy(() => { alive = false; });
	function loadServerSide() {
		const current = readServerSide();
		latestRead = current;
		return current;

		async function readServerSide(): Promise<ServerExt[] | undefined> {
			const here = serverSettings;
			const api = srvApi;
			if (owner !== here) { owner = here; tasks.success = ""; serverSide = []; canManage = undefined; readProblem = ""; }
			if (!api) return;
			// Do not expose a new form with defaults while its saved settings are still on the way.
			const [list, settings] = await Promise.allSettled([api.serverExtensions(), here.load()]);
			if (!alive || serverSettings !== here) return;
			// A concurrent extensions_updated event may have started a newer read. Follow its result.
			if (latestRead !== current) return latestRead;
			if (list.status === "rejected" || !Array.isArray(list.value?.extensions)) {
				canManage = undefined;
				const reason = list.status === "rejected" ? errorText(list.reason) : t("잘못된 응답");
				readProblem = t("서버 확장 목록을 불러오지 못했습니다: {reason}", { reason });
				return;
			}
			canManage = list.value.canManage === true;
			serverSide = list.value.extensions;
			readProblem = settings.status === "rejected" ? t("서버 확장 설정을 불러오지 못했습니다: {reason}", { reason: errorText(settings.reason) }) : "";
			return list.value.extensions;
		}
	}

	function refreshList(reload: boolean) {
		const here = serverSettings;
		const api = srvApi;
		if (!api || owner !== here || (reload && !canManage)) return;
		void run("$reload", async () => {
			if (reload) {
				try { await api.reloadServerExtensions(); }
				catch (cause) {
					if (!alive || serverSettings !== here) return;
					if (cause instanceof ApiError && cause.status === 403) canManage = false;
					tasks.error = t("서버 확장을 다시 불러오지 못했습니다: {reason}", { reason: errorText(cause) });
					return;
				}
			}
			if (!alive || serverSettings !== here) return;
			const [entries, refreshed] = await reloadServer();
			if (!alive || serverSettings !== here || !entries || readProblem) return;
			if (!refreshed) {
				tasks.notice = t("확장 목록은 갱신했지만 명령과 도구를 불러오지 못했습니다. 다시 시도하세요.");
				return;
			}
			const failed = entries.filter((ext) => ext.error).length;
			if (failed) tasks.notice = t("서버 확장 {n}개를 불러오지 못했습니다. 목록에서 오류를 확인하세요.", { n: failed });
			else tasks.success = reload ? t("서버 확장을 다시 불러왔습니다.") : t("서버 확장 목록을 새로고쳤습니다.");
		});
	}

	function configure(ext: ServerExt, change: ExtensionExecutionChange) {
		const api = srvApi;
		if (!api || owner !== serverSettings || !canManage || !serverSide.includes(ext)) return;
		void run(srvKey(ext.name), async () => {
			await api.setExtensionExecution(ext.name, change);
			if (srvApi === api) await reloadServer();
		});
	}
	// Follow the server live: a settings change re-reads the values, a reload re-reads the list (and with it every page).
	$effect(() => {
		const id = listed;
		if (id && app.serverExtensionFeed.settingsTick(id) > 0) untrack(() => {
			if (owner === serverSettings) void serverSettings.load().catch(() => {});
		});
	});
	/** The page of a server extension as the server holds it now: a pushed change wins over the list read before it. */
	const pageOf = (ext: ServerExt): unknown => {
		const pushed = listed ? app.serverExtensionFeed.panelFor(listed, ext.name) : undefined;
		return pushed ? pushed.panel : ext.panel;
	};
	/** Read this server's extensions again; the open server's commands and tools follow only when it is the one listed. */
	const reloadServer = () => Promise.all([loadServerSide(), app.refreshServerExtensions(serverId ?? undefined)]);
	/** Write the form's fields; the server replaces only these keys and keeps what the extension keeps for itself. */
	async function putServerSettings(ext: ServerExt, settings: Record<string, unknown>, keys: readonly string[]) {
		if (!alive || !srvApi || ext !== openServer) throw new LocalizedError(t("서버에 연결되어 있지 않습니다."));
		return serverSettings.save(ext.settingsId, settings, keys);
	}
	function saveServerSettings(ext: ServerExt, next: Record<string, unknown>) {
		if (!alive || ext !== openServer) return;
		void run(srvKey(ext.name), async () => {
			const fields = serverFields(ext).fields;
			const raw = serverSettings.get(ext.settingsId)?.value ?? {};
			let keys = formKeys(fields) ?? Object.keys(next);
			if (fields) {
				const configured = serverSettings.get(ext.settingsId)?.configuredSecrets;
				const untouchedSecrets = new Set(
					fields
						.filter((f) => f.secret && (!Object.hasOwn(next, f.key) || next[f.key] === "") && (configured?.includes(f.key) || (typeof raw[f.key] === "string" && raw[f.key] !== "")))
						.map((f) => f.key),
				);
				if (untouchedSecrets.size) keys = keys.filter((k) => !untouchedSecrets.has(k));
			}
			// The JSON editor may carry keys of the form's read-only fields; only the form's own keys are written.
			const clearSubmitted = extensionDrafts.onSaved(serverDraftKey(listed, ext));
			if (!(await putServerSettings(ext, next, keys))) return;
			clearSubmitted();
			if (alive && ext === openServer) app.toast(t("설정을 저장했습니다."), "ok");
		});
	}
	/** `save(partial)` of an extension's own settings section: same rules as the form, no busy state or notice of its own. */
	async function saveServerPartial(ext: ServerExt, partial: unknown) {
		const entry = serverSettings.get(ext.settingsId);
		const raw = entry?.value ?? {};
		const fields = serverFields(ext).fields;
		const configured = entry?.configuredSecrets ?? (fields ?? []).filter((f) => f.secret && typeof raw[f.key] === "string" && raw[f.key] !== "").map((f) => f.key);
		const plan = planPartialSave(fields, raw, partial, configured);
		await putServerSettings(ext, plan.changed, plan.keys);
	}
	/** `call(method, params)` of an extension's own settings section: its method on the server this page belongs to. */
	function callServerMethod(ext: ServerExt, method: unknown, params: unknown): Promise<unknown> {
		const api = srvApi;
		if (!alive || !api || ext !== openServer) return Promise.reject(new LocalizedError(t("서버에 연결되어 있지 않습니다.")));
		if (typeof method !== "string" || !ext.methods.includes(method)) return Promise.reject(new LocalizedError(t("이 확장에 없는 메서드입니다")));
		return api.callServerExtension(ext.name, method, params ?? null, null);
	}
	/** What the user did on an extension's page (a button, a form), sent to the server that holds it. */
	function sendPageEvent(ext: ServerExt, event: unknown): Promise<unknown> {
		const api = srvApi;
		if (!alive || !api || ext !== openServer) return Promise.reject(new LocalizedError(t("서버에 연결되어 있지 않습니다.")));
		return api.serverExtensionPanelEvent(ext.name, event);
	}
	$effect(() => { void srvApi; if (listed) void app.serverExtensionFeed.reloadTick(listed); untrack(() => { void loadServerSide(); }); });
	/** The catalog, read quietly in the background so updates can be offered without opening the marketplace. */
	const catalog = $derived(extensionUpdates.catalog);
	$effect(() => { if (extensionUpdates.autoCheck) void extensionUpdates.loadCatalog().catch(() => { /* offline: no update hints */ }); });
	/** Newer catalog entry of an installed extension of this tab, by id. */
	const newerEntry = (id: string, kind: "client" | "server", have?: string): MarketEntry | undefined => {
		const e = catalog?.extensions.find((x) => x.id === id && x.kind === kind);
		return e && hasMarketUpdate(e, have) ? e : undefined;
	};
	const clientUpdate = (entry: Installed) => newerEntry(entry.package.manifest.id, "client", entry.package.manifest.version);
	const serverUpdate = (ext: ServerExt) => newerEntry(ext.name, "server", ext.version);
	let updating = $state<Record<string, boolean>>({});
	const updatingAny = $derived(Object.keys(updating).length > 0 || !!tasks.busy.$all);
	async function installServerEntry(entry: MarketEntry) {
		const target = serverSettings;
		const api = srvApi;
		if (!alive || !api || owner !== target) throw new LocalizedError(t("서버에 연결되어 있지 않습니다."));
		if (!mayInstall) throw new LocalizedError(readProblem || adminHint);
		if (entry.source.type !== "git") throw new LocalizedError(t("이 확장은 앱에서 설치할 수 없습니다."));
		const { repo, dir, ref, commit } = entry.source;
		try {
			await api.installServerExtension({ id: entry.id, repo, ...(dir ? { dir } : {}), ref, commit });
		} catch (cause) {
			if (alive && serverSettings === target && cause instanceof ApiError && cause.status === 403) canManage = false;
			throw new LocalizedError(errorText(cause));
		}
	}
	/** Client: download, then the usual preview (permissions) before replacing. Server: reinstall at the catalog's commit. */
	function update(entry: MarketEntry) {
		if (updatingAny || (entry.kind === "server" && !mayInstall)) return;
		const target = serverSettings;
		const key = entry.kind === "server" ? srvKey(entry.id) : entry.id;
		void run(key, async () => {
			updating[key] = true;
			try {
				if (entry.kind === "client") {
					const pkg = await fetchPackage(entry);
					if (!alive || target !== serverSettings) return;
					preview = pkg;
					filename = `${entry.id}.json`;
					return;
				}
				await installServerEntry(entry);
				if (!alive || target !== serverSettings) return;
				const [entries, refreshed] = await reloadServer();
				if (!alive || target !== serverSettings || !entries || readProblem) return;
				if (!refreshed) tasks.notice = t("확장 목록은 갱신했지만 명령과 도구를 불러오지 못했습니다. 다시 시도하세요.");
				else if (!entries.some(e => e.name === entry.id && !e.error)) tasks.notice = t("서버 확장 {n}개를 불러오지 못했습니다. 목록에서 오류를 확인하세요.", { n: 1 });
				else tasks.success = t("{name}을(를) v{version}(으)로 업데이트했습니다.", { name: entry.name, version: entry.version });
			} catch (cause) {
				if (alive && target === serverSettings) throw cause;
			} finally {
				delete updating[key];
			}
		}, t("업데이트하지 못했습니다"));
	}
	/** Every extension of this tab that has a newer catalog entry. */
	const pending = $derived<MarketEntry[]>([
		...list.map(clientUpdate),
		...(mayInstall ? serverSide.map(serverUpdate) : []),
	].filter((e): e is MarketEntry => !!e));
	/**
	 * Update everything at once. A client extension whose new version asks for no permission it did not already have is
	 * replaced in place (and restarted if it was running); one that asks for more is left for its own preview, where the
	 * user consents to the new permissions.
	 */
	function updateAll() {
		if (updatingAny) return;
		const targetServer = serverSettings;
		void run("$all", async () => {
			let done = 0, needsConsent = 0, failed = 0;
			let denied = false;
			const updatedServers = new Set<string>();
			for (const entry of pending) {
				if (!alive || serverSettings !== targetServer) break;
				try {
					if (entry.kind === "client") {
						const old = src.find(entry.id);
						const pkg = await fetchPackage(entry);
						if (!alive || serverSettings !== targetServer) break;
						if (!old || !pkg.manifest.permissions.every((p) => old.package.manifest.permissions.includes(p))) { needsConsent++; continue; }
						const resume = src.canResume(pkg);
						const wasEnabled = old.enabled;
						src.install(pkg, { keepState: resume });
						if (resume) {
							await src.enable(entry.id);
						} else if (wasEnabled) {
							needsConsent++;
							continue;
						}
					} else {
						await installServerEntry(entry);
						updatedServers.add(entry.id);
					}
					done++;
				} catch {
					failed++;
					if (entry.kind === "server" && canManage === false) denied = true;
				}
			}
			if (!alive || serverSettings !== targetServer) return;
			const [entries, refreshed] = denied ? [undefined, true] as const : await reloadServer();
			if (!alive || serverSettings !== targetServer) return;
			// A completed install can still fail to load; count only the extensions we updated.
			if (entries) {
				for (const ext of entries) if (!ext.error) updatedServers.delete(ext.name);
				failed += updatedServers.size;
				done -= updatedServers.size;
			}
			const summary = [
				t("{n}개를 업데이트했습니다.", { n: done }),
				needsConsent ? t("새 권한이 필요한 {n}개는 각각 확인해 주세요.", { n: needsConsent }) : "",
				failed ? t("{n}개는 실패했습니다.", { n: failed }) : "",
				denied ? adminHint : "",
				!refreshed ? t("확장 목록은 갱신했지만 명령과 도구를 불러오지 못했습니다. 다시 시도하세요.") : "",
			].filter(Boolean).join(" ");
			if (needsConsent || failed || !refreshed) tasks.notice = summary;
			else if (done && !readProblem) tasks.success = summary;
		}, t("업데이트하지 못했습니다"));
	}
	/** A package picked in the marketplace goes through the same preview (permissions) as an imported file. */
	function pickFromMarket(pkg: ExtensionPackage, entry: { id: string }) {
		market = false;
		preview = pkg;
		filename = `${entry.id}.json`;
	}
	/** The client half of a server extension: fetched from the catalog, then through the usual preview. */
	async function installCompanion(id: string) {
		await tasks.run("$import", async () => pickFromMarket(await companionPackage(id), { id }));
	}
	/**
	 * The client half: the copy the server extension carries in its own folder when it has one (same version as the
	 * server half, works offline), unless the user opted into marketplace previews for this client.
	 */
	async function companionPackage(id: string): Promise<ExtensionPackage> {
		const owner = serverSide.find((e) => e.companion === id && e.clientPackage);
		if (owner && srvApi && !extensionUpdates.isOpted("client", id)) {
			const raw = await srvApi.serverExtensionClient(owner.name).catch(() => null);
			if (raw !== null) {
				const pkg = parsePackage(raw);
				if (pkg.manifest.id !== id) throw new LocalizedError(t("패키지 ID가 카탈로그와 다릅니다. 설치하지 않았습니다."));
				return pkg;
			}
		}
		if (!catalog) await extensionUpdates.loadCatalog();
		return fetchCompanion(id, extensionUpdates.catalog);
	}
	/** The server extension that carries the open client extension as its client half. */
	const bundleOwner = $derived(selected ? serverSide.find((e) => e.companion === selected && e.clientPackage) : undefined);
	/** The server extension on the open server that pairs with the open client extension */
	const pairedServer = $derived(selected ? serverSide.find((e) => e.companion === selected) : undefined);
	const openEntry = $derived(selected ? list.find((e) => e.package.manifest.id === selected) : undefined);
	$effect(() => { if (selected && !openEntry && !(selected.startsWith("srv:") && (canManage === undefined || openServer))) selected = null; });
	function closeDetail() {
		selected = null;
		tasks.removing = null;
	}
	const replacement = $derived.by(() => {
		const id = preview?.manifest.id;
		return id ? src.find(id) : undefined;
	});
	const willResume = $derived(preview ? src.canResume(preview) : false);
	const run = (key: string, task: () => unknown | Promise<unknown>, failTitle?: string) => tasks.run(key, task, failTitle);

	function selectFile(event: Event) {
		const input = event.currentTarget as HTMLInputElement;
		const file = input.files?.[0];
		input.value = "";
		if (!file) return;
		void run("$import", async () => {
			preview = null;
			filename = "";
			if (file.size > MAX_PACKAGE_BYTES) throw new LocalizedError(t("패키지는 최대 {n}KB까지 가져올 수 있습니다.", { n: MAX_PACKAGE_BYTES / 1024 }));
			let json: unknown;
			try { json = JSON.parse(await file.text()); } catch { throw new LocalizedError(t("JSON 형식이 아닌 파일입니다.")); }
			let pkg: ExtensionPackage;
			try { pkg = parsePackage(json); } catch (cause) {
				// the validator speaks to the package's author in English: say what is wrong in our words, keep its text as the detail
				if (cause instanceof PackageError) throw new LocalizedError(`${t("확장 패키지 형식이 올바르지 않습니다.")} (${cause.message})`);
				throw cause;
			}
			preview = pkg;
			filename = file.name;
		}, t("파일을 불러오지 못했습니다"));
	}

	function importPackage() {
		void run("$import", async () => {
			if (!preview) throw new LocalizedError(t("먼저 확장 파일을 선택하세요."));
			const pkg = preview;
			const id = pkg.manifest.id;
			if (tasks.busy[id]) throw new LocalizedError(t("이 확장의 작업이 끝난 뒤 가져오세요."));
			const replaced = !!replacement;
			// Same id, was running, and no new permission: swap in place and start it again without a second consent.
			const resume = src.canResume(pkg);
			src.install(pkg, { keepState: resume });
			extensionDrafts.clear(clientDraftKey(listed, id));
			if (tasks.removing === id) tasks.closeRemove();
			preview = null;
			filename = "";
			if (!resume) {
				tasks.result = {
					tone: "ok",
					title: replaced ? t("확장을 교체했습니다") : t("확장을 가져왔습니다"),
					detail: t("아직 실행되지 않았습니다. 설치된 확장 목록에서 권한을 확인한 뒤 켜세요."),
					pkg,
					running: false,
					replaced,
				};
				return;
			}
			try {
				await src.enable(id);
				tasks.result = { tone: "ok", title: t("확장을 교체하고 다시 실행했습니다"), detail: t("새 권한이 없어 다시 동의를 받지 않고 바로 실행했습니다."), pkg, running: true, replaced };
			} catch (cause) {
				// A failed restart stops this runtime, not the other devices on this server.
				const why = errorText(cause);
				tasks.result = { tone: "warn", title: t("교체했지만 실행하지 못했습니다"), detail: `${t("꺼진 상태로 남아 있습니다.")} ${why}`, pkg, running: false, replaced };
			}
		}, t("확장을 가져오지 못했습니다"));
	}

	function closeResult() {
		tasks.result = null;
	}

	function cancelPreview() {
		if (tasks.busy.$import) return;
		preview = null;
		filename = "";
	}

	/** Close the dialog and bring the imported extension's card into view. */
	function showInstalled() {
		const id = tasks.result?.pkg?.manifest.id;
		tasks.result = null;
		if (!id) return;
		selected = id;
		void tick().then(() => document.getElementById(`extension-${id}`)?.focus({ preventScroll: true }));
	}

	function enable(id: string) {
		void run(id, async () => {
			if (extensions.safeMode) throw new LocalizedError(t("안전 모드를 먼저 해제하세요."));
			await src.enable(id);
		});
	}

	function disable(id: string) {
		void run(id, () => {
			src.disable(id);
		});
	}

	function reload(id: string) {
		void run(id, async () => {
			if (extensions.safeMode || src.find(id)?.state !== "active") throw new LocalizedError(t("켜진 확장만 다시 불러올 수 있습니다."));
			await src.enable(id);
		});
	}

	function saveSettings(entry: Installed, given?: Record<string, unknown>) {
		if (!alive || entry !== openEntry) return;
		const id = entry.package.manifest.id;
		void run(id, async () => {
			const key = clientDraftKey(listed, id);
			const clearSubmitted = extensionDrafts.onSaved(key);
			const settings: unknown = given ?? JSON.parse(extensionDrafts.get(key)?.json ?? JSON.stringify(entry.settings));
			const source = src;
			if (source.runs) {
				// Local state and the cache update at once; the server copy follows in the background (see syncNotice).
				void source.setSettings(id, settings as Record<string, unknown>);
			} else {
				// Another server: it must take them first, or the next read from it would silently undo the edit.
				await source.setSettings(id, settings as Record<string, unknown>);
			}
			clearSubmitted();
			if (!alive || key !== clientDraftKey(listed, id) || openEntry?.package !== entry.package) return;
			if (entry.state === "active" && !extensions.safeMode) {
				await source.enable(id);
				if (!alive || entry !== openEntry) return;
				app.toast(t("설정을 저장하고 확장을 다시 불러왔습니다."), "ok");
			} else {
				app.toast(t("설정을 저장했습니다. 다음에 켤 때 적용됩니다."), "ok");
			}
		});
	}

	/** `save(partial)` of an extension's own settings section: same rules as the form, the extension is not restarted. */
	async function saveClientPartial(entry: Installed, partial: unknown) {
		if (!alive || entry !== openEntry) throw new LocalizedError(t("확장을 찾을 수 없습니다"));
		await src.setSettings(entry.package.manifest.id, planPartialSave(entry.package.manifest.settings, entry.settings, partial).whole);
	}

	function exportPackage(id: string) {
		void run(id, () => {
			const pkg = src.find(id)?.package;
			if (!pkg) throw new LocalizedError(t("확장을 찾을 수 없습니다"));
			download(pkg, `${pkg.manifest.id}-${pkg.manifest.version}.json`);
		});
	}

	function exportRaw(index: number) {
		void run(`unreadable:${index}`, () => {
			const item = src.unreadable().find((u) => u.index === index);
			if (item) download(item.raw, `${item.id ?? "extension"}-raw.json`);
		});
	}

	const askRemove = (key: string, event: Event) => tasks.askRemove(key, event);
	function cancelRemove() {
		tasks.cancelRemove((back) => void tick().then(() => { if (back?.isConnected) back.focus(); }));
	}

	function remove(id: string, keepSettings: boolean) {
		void run(id, async () => {
			const key = clientDraftKey(listed, id);
			await src.remove(id, { keepSettings });
			extensionDrafts.clear(key);
			tasks.closeRemove();
			app.toast(keepSettings ? t("확장을 삭제했습니다. 설정값은 유지했습니다.") : t("확장과 설정값을 삭제했습니다."), "ok");
		});
	}

	function removeServer(ext: ServerExt, keepSettings: boolean) {
		const api = srvApi;
		if (!api || !canManage || ext !== openServer || ext.removal !== "managed" || tasks.removing !== srvKey(ext.name)) return;
		void run(srvKey(ext.name), async () => {
			const key = serverDraftKey(listed, ext);
			try { await api.removeServerExtension(ext.name, keepSettings); }
			catch (cause) {
				if (!alive || api !== srvApi) return;
				tasks.closeRemove();
				await reloadServer();
				throw new LocalizedError(errorText(cause));
			}
			extensionDrafts.clear(key);
			if (!alive || api !== srvApi) return;
			tasks.closeRemove();
			if (selected === srvKey(ext.name)) selected = null;
			const [entries, refreshed] = await reloadServer();
			if (!alive || api !== srvApi || !entries || readProblem) return;
			if (!refreshed) tasks.notice = t("확장 목록은 갱신했지만 명령과 도구를 불러오지 못했습니다. 다시 시도하세요.");
			else if (entries.some(e => e.name.split("/")[0] === ext.name.split("/")[0])) tasks.notice = t("설치본은 삭제했지만 같은 이름의 다른 확장이 남아 있습니다.");
			else app.toast(keepSettings ? t("확장을 삭제했습니다. 설정값은 유지했습니다.") : t("확장과 설정값을 삭제했습니다."), "ok");
		}, t("삭제하지 못했습니다"));
	}

	function removeUnreadable(index: number, keepSettings: boolean) {
		void run(`unreadable:${index}`, async () => {
			await src.removeUnreadable(index, { keepSettings });
			tasks.closeRemove();
			app.toast(keepSettings ? t("확장을 삭제했습니다. 설정값은 유지했습니다.") : t("확장과 설정값을 삭제했습니다."), "ok");
		});
	}

	function setSafeMode(on: boolean) {
		void run("$safe", () => {
			extensions.setSafeMode(on);
			app.toast(on ? t("모든 확장의 실행을 중지했습니다.") : t("안전 모드를 해제했습니다. 각 확장을 직접 켜세요."), on ? "warn" : "ok");
		});
	}
</script>

{#snippet updateMeta(have: string, upd: MarketEntry)}
	<VersionBump from={have} to={upd.version} />
{/snippet}

{#snippet updateButton(upd: MarketEntry, disabled: boolean)}
	<Button size="sm" variant="update" disabled={disabled || updatingAny || (upd.kind === "server" && !mayInstall)} aria-label={t("v{version}으로 업데이트", { version: upd.version })} onclick={() => update(upd)}>{t("업데이트")}</Button>
{/snippet}

{#snippet needLine(text: string, disabled: boolean, onclick: () => void)}
	<Notice tone="warn" size="sm">
		{text}
		{#snippet action()}<Button size="sm" {disabled} {onclick}>{t("설치")}</Button>{/snippet}
	</Notice>
{/snippet}

{#snippet companionLine(id: string, disabled: boolean)}
	{@render needLine(t("‘{name}’ 확장 필요", { name: extensionUpdates.clientName(id) ?? id }), disabled, () => installCompanion(id))}
{/snippet}

{#snippet installedRow(entry: Installed)}
	{@const id = entry.package.manifest.id}
	{@const fields = entry.package.manifest.settings}
	{@const gated = !!fields && src.configRequired(id)}
	{@const on = isEntryOn(entry)}
	{@const shared = src.serverEnabled(id)}
	{@const paused = src.devicePaused(id)}
	{@const problem = on ? "" : gated ? t(CONFIG_REQUIRED) : src.settingsProblem(id)}
	{@const upd = clientUpdate(entry)}
	{@const needServer = extensionUpdates.missingServerFor(id, serverId ?? app.serverId)}
	<ExtensionRow logo={{ serverId: listed, kind: "client", id, off: !on }} id="extension-{id}" name={manifestName(entry.package.manifest)} brief={manifestDescription(entry.package.manifest)} busy={tasks.busy[id] || entry.state === "starting"} dim={!!needServer} onopen={() => (selected = id)}>
		{#snippet meta()}{#if upd}{@render updateMeta(entry.package.manifest.version, upd)}{/if}<span class="facts">{#if !upd}v{entry.package.manifest.version}{/if}{#if paused} · {t("이 기기에서 중지됨")}{:else if entry.state === "starting"} · {t("시작 중")}{:else if entry.state === "error"} · {t("오류")}{/if}</span>{#if needServer}<Badge tone="warn">{t("동작 안 함")}</Badge>{/if}{/snippet}
		{#snippet control()}
			{#if upd}{@render updateButton(upd, !!tasks.busy[id] || !!tasks.busy.$import || !!tasks.busy.$all)}{/if}
			<Switch
				checked={shared}
				label={t("이 서버에서 {name} 사용", { name: manifestName(entry.package.manifest) })}
				disabled={tasks.busy[id] || entry.state === "starting" || (!shared && (extensions.safeMode || !!problem))}
				describedby={problem ? `extension-blocked-${id}` : undefined}
				onchange={(next) => (next ? enable(id) : disable(id))}
			/>
		{/snippet}
		{#snippet notices()}
			{#if entry.error}<Notice tone="danger" size="sm" animated role="status">{entry.error}</Notice>{/if}
			{#if problem}<Notice tone="warn" size="sm" animated id="extension-blocked-{id}">{t("켤 수 없습니다.")} {problem}</Notice>
			{:else if !on && src.needsApproval(id)}
				<Notice tone="warn" size="sm" animated role="status">
					{src.approvalReason(id) === "updated" ? t(APPROVAL_UPDATE_HINT) : t(APPROVAL_HINT)}
					{#snippet action()}<button type="button" onclick={() => (selected = id)}>{t("권한과 실행 안내")}</button>{/snippet}
				</Notice>
			{/if}
		{/snippet}
	</ExtensionRow>
{/snippet}

<div class="extensions" use:listDetail={openEntry || openServer ? `extension-${selected}` : null}>
	<div class="feedback" aria-live="polite" aria-atomic="true">
		{#if tasks.success && !tasks.result && !tasks.error && !tasks.notice && !readProblem}<Notice tone="ok">{tasks.success}</Notice>{/if}
		{#if tasks.error}<Notice tone="danger" animated>{tasks.error}</Notice>{/if}
		{#if tasks.notice}<Notice tone="warn" animated>{tasks.notice}</Notice>{/if}
	</div>
	{#if src.runs && extensions.syncNotice}<Notice tone="warn" animated role="status">{extensions.syncNotice}</Notice>{/if}
	{#if src.loadError()}<Notice tone="danger" animated role="status">{src.loadError()}</Notice>{/if}
	{#if pendingStore}<p class="hint" role="status">{t("목록을 불러오는 중…")}</p>{/if}

	{#if openEntry}
		{@const id = openEntry.package.manifest.id}
		{@const draftKey = clientDraftKey(listed, id)}
		{#key draftKey}
		<InstalledDetail
			entry={openEntry}
			{src}
			{tasks}
			{draftKey}
			upgrade={(() => { const u = clientUpdate(openEntry); return u ? { version: u.version, busy: !!updating[id], disabled: !!tasks.busy[id] || !!tasks.busy.$import || updatingAny, onclick: () => update(u) } : undefined; })()}
			pairedServer={pairedServer ? serverTitle(pairedServer) : undefined}
			bundledBy={bundleOwner ? serverTitle(bundleOwner) : undefined}
			needsServer={extensionUpdates.missingServerFor(id, serverId ?? app.serverId)}
			onopenserver={pairedServer ? () => (selected = srvKey(pairedServer.name)) : undefined}
			onback={closeDetail}
			previewDisabled={!!tasks.busy[id] || !!tasks.busy.$import || !!tasks.busy.$all}
			onenable={() => enable(id)}
			ondisable={() => disable(id)}
			onsave={saveSettings.bind(null, openEntry)}
			onreload={() => reload(id)}
			onexport={() => exportPackage(id)}
			onaskremove={(event) => askRemove(id, event)}
			oncancelremove={cancelRemove}
			onremove={(keepSettings) => remove(id, keepSettings)}
			onsavepartial={saveClientPartial.bind(null, openEntry)}
		/>
		{/key}
	{:else if openServer}
		{@const draftKey = serverDraftKey(listed, openServer)}
		{#if canManage === false && serverUpdate(openServer)}<p class="hint">{adminHint}</p>{/if}
		{#key draftKey}
		<ServerDetail
			ext={openServer}
			{readProblem}
			{draftKey}
			{serverId}
			settings={serverSettings.get(openServer.settingsId)?.value}
			configuredSecrets={serverSettings.get(openServer.settingsId)?.configuredSecrets}
			page={pageOf(openServer)}
			api={srvApi}
			onconfigure={canManage ? (change) => configure(openServer, change) : undefined}
			onsavepartial={saveServerPartial.bind(null, openServer)}
			oncall={callServerMethod.bind(null, openServer)}
			onpageevent={sendPageEvent.bind(null, openServer)}
			busy={!!tasks.busy[srvKey(openServer.name)]}
			previewDisabled={!!tasks.busy[srvKey(openServer.name)] || !!tasks.busy.$all}
			upgrade={(() => { const u = serverUpdate(openServer); return u ? { version: u.version, busy: !!updating[srvKey(openServer.name)], disabled: !mayInstall || updatingAny || !!tasks.busy[srvKey(openServer.name)], onclick: () => update(u) } : undefined; })()}
			onback={closeDetail}
			onsave={saveServerSettings.bind(null, openServer)}
			oninstallclient={installCompanion}
			onopenclient={(id) => (selected = id)}
			onenableclient={(id) => src.devicePaused(id) || src.needsApproval(id) ? (selected = id) : enable(id)}
			removing={tasks.removing === srvKey(openServer.name)}
			onaskremove={(event) => askRemove(srvKey(openServer.name), event)}
			oncancelremove={cancelRemove}
			onremove={(keepSettings) => removeServer(openServer, keepSettings)}
		/>
		{/key}
	{:else}
	<button type="button" class="market-btn wide" disabled={tasks.busy.$import || updatingAny} onclick={() => { tasks.success = ""; market = true; }}>
		<span class="market-ico" aria-hidden="true"><Icon name="store" /></span>
		<span class="market-copy">
			<span class="market-head">
				<strong>{t("확장 마켓플레이스")}</strong>
				{#if catalog?.extensions.length}<Badge size="sm">{t("{n}개", { n: catalog.extensions.length })}</Badge>{/if}
			</span>
			<span class="market-sub">{t("도구·테마·자동화 확장을 찾아 한 번에 설치합니다.")}</span>
		</span>
		<span class="market-go" aria-hidden="true"><Icon name="chevron-right" /></span>
	</button>

	<section aria-labelledby="extensions-installed">
		<div class="bar">
			<h3 id="extensions-installed" class="section-label bar-title">{t("설치된 확장 ({n})", { n: list.length + unreadable.length + serverSide.length })}</h3>
			{#if srvApi && owner === serverSettings && canManage !== undefined}
				<Button size="sm" busy={tasks.busy.$reload} disabled={tasks.busy.$all || tasks.busy.$import} onclick={() => refreshList(!!canManage)}>
					{#if tasks.busy.$reload}{t("불러오는 중…")}{:else}<Icon name="retry" /> {canManage ? t("서버 확장 다시 불러오기") : t("목록 새로고침")}{/if}
				</Button>
			{/if}
			{#if pending.length > 1}<Button size="sm" variant="update" class="add" disabled={!!tasks.busy.$reload || updatingAny || tasks.busy.$import} onclick={updateAll}><Icon name="download" /> {tasks.busy.$all ? t("업데이트하는 중…") : t("모두 업데이트 ({n})", { n: pending.length })}</Button>{/if}
		</div>
		{#if tasks.busy.$import}<p class="hint" role="status">{t("파일을 읽는 중…")}</p>{/if}
		{#if extensions.safeMode}
			<Notice tone="warn" icon="shield" role="status">
				{t("안전 모드라서 모든 확장이 멈춰 있습니다. 고급 → 확장에서 전환하거나 여기서 바로 해제할 수 있습니다.")}
				{#snippet action()}<Button size="sm" disabled={tasks.busy.$safe} onclick={() => setSafeMode(false)}>{t("안전 모드 해제")}</Button>{/snippet}
			</Notice>
		{/if}
		{#if unreadable.length}
			<Notice tone="warn" role="status">{t("이 버전에서 읽을 수 없는 확장 {n}개가 있습니다. 원본은 지우지 않고 그대로 보관합니다.", { n: unreadable.length })}</Notice>
		{/if}
		{#if !srvApi}
			<Notice tone="warn" role="status">{t("서버에 연결되어 있지 않습니다.")}</Notice>
		{:else if readProblem}
			<Notice tone="danger" role="alert" onretry={tasks.busy.$reload ? undefined : () => refreshList(false)}>{readProblem}</Notice>
		{:else if canManage === undefined}
			<p class="hint" role="status">{t("목록을 불러오는 중…")}</p>
		{:else}
			<p class="hint">{canManage ? t("{name}에서 서버를 재시작하지 않고 새로 추가하거나 변경한 확장을 모든 기기에 적용합니다.", { name: serverName }) : t("서버 확장을 다시 불러오려면 관리자 권한이 필요합니다. 설치와 업데이트도 관리자만 할 수 있습니다.")}</p>
		{/if}
		{#each list as entry (entry.package.manifest.id)}
			<div class="ext-slot" animate:reflow>
				{@render installedRow(entry)}
			</div>
		{/each}
		{#each unreadable as { item, index } (index)}
			<UnreadableCard
				{item}
				{index}
				{tasks}
				onexport={() => exportRaw(index)}
				onaskremove={(event) => askRemove(`unreadable:${index}`, event)}
				oncancelremove={cancelRemove}
				onremove={(keepSettings) => removeUnreadable(index, keepSettings)}
			/>
		{/each}
		{#each orderedServerSide as ext (ext.name)}
			{@const upd = serverUpdate(ext)}
			{@const half = ext.enabled !== false && missingClient(ext.companion)}
			<div class="ext-slot" animate:reflow>
				<ExtensionRow id="extension-{srvKey(ext.name)}" logo={{ serverId: listed, kind: "server", id: ext.settingsId || ext.name, off: ext.enabled === false }} name={serverTitle(ext)} brief={ext.error || serverText(ext) || serverProvides(ext).join(", ")} busy={!!tasks.busy[srvKey(ext.name)]} dim={half || ext.enabled === false} onopen={() => (selected = srvKey(ext.name))}>
					{#snippet notices()}
						{#if half}{@render companionLine(ext.companion ?? "", !!tasks.busy.$import)}{/if}
					{/snippet}
					{#snippet control()}{#if upd}{@render updateButton(upd, !!tasks.busy[srvKey(ext.name)] || !!tasks.busy.$all)}{/if}{/snippet}
					{#snippet meta()}
						{#if upd && ext.version}{@render updateMeta(ext.version, upd)}{:else if ext.version}<span class="facts">v{ext.version}</span>{/if}
						{#if ext.enabled === false}<Badge>{t("실행 중지됨")}</Badge>{:else if half}<Badge tone="warn">{t("동작 안 함")}</Badge>{/if}
					{/snippet}
				</ExtensionRow>
			</div>
		{/each}
		{#if !list.length && !unreadable.length && !serverSide.length && canManage !== undefined && !readProblem}
			<EmptyState as="p" compact>{t("이 서버에 설치된 확장이 없습니다")}</EmptyState>
		{/if}
		<!-- developer / manual package install -->
		<div class="adds">
			<label class="btn dashed file" class:disabled={tasks.busy.$import}>
				<input type="file" accept="application/json,.json" disabled={tasks.busy.$import} onchange={selectFile} />
				<Icon name="plus" /> {t("파일로 추가")}
			</label>
		</div>
	</section>
	{/if}
</div>

{#if market}
	{#key serverSettings}
	<Marketplace api={srvApi} servers={serverSide} {readProblem} {mayInstall} {adminHint} installEntry={installServerEntry} readServer={loadServerSide} {serverId} {src} onchanged={async () => { await reloadServer(); }} initialQuery={marketQuery} onclose={() => (market = false)} onpick={pickFromMarket} />
	{/key}
{/if}

<ImportDialogs {preview} result={tasks.result} {replacement} {willResume} {filename} {serverName} busy={tasks.busy} oncancel={cancelPreview} onimport={importPackage} onclose={closeResult} onshow={showInstalled} />

<style>
	.extensions,
	section { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
	.ext-slot { min-width: 0; }
	.extensions { gap: 16px; color: var(--text); font-size: var(--fs-md); line-height: 1.5; }
	.feedback { display: flex; flex-direction: column; gap: 8px; }
	/* The live region stays mounted, but while it holds no element (only Svelte's {#if} anchor comments, so :empty never matches) it must not take a flex gap */
	.feedback:not(:has(*)) { position: absolute; }
	h3,
	p { margin: 0; }
	.hint { overflow-wrap: anywhere; }
	/* Same pattern as the app and server update rows: amber status chip, then the primary action on the right */
	.extensions :global(.btn.update) { flex: none; }
	.extensions :global(.btn.sm) { height: auto; min-height: var(--control-h-sm); padding: 4px 12px; white-space: normal; }

	.bar { display: flex; align-items: center; justify-content: flex-end; gap: 8px; flex-wrap: wrap; }
	.bar-title { margin-right: auto; }
	.market-btn { width: 100%; display: flex; align-items: center; gap: 12px; padding: 12px; text-align: left; border: 1px solid var(--border); border-radius: var(--radius); background: var(--bg-set); color: var(--text); }
	@media (hover: hover) {
		.market-btn:hover:not(:disabled) { background: var(--bg-hover); border-color: var(--border-strong); }
		.market-btn:hover:not(:disabled) .market-go { color: var(--text); }
		.market-btn:hover:not(:disabled) .market-go :global(svg) { transform: translateX(2px); }
	}
	.market-btn:is(:active, :global([data-touch-press])):not(:disabled) { background: var(--bg-press); }
	.market-btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
	.market-btn:disabled { background: var(--disabled-bg); border-color: var(--disabled-border); color: var(--disabled-fg); cursor: default; }
	.market-btn:disabled .market-ico, .market-btn:disabled .market-head strong, .market-btn:disabled .market-sub, .market-btn:disabled .market-go { color: var(--disabled-fg); }
	.market-ico { flex: none; width: 40px; height: 40px; display: grid; place-items: center; border-radius: var(--radius-control); background: var(--bg-active); border: 1px solid var(--border); color: var(--text); }
	.market-ico :global(svg) { width: 18px; height: 18px; }
	.market-copy { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
	.market-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
	.market-head strong { font-size: var(--fs-md); line-height: 20px; font-weight: 600; color: var(--text); }
	.market-sub { font-size: var(--fs-xs); line-height: 16px; color: var(--text-dim); }
	.market-go { flex: none; display: inline-flex; align-items: center; gap: 4px; color: var(--text-dim); }
	.market-go :global(svg) { width: 16px; height: 16px; transition: transform var(--motion-fast) var(--ease-exit); }
	.adds { display: flex; gap: 8px; }
	.adds > :global(.btn) { flex: 1 1 0; min-width: 0; }
	/* a <label> styled as the button: the file input fills it, invisible, so a click anywhere opens the picker; the ring follows the input */
	.file { position: relative; cursor: pointer; }
	.file.disabled { color: var(--disabled-fg); cursor: default; }
	.file input { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; cursor: inherit; }
	.file:has(input:focus-visible) { outline: 2px solid var(--accent); outline-offset: 2px; }
</style>
