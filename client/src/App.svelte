<script lang="ts">
	import Guard from "./components/ui/Guard.svelte";
	import ExtensionMount from "./components/extensions/ExtensionMount.svelte";
	import { onMount, untrack } from "svelte";
	import { manageSession } from "./lib/session-window-menu";
	import { listenForGraph } from "./lib/graph-window";
	import { observeDraftServers } from "./lib/composer/saved-drafts";
	import { installFocusRescue, paneInput } from "./lib/focus-rescue";
	import { noteFileFocus } from "./lib/focus-guard";
	import { isTouch } from "./lib/format";
	import { warmMarkdown } from "./lib/markdown";
	import { backLayer, handleBack } from "./lib/dialog";
	import { backTrail } from "./lib/back-steps.svelte";
	import { mouseNavDirection } from "./lib/back-trail";
	import { OVERLAY_SELECTOR } from "./lib/keys";
	import { fadeIn, fadeOut } from "./lib/motion";
	import Icon from "./components/ui/Icon.svelte";
	import Spinner from "./components/ui/Spinner.svelte";
	import Sidebar from "./components/shell/Sidebar.svelte";
	import Rail from "./components/shell/Rail.svelte";
	import { drag, dropTarget } from "./lib/dnd.svelte";
	import { SidebarResizeController } from "./lib/shell/sidebar-resize.svelte";
	import { DrawerSwipeController } from "./lib/shell/drawer-swipe.svelte";
	import { createExtensionHostAdapter } from "./lib/extensions/adapter";
	import {
		cancelChord,
		endExtensionHold,
		notePress,
		onMouseNavAuxClick,
		onMouseNavDown,
		onMouseNavUp,
		onShortcut,
		onShortcutCapture,
		onShortcutUp,
		onShortcutUpCapture,
		recordSessionVisit,
		resetKeyboard,
		stepSessionHistory,
	} from "./lib/actions";
	import { navChain } from "./lib/nav-focus";
	import Header from "./components/shell/Header.svelte";
	import Pane from "./components/shell/Pane.svelte";
	import GroupView from "./components/shell/GroupView.svelte";
	import TabBar from "./components/shell/TabBar.svelte";
	import ConversationDialogs from "./components/shell/ConversationDialogs.svelte";
	import Toasts from "./components/shell/Toasts.svelte";
	import LimitWatch from "./components/limits/LimitWatch.svelte";
	import Lazy, { preload } from "./components/ui/Lazy.svelte";
	import ReleaseNotes from "./components/shell/ReleaseNotes.svelte";
	import UpdateBanner from "./components/shell/UpdateBanner.svelte";
	import VersionNotice from "./components/shell/VersionNotice.svelte";
	import ChordStrip from "./components/shell/ChordStrip.svelte";
	import { updater } from "./lib/updater.svelte";
	import ExtensionPanels from "./components/extensions/ExtensionPanels.svelte";
	import ExtensionDock from "./components/extensions/ExtensionDock.svelte";
	import WorkspaceFileTree from "./components/workspace/WorkspaceFileTree.svelte";
	import SplitHint from "./components/shell/SplitHint.svelte";
	import { zoneAt, type Zone } from "./lib/layout";
	import { WORKSPACE_DIR_MIME, WORKSPACE_FILE_MIME, workspaceDrop } from "./lib/workspace-edits";
	import { workspaceViewer } from "./lib/workspace-viewer.svelte";
	import { isScheduledDir, workDir } from "./lib/nav";
	import ExtensionFloating from "./components/extensions/ExtensionFloating.svelte";
	import ConfirmDialog from "./components/ui/ConfirmDialog.svelte";
	import CloseConfirm from "./components/shell/CloseConfirm.svelte";
	import ForkConfirm from "./components/shell/ForkConfirm.svelte";
	import SessionCloseConfirm from "./components/shell/SessionCloseConfirm.svelte";
	import { guardWindowClose } from "./lib/window-close";
	import { createTrayStatus, setTrayVisible } from "./lib/tray";
	import { createAttention } from "./lib/attention";
	import { summarize, URGENCY, type Activity } from "./lib/activity";
	import ExtensionApproval from "./components/extensions/ExtensionApproval.svelte";
	import ExtensionDialog from "./components/extensions/ExtensionDialog.svelte";
	import { app, SIDEBAR_W } from "./lib/store.svelte";
	import { armSound } from "./lib/sound";
	import { extensions } from "./lib/extensions/host.svelte";
	import { voice } from "./lib/voice.svelte";
	import { viewport } from "./lib/viewport.svelte";
	import { notifications } from "./lib/notifications";
	import { FOREGROUND_CHANGE } from "./lib/store/wake";
	import { nativePushAdapter } from "./lib/native-push";
	import { t } from "./lib/i18n";
	import { needsCliChatUpdate } from "./lib/agent-family";
	import { isTauri } from "./lib/tauri";
	import { notificationPlatform } from "./lib/notifications";
	import { listenForPairingLinks } from "./lib/pairing-intake";

	// Load the transcript of every session on screen (all panes of the open group on a wide screen), drop the rest.
	$effect(() => {
		const ids = app.visibleIds.filter(id => !needsCliChatUpdate(app.session(id)));
		untrack(() => { app.syncChats(ids); });
	});
	let notesOpen = $state(false);
	const mobile = ["android", "ios"].includes(notificationPlatform());
	const group = $derived(viewport.narrow ? undefined : app.activeGroup);

	// Dialogs and settings panels load on first open, keeping them (and ModelConnections, Extensions, Backup…) out of the start-up chunk.
	const load = {
		noServer: () => import("./components/shell/NoServer.svelte"),
		settings: () => import("./components/settings/Settings.svelte"),
		tabOverview: () => import("./components/shell/TabOverview.svelte"),
		graph: () => import("./components/graph/GraphView.svelte"),
		workspaceFile: () => import("./components/workspace/WorkspaceFilePane.svelte"),
		dirPicker: () => import("./components/server/DirPicker.svelte"),
		serverForm: () => import("./components/server/ServerForm.svelte"),
		linkCard: () => import("./components/chat/LinkCard.svelte"),
		sessions: () => import("./components/agent/SessionsDialog.svelte"),
	};

	// "작업 완료" on what is on screen is read as soon as the user comes back to the window or clicks on it (blank space included).
	onMount(() => {
		const seen = () => app.markSeen();
		const resume = () => {
			if (document.visibilityState !== "visible") return;
			seen();
			updater.resumeOffer();
		};
		window.addEventListener("pointerdown", seen, true);
		window.addEventListener(FOREGROUND_CHANGE, resume);
		window.addEventListener("focus", resume);
		document.addEventListener("visibilitychange", resume);
		return () => {
			window.removeEventListener("pointerdown", seen, true);
			window.removeEventListener(FOREGROUND_CHANGE, resume);
			window.removeEventListener("focus", resume);
			document.removeEventListener("visibilitychange", resume);
		};
	});

	let mainEl: HTMLElement | undefined = $state();
	let narrowMain = $state(false);
	let overlayHeight = $state(0);
	$effect(() => {
		const el = mainEl;
		if (!el) return;
		const sync = () => {
			const w = el.clientWidth;
			const next = w > 0 && w <= 960; // the tabs share the header's row: below this the file tools move into the file pane
			// Reading narrowMain here would subscribe the effect to its own measurement and
			// recreate the observer during delivery at every breakpoint crossing.
			narrowMain = next;
		};
		sync();
		if (typeof ResizeObserver !== "function") return;
		const ro = new ResizeObserver(sync);
		ro.observe(el);
		return () => ro.disconnect();
	});
	// Close the chat quick-look modal automatically if its session is deleted remotely (closing flips it to read-only).
	$effect(() => {
		const peek = app.chatPeek;
		if (peek && !app.sessionAny(peek.session, peek.server)) app.closeChatPeek();
	});
	// The server decides "is somebody looking at this session" from the last report, so switching panes/sessions is reported at once
	// instead of at the next 10 s beat (a run finishing in between would otherwise be judged against the old session).
	$effect(() => {
		const id = app.readableId;
		// A mobile foreground report cannot acknowledge a future finish. Confirm new marks only
		// after the selected transcript is ready and uncovered, including on resume or reconnect.
		if (id) { void app.unread[id]; void app.failed[id]; }
		untrack(() => { app.markSeen(); void notifications.heartbeat(); });
	});

	$effect(() => { observeDraftServers(app.servers); });
	onMount(() => listenForGraph((server, session, action) => {
		if (!server || !session || !app.links[server]?.loaded) return false;
		if (action === "settings" || action === "close") return manageSession(server, session, action);
		const target = app.sessionAny(session, server);
		if (!target || (action === "dock" && target.closed)) return false;
		app.dismissOverlaysForNavigation();
		workspaceViewer.deactivateFile();
		app.graphFrom = null;
		app.graphOpen = false;
		if (action === "peek") app.openMention({ kind: "session", id: session, server }, { direct: false });
		else void app.openAnyOn(server, session);
		return true;
	}));
	onMount(() => guardWindowClose(() => app.requestClose()));
	$effect(() => void setTrayVisible(app.prefs.tray));
	// Focus that would fall to <body> when what held it goes away (a menu, a rename field, the folding sidebar) goes back
	// to where it was before, else to the open pane's input (lib/focus-rescue). Not on touch: that would pop the keyboard.
	onMount(() =>
		installFocusRescue(
			document,
			() => paneInput(app.liveChatPeekId ?? app.activeId),
			() => !isTouch(),
		)
	);
	// Cold markdown code is what the first reply stalls on (lib/markdown.ts): warm it once the first paint is done.
	onMount(() => {
		const run = () => {
			warmMarkdown();
			// Settings is the dialog people open most: fetched on the first click, its sheet arrived ~0.6s late on a phone.
			// Don't spend the idle window fetching optional panels on a metered or very slow connection.
			const net = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
			if (!net?.saveData && net?.effectiveType !== "slow-2g" && net?.effectiveType !== "2g") {
				void preload(load.settings).catch(() => {});
			}
		};
		const win = window as {
			requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number;
			cancelIdleCallback?: (id: number) => void;
		};
		if (win.requestIdleCallback) {
			const id = win.requestIdleCallback(run, { timeout: 2000 });
			return () => win.cancelIdleCallback?.(id);
		}
		const id = setTimeout(run, 500);
		return () => clearTimeout(id);
	});
	// Taskbar / dock: count of sessions waiting for the user (asking, failed, finished unread). Tray: the most urgent state.
	const setAttention = createAttention();
	const setTray = createTrayStatus();
	$effect(() => {
		if (!isTauri() || mobile) return;
		// every connected server, not only the one in view
		const total: Record<Activity, number> = { asking: 0, failed: 0, done: 0, working: 0, idle: 0 };
		for (const l of Object.values(app.links)) {
			const n = summarize(l.data, l.data.sessions);
			for (const s of URGENCY) total[s] += n[s];
		}
		setAttention(total.asking + total.failed + total.done);
		setTray(total);
	});

	// Back button / swipe: close the top modal, else the phone drawer (left sessions or right files), before leaving the app.
	$effect(() => {
		if (!viewport.narrow || !app.sidebar.open) return;
		return backLayer({ onclose: () => (app.sidebar.open = false) });
	});
	$effect(() => {
		if (!viewport.narrow || !app.filesOpen) return;
		return backLayer({ onclose: () => (app.filesOpen = false) });
	});
	// Avoid stacking the left sidebar drawer and right file drawer on narrow viewports, regardless of which opened last.
	let prevSidebarOpen = false;
	let prevFilesOpen = false;
	$effect(() => {
		const left = app.sidebar.open;
		const right = app.filesOpen;
		if (viewport.narrow && left && right) {
			if (!prevSidebarOpen) app.filesOpen = false;
			else if (!prevFilesOpen) app.sidebar.open = false;
			else app.filesOpen = false;
		}
		prevSidebarOpen = app.sidebar.open;
		prevFilesOpen = app.filesOpen;
	});
	// Esc closes the open drawer too (the scrim says so), unless something inside used the key first: a search field
	// clearing itself, a rename field cancelling, a menu or dialog closing. Focus goes back to the menu button.
	$effect(() => {
		if (!viewport.narrow || !app.sidebar.open) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || e.keyCode === 229 || document.querySelector(OVERLAY_SELECTOR)) return;
			e.preventDefault();
			const inside = sideEl?.contains(document.activeElement);
			app.sidebar.open = false;
			if (inside) document.querySelector<HTMLElement>("[data-part=header] .menu")?.focus({ preventScroll: true });
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	});
	// Back closes the graph view too, landing on the chat it was opened from.
	$effect(() => {
		if (!(mobile || viewport.narrow) || !app.graphOpen) return;
		return backLayer({ onclose: () => app.toggleGraph(false) });
	});
	// Back leaves a file that covers the chat, landing on the chat.
	const fileCovers = $derived(!!workspaceViewer.activeFile);
	$effect(() => {
		if (!(mobile || viewport.narrow) || !fileCovers) return;
		return backLayer({ onclose: () => workspaceViewer.deactivateFile() });
	});
	// From one file to the next: Back returns to the file before, then to the chat.
	const fileOpen = (path: string) => workspaceViewer.openFiles.includes(path);
	backTrail({
		place: () => (mobile || viewport.narrow ? workspaceViewer.activeFile : null),
		key: (path) => path,
		restore: (path) => void workspaceViewer.activateFile(path),
		usable: fileOpen,
		up: (from) => !fileOpen(from),
	});
	// Record visited conversations across all platforms (phone back button, mouse Back/Forward buttons, and shortcuts).
	// The graph and its quick look are not pages: what they open while up is not remembered.
	$effect(() => {
		if (!app.serverId || app.graphOpen) return;
		recordSessionVisit(app.serverId, app.activeId);
	});
	onMount(() => {
		if (!mobile) return;
		let off: (() => void) | undefined;
		let gone = false;
		// plugin-process is desktop only; the app module's exit() finishes the Android activity (core:app:allow-exit).
		void import("@tauri-apps/api/app").then(async ({ onBackButtonPress, exit }) => {
			const l = await onBackButtonPress(async () => {
				if (handleBack() || stepSessionHistory("back")) return;
				await exit(0);
			});
			if (gone) void l.unregister();
			else off = () => void l.unregister();
		}).catch(() => {});
		return () => {
			gone = true;
			off?.();
		};
	});

	// Voice input: read this server's settings, and keep them in step when the open server changes, reconnects/upgrades,
	// or another device saves them (the connection test is kept on the server, so a test on the phone shows the microphone here too).
	$effect(() => {
		const api = app.api;
		const serverId = app.serverId;
		const online = app.net === "online";
		void app.serverVersions?.version;
		void app.voiceTick;
		if (serverId && (online || !untrack(() => voice.loaded))) void voice.load(api, serverId);
	});

	let panes: HTMLDivElement | undefined = $state();
	let fileZone = $state<Zone | null>(null);
	function fileDrag(e: DragEvent) {
		fileZone = null;
		const data = e.dataTransfer;
		if (!data) return;
		const workspace = data.types.includes(WORKSPACE_FILE_MIME);
		if (!workspace && !data.types.includes("Files")) return;
		// Never navigate to a local file or paste the tree's text/plain fallback on a missed drop.
		e.preventDefault();
		if (e.type === "dragover" && e.target instanceof Element && panes?.contains(e.target)) data.dropEffect = "none";
		if (!workspace || data.types.includes(WORKSPACE_DIR_MIME) || !workspaceViewer.sessionId ||
			app.net !== "online" || workspaceViewer.paneControl?.editing || app.graphOpen || !panes || !(e.target instanceof Element) ||
			!panes.contains(e.target) || e.target.closest('[data-part="composer.box"]')) return;
		const r = panes.getBoundingClientRect();
		const x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height;
		const edge = r.width < 600 ? (y < 0.5 ? "top" : "bottom") : zoneAt(x, y);
		if (e.type === "dragover") {
			data.dropEffect = "copy";
			fileZone = edge;
		} else {
			const item = workspaceDrop(data.getData(WORKSPACE_FILE_MIME));
			if (item && !item.dir) void workspaceViewer.openFile(item.path, undefined, edge);
		}
	}

	// Keep the read-only workspace file viewer bound to the active working directory.
	let lastActivePaneId: string | null = null;
	$effect(() => {
		const id = app.activeId;
		if (lastActivePaneId !== null && id !== lastActivePaneId &&
			!(workspaceViewer.splitEdge && group?.id && app.groupOf(lastActivePaneId)?.id === group.id)) {
			workspaceViewer.deactivateFile();
		}
		lastActivePaneId = id;
	});

	// Only primitive binding values drive disk reads. A title change replaces the session object,
	// and bind() reads the transcript to compute recent edits (tracked separately below).
	const targetDir = $derived.by(() => {
		if (app.current) return workDir(app.current);
		const tab = app.tabDir;
		return app.terminal(app.activeId)?.cwd ?? (tab && !isScheduledDir(tab.path) ? tab.path : "");
	});
	const workspaceSessionId = $derived(app.current?.id ?? (targetDir ? app.sessions.find((x) => workDir(x) === targetDir)?.id : null) ?? null);
	let lastRepoSyncKey = "";
	$effect(() => {
		const api = app.api;
		const sid = workspaceSessionId;
		const dir = targetDir;
		const online = app.net === "online";
		const visible = app.filesOpen && !app.graphOpen;
		untrack(() => {
			workspaceViewer.bind(api, sid, dir, (id) => app.chatOf(id), {
				initialRepo: dir ? app.link?.repos[dir] ?? null : null,
				refreshRepo: path => app.link?.refreshRepos([path]),
				getSessionDir: (id) => {
					const found = app.session(id);
					return found ? workDir(found) : null;
				},
				onMeta: (meta) => {
					const link = app.link;
					if (!link || !meta.workDir) return;
					const known = link.repos[meta.workDir];
					const knownIsRepo = Boolean(known);
					const knownBranch = known?.branch ?? null;
					if (!(meta.workDir in link.repos) || knownIsRepo !== meta.isRepo || knownBranch !== meta.branch) {
						// Dedupe repeated discrepancies (e.g. home-dir dotfiles repos omitted by repoOf(), or servers without a git binary).
						const syncKey = `${link.id}\0${meta.workDir}\0${meta.isRepo}\0${meta.branch ?? ""}`;
						if (syncKey === lastRepoSyncKey) return;
						lastRepoSyncKey = syncKey;
						link.refreshRepos([meta.workDir]);
					} else {
						lastRepoSyncKey = "";
					}
				},
			});
			void workspaceViewer.followTree(visible, online);
		});
	});

	// Keep recent/pending edits in sync whenever the active session's transcript or tool states change.
	$effect(() => {
		const sid = workspaceViewer.sessionId;
		const chat = sid ? app.chatOf(sid) : null;
		if (!chat) return;
		void chat.items;
		void chat.tools;
		const running = chat.running;
		untrack(() => {
			if (running) workspaceViewer.scheduleSyncRecentChanges();
			else workspaceViewer.syncRecentChanges();
		});
	});

	onMount(() => {
		armSound(() => app.prefs.soundOn);
		const stopApp = app.init();
		let stopLinks = () => {};
		let gone = false;
		void listenForPairingLinks(link => app.connectByLink(link)).then(stop => { if (gone) stop(); else stopLinks = stop; });
		updater.desktopTarget = () => app.desktopUpdateTarget;
		updater.connection = () => ({ api: app.api, serverId: app.serverId });
		// A few seconds after launch, so the check never competes with connecting to the server.
		const updateTimer = setTimeout(() => updater.autoCheck(), 5000);
		notifications.init(() => app.visibleIds, (sid, api) => {
			app.dismissOverlaysForNavigation();
			return app.openFromNotification(sid, api ? app.serverIdOfApi(api) : null);
		}, nativePushAdapter(), () => app.readableId, () => app.markSeen());
		// Voice input: the microphone's own availability (secure context, MediaRecorder) is fixed for this window.
		voice.probe();
		extensions.init(createExtensionHostAdapter());
		return () => { gone = true; stopLinks(); clearTimeout(updateTimer); extensions.stop(); notifications.stop(); stopApp(); };
	});

	// Drag the sidebar edge to resize it (desktop).
	const sidebarResize = new SidebarResizeController(app.sidebar);
	$effect(() => () => sidebarResize.cancel());
	// Freeze the inherited `--sidebar-w` custom property while dragging and drive `.side`'s own `width` directly
	// so every pointer frame does not cascade custom-property style recalculation across the entire sidebar tree.
	let frozenSidebarW: number | null = untrack(() => app.sidebar.width);
	const cssSidebarW = $derived.by(() => {
		if (!sidebarResize.resizing) {
			frozenSidebarW = app.sidebar.width;
			return app.sidebar.width;
		}
		return frozenSidebarW;
	});
	// the reconnect link gives feedback: the net stays "offline" while a retry runs, so without this a tap looks like nothing happened
	let retrying = $state(false);
	async function retryNow() {
		if (retrying) return;
		retrying = true;
		try {
			await Promise.all([app.syncAll(), new Promise((r) => setTimeout(r, 800))]); // hold at least 800ms so a fast failure is still visible
		} finally {
			retrying = false;
		}
	}

	// Phone drawer: a session carried out of it and let go on the dimmed page joins what is being viewed (its group, or a new one).
	let scrimOver = $state(false);
	const catchable = (id: string) => {
		const cur = app.activeId;
		return (
			!!cur &&
			cur !== id &&
			!app.groups.some((g) => g.id === id) &&
			!app.session(id)?.scheduled &&
			!app.session(cur)?.scheduled &&
			(!app.groupOf(id) || app.groupOf(id)?.id !== app.groupOf(cur)?.id)
		);
	};
	const canCatch = $derived(app.sidebar.open && !!drag.id && catchable(drag.id));
	const scrimDrop = {
		accepts: catchable,
		hover: (pt: unknown) => (scrimOver = !!pt),
		drop: (id: string) => {
			scrimOver = false;
			const cur = app.activeId;
			if (!cur) return;
			app.sidebar.open = false;
			const g = app.groupOf(cur);
			const link = app.link;
			if (g) void app.addToGroup(id, g.id).then(() => { if (app.link === link) void app.openSession(id); });
			else void app.groupWith(id, cur);
		},
	};

	// Swipe sideways anywhere to drag either drawer open / shut (touch only, narrow screens only).
	// Left -> right opens sessions; right -> left opens workspace files.
	let sideEl: HTMLElement | undefined = $state();
	let filesEl: HTMLElement | undefined = $state();
	const drawerSwipe = new DrawerSwipeController({
		isNarrow: () => viewport.narrow,
		setDragging: active => { app.drawerDragging = active; },
		isOpen: (side) => (side === "left" ? app.sidebar.open : app.filesOpen),
		setOpen: (side, open) => {
			if (side === "left") {
				app.sidebar.open = open;
				if (open && viewport.narrow) app.filesOpen = false;
			} else {
				app.filesOpen = open;
				if (open && viewport.narrow) app.sidebar.open = false;
			}
		},
		canOpen: (side) => (side === "left" ? true : !app.graphOpen && Boolean(workspaceViewer.sessionId)),
		isBlocked: () => typeof document !== "undefined" && Boolean(document.querySelector('[data-part="dock"].narrow')),
		isDraggingItem: () => !!drag.id,
		// Gesture distances use clientX (viewport px), not offsetWidth (layout px under CSS zoom).
		getDrawerWidth: (side) => (side === "left" ? sideEl : filesEl)?.getBoundingClientRect().width || 320,
	});
	// Going to the background can swallow touchend/pointercancel: drop a half-done swipe or carried session so the
	// next gesture starts clean (a stale `drag.id` makes every touchMove cancel the swipe).
	function settleOnHide() {
		if (!document.hidden) return;
		endExtensionHold("hidden"); // the keyup of a held extension shortcut will not arrive while the page is hidden
		drawerSwipe.cancel();
		if (drag.id) drag.end(false);
	}
</script>

<svelte:head>
	<title>pipaya</title>
</svelte:head>

<svelte:document onvisibilitychange={settleOnHide} />

<svelte:window
	ondragovercapture={fileDrag}
	ondropcapture={fileDrag}
	ondragend={() => (fileZone = null)}
	ondragleave={(e) => {
		if (!(e.relatedTarget instanceof Node && panes?.contains(e.relatedTarget))) fileZone = null;
	}}
	ontouchstart={drawerSwipe.start}
	ontouchmove={drawerSwipe.move}
	ontouchend={drawerSwipe.end}
	ontouchcancel={drawerSwipe.cancel}
	onscrollcapture={drawerSwipe.noteScroll}
	onpagehide={() => (endExtensionHold("hidden"), settleOnHide())}
	onfocusincapture={noteFileFocus}
	onkeydowncapture={onShortcutCapture}
	onkeydown={onShortcut}
	onkeyup={onShortcutUp}
	onkeyupcapture={onShortcutUpCapture}
	oninputcapture={() => navChain.clear()}
	oncompositionstartcapture={() => navChain.clear()}
	onmousedowncapture={onMouseNavDown}
	onmouseupcapture={onMouseNavUp}
	onauxclickcapture={onMouseNavAuxClick}
	onpointerdowncapture={(e) => {
		if (mouseNavDirection(e.button)) {
			// Keep mouse Back/Forward buttons from focusing panes or starting drags while still letting mousedown fire.
			cancelChord();
			e.stopPropagation();
			return;
		}
		// dragging / swiping the chord strip's options must not close it or clobber the F2 rename target
		if (e.target instanceof Element && e.target.closest('[data-part="chord-strip"]')) return;
		noteFileFocus(e);
		notePress(e);
		cancelChord();
	}}
	onwheelcapture={(e) => {
		// Scrolling a settings pane or form over a focused <input type="number"> must scroll the page, not mutate the value.
		const active = document.activeElement;
		if (active instanceof HTMLInputElement && active.type === "number" && (e.target === active || (e.target instanceof Node && active.contains(e.target)))) {
			active.blur();
		}
	}}
	onblur={resetKeyboard}
/>

<!-- The connection strip: in the column above the stage, or (the graph view covers that) first in the stage's overlay under the graph's header -->
{#snippet netBanner()}
	{#if app.net !== "online" && app.net !== "incompatible"}
		<div class="banner" role="status" aria-live="polite" class:bad={app.net === "offline" || app.net === "unauthorized"} in:fadeIn out:fadeOut>
			{#if app.net === "connecting"}
				<Spinner size={12} /> {t("연결하는 중…")}
			{:else if app.net === "unauthorized"}
				<Icon name="key" /> {t("서버가 토큰을 거부했습니다.")}
				<button class="link" onclick={() => app.openSettings("servers", app.serverId)}>{t("토큰 수정")}</button>
			{:else}
				{#if retrying}
					<Spinner size={12} /> {t("서버에 다시 연결하는 중…")}
				{:else}
					<Icon name="wifi-off" /> {t("연결이 끊겼습니다. 자동으로 다시 시도합니다.")}
					<button class="link" onclick={retryNow}>{t("지금 시도")}</button>
				{/if}
			{/if}
		</div>
	{/if}
{/snippet}
{#snippet launcher()}<ExtensionPanels />{/snippet}

{#if app.servers.length === 0}
	<!-- The desktop app starts its own server, so it never shows a start screen: wait for it. Only a phone (or a build without the bundled server) needs to ask. -->
	{#if app.localChecked || !isTauri() || mobile}
		<div class="extension-launcher fixed">{@render launcher()}</div>
		<Lazy load={load.noServer} whole />
	{/if}
{:else}
	<div class="app" class:has-tabbar={Boolean(app.serverId && app.net !== "idle")} data-part="app">
		<!-- A closed drawer is only slid off screen: `inert` keeps Tab and screen readers out of it too (they walked 14 hidden
		     controls before reaching the page). Not while a swipe is pulling it in, so it answers the moment it shows. -->
		<div class="side" inert={viewport.narrow && !app.sidebar.open && drawerSwipe.leftSwipe === null} bind:this={sideEl} class:dragging={drawerSwipe.leftSwipe !== null} style:translate={drawerSwipe.leftSwipe !== null ? `${(drawerSwipe.leftSwipe / drawerSwipe.drawerW - 1) * 100}% 0` : undefined} class:open={app.sidebar.open} class:collapsed={app.sidebar.collapsed} class:resizing={sidebarResize.resizing} class:folding={sidebarResize.resizing && sidebarResize.foldingPreview} style:--sidebar-w={cssSidebarW === null ? undefined : `${cssSidebarW}px`} style:width={sidebarResize.resizing && !app.sidebar.collapsed ? `${app.sidebar.shownWidth()}px` : undefined}>
			<div class="full"><Guard name="sidebar" shape="side"><Sidebar /></Guard></div>
			<div class="rail-slot"><Guard name="rail" shape="rail"><Rail /></Guard></div>
			<!-- A window splitter (WAI-ARIA): stays mounted in both open and rail states so dragging or clicking the edge folds and unfolds. -->
			<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
			<div
				class="grip"
				role="separator"
				aria-orientation="vertical"
				aria-label={t("사이드바 너비 조절")}
				aria-valuemin={SIDEBAR_W.min}
				aria-valuemax={SIDEBAR_W.max}
				aria-valuenow={app.sidebar.collapsed ? 0 : (app.sidebar.width ?? app.sidebar.shownWidth())}
				tabindex="0"
				data-tip={app.sidebar.collapsed ? t("끌어서 펼치기 · 클릭으로 펼치기") : t("끌어서 너비 조절 · 밀어넣어 접기 · 클릭으로 접기/펼치기")}
				onpointerdown={sidebarResize.down}
				onpointermove={sidebarResize.move}
				onpointerup={sidebarResize.up}
				onpointercancel={sidebarResize.up}
				onkeydown={sidebarResize.key}
			></div>
		</div>
		<!-- Tapping the scrim closes the drawer; with a keyboard the drawer closes with Esc (the app shortcut layer). -->
		<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
		<div class="scrim" class:show={app.sidebar.open} class:dragging={drawerSwipe.leftSwipe !== null} class:catch={canCatch} class:over={scrimOver} style:opacity={drawerSwipe.leftSwipe !== null ? drawerSwipe.leftSwipe / drawerSwipe.drawerW : undefined} onclick={() => (app.sidebar.open = false)} use:dropTarget={scrimDrop}>
			{#if canCatch}<span class="catch-hint">{t("지금 보는 대화에 합치기")}</span>{/if}
		</div>

		<main bind:this={mainEl} class:narrow-main={narrowMain}>
			{#if app.graphOpen}
				<!-- the graph view covers the conversation area (header and tabs too); the chat behind keeps its state -->
				<div class="graph-slot" style:--graph-overlay-h="{overlayHeight}px"><Lazy load={load.graph} inline ondismiss={() => app.toggleGraph(false)} /></div>
			{/if}
			<!-- one row on wider screens: the tabs sit in the header itself; a phone keeps them on a row of their own -->
			{#snippet strip()}<Guard name="tabs" shape="tabs"><TabBar /></Guard>{/snippet}
			<Guard name="header" shape="header"><Header {strip} /></Guard>
			{#if viewport.phone}{@render strip()}{/if}

			{#if !app.graphOpen}{@render netBanner()}{/if}

			<!-- under the graph view the stage lets go of its column, so the overlay hangs from main, under the graph's own header -->
			<div class="stage" class:under-graph={app.graphOpen}>
				<!-- One column for everything pinned to the top of the stage: notices first, the extension button below them, so they never overlap -->
				<div class="overlay" bind:offsetHeight={overlayHeight}>
					{#if app.graphOpen}{@render netBanner()}{/if}
					<VersionNotice />
					<div class="extension-launcher">{@render launcher()}</div>
				</div>
				<!-- hidden, not unmounted, under the graph: a narrow screen's dock (--z-dock) would cover the graph; its panel keeps its state -->
				<div class="work" class:hidden={app.graphOpen}>
					<div class="panes" bind:this={panes} data-edge={workspaceViewer.splitEdge}>
						{#if !app.graphOpen}
							{#if !workspaceViewer.activeFile}
								<div class="conversation">
									{#if group}
										<GroupView {group} />
									{:else}
										<Pane id={app.activeId} />
									{/if}
								</div>
							{/if}
							{#if workspaceViewer.activeFile || workspaceViewer.splitEdge}
								<Lazy load={load.workspaceFile} inline ondismiss={() => workspaceViewer.deactivateFile()} />
							{/if}
							{#if fileZone}<SplitHint zone={fileZone} />{/if}
						{/if}
					</div>
					<ExtensionDock />
				</div>
			</div>
		</main>

		<!-- Right workspace sidebar: full-height sibling of <main> just like the left sidebar (collapses to a slim rail on desktop, slide-over drawer on mobile) -->
		{#if !app.graphOpen && workspaceViewer.sessionId}
			<!-- narrow: a drawer over the page, so its failure must not take a column of the chat; it is a toast when opened -->
			<Guard name="files" shape={viewport.narrow ? "toast" : app.filesOpen ? "side" : "rail"} end hidden={viewport.narrow && !app.filesOpen} onclose={viewport.narrow ? () => (app.filesOpen = false) : undefined}><WorkspaceFileTree open={app.filesOpen} bind:drawerEl={filesEl} swipe={drawerSwipe.rightSwipe} drawerWidth={drawerSwipe.drawerW} /></Guard>
		{/if}

	</div>
{/if}

{#if app.settingsOpen}<Lazy load={load.settings} ondismiss={() => (app.settingsOpen = false)} />{/if}
{#if app.sessionsDialog}<Lazy load={load.sessions} serverId={app.sessionsDialog} ondismiss={() => (app.sessionsDialog = null)} />{/if}
{#if app.tabOverview && app.serverId}
	{#key app.serverId}<Lazy load={load.tabOverview} onclose={() => (app.tabOverview = false)} />{/key}
{/if}
<ConversationDialogs />

{#if app.dirPicker}
	<Lazy load={load.dirPicker} onclose={() => (app.dirPicker = false)} />
{/if}

{#if app.customDirPicker}
	{@const pick = app.customDirPicker}
	{#key pick}
		<Lazy
			load={load.dirPicker}
			mode="pick"
			serverId={pick.serverId}
			title={pick.title}
			initialPath={pick.initialPath}
			confirmLabel={pick.confirmLabel}
			resetLabel={pick.resetLabel}
			onpick={pick.onpick}
			onreset={pick.onreset}
			onback={pick.onback}
			onclose={() => (app.customDirPicker = null)}
		/>
	{/key}
{/if}

{#if app.serverForm}
	{#key app.serverForm}<Lazy load={load.serverForm} target={app.serverForm} ondismiss={() => (app.serverForm = null)} />{/key}
{/if}

{#if app.linking}<Lazy load={load.linkCard} ondismiss={() => app.closeLinking()} />{/if}
<Toasts />
<LimitWatch />
<ReleaseNotes bind:open={notesOpen} />
{#if !notesOpen}<UpdateBanner />{/if}
<ChordStrip />
<ExtensionMount slot="app.overlay" />
{#if app.servers.length}<ExtensionFloating />{/if}
<ExtensionApproval />
<ExtensionDialog />
{#if app.ui.forkConfirm}
	{#key app.ui.forkConfirm.apply}<ForkConfirm fork={app.ui.forkConfirm} />{/key}
{/if}
{#if app.ui.homeChange}
	{@const change = app.ui.homeChange}
	{@const cancel = () => (app.ui.homeChange = null)}
	<ConfirmDialog
		id="change-home"
		icon="folder"
		title={t("‘{title}’의 대화 홈을 변경할까요?", { title: change.title })}
		description={t("파일은 옮기지 않습니다. 다음 대화와 예약 작업은 새 홈의 지침과 설정을 사용합니다.")}
		actions={[
			{ label: t("대화 홈 변경"), variant: "primary", onclick: () => { change.apply(); cancel(); } },
			{ label: t("취소"), variant: "ghost", onclick: cancel },
		]}
		oncancel={cancel}
	>
		<span class="home-paths mono"><bdi>{change.cwd}</bdi> → <bdi>{change.activeDir}</bdi></span>
	</ConfirmDialog>
{/if}
<SessionCloseConfirm />
<CloseConfirm />

<style>
	.home-paths { max-width: 100%; overflow-wrap: anywhere; font-size: var(--fs-xs); }
	.overlay {
		position: absolute;
		z-index: var(--z-popover);
		top: 0;
		left: 0;
		right: 0;
		display: flex;
		flex-direction: column;
		/* only the things inside catch taps; the transcript underneath stays scrollable */
		pointer-events: none;
	}
	.extension-launcher {
		align-self: flex-end;
		margin: 16px 16px 0 0;
		pointer-events: auto;
	}
	.extension-launcher:not(:has(> *)) {
		display: none;
	}
	/* no server yet: there is no stage, so it floats as before */
	.extension-launcher.fixed {
		position: fixed;
		right: 0;
		top: calc(64px + var(--sat));
		z-index: var(--z-popover);
	}
	.app {
		display: flex;
		height: 100%;
		height: var(--dvh);
		/* A hidden scroll container can still pan when Chromium pages the editor caret. */
		overflow: clip;
	}
	.side {
		flex: none;
		width: clamp(220px, var(--sidebar-w), 560px); /* SIDEBAR_W: a theme's --sidebar-w (200-480) stays in the range the grip allows */
		height: 100%;
	}
	main {
		flex: 1;
		min-width: 0;
		display: flex;
		flex-direction: column;
		height: 100%;
		position: relative;
		padding-right: var(--sar);
	}
	.stage {
		flex: 1;
		min-height: 0;
		display: flex;
		flex-direction: column;
		position: relative;
	}
	.graph-slot {
		position: absolute;
		inset: 0;
		z-index: 11; /* over the header (10) and the panes; under every popover and dialog (they use the --z tokens) */
		padding-top: var(--sat);
		display: flex;
		flex-direction: column;
		background: var(--bg);
	}
	.stage.under-graph {
		position: static;
	}
	.stage.under-graph .overlay {
		padding-right: var(--sar);
		top: calc(45px + var(--sat)); /* the graph view's header: 44px + its 1px hairline, under the safe area (GraphView .head) */
	}
	/* the connection strip in the overlay column: it takes taps like the strips below it */
	.overlay .banner {
		pointer-events: auto;
	}
	.work.hidden {
		visibility: hidden;
	}
	/* the conversation area and the extension dock beside it */
	.work {
		flex: 1;
		min-height: 0;
		display: flex;
		position: relative;
	}
	.panes[data-edge] {
		gap: 1px; /* hairline divider */
		background: var(--border);
	}
	.panes[data-edge="left"] { flex-direction: row-reverse; }
	.panes[data-edge="right"] { flex-direction: row; }
	.panes[data-edge="top"] { flex-direction: column-reverse; }
	.conversation {
		flex: 1;
		min-height: 0;
		min-width: 0;
		display: flex;
		flex-direction: column;
		background: var(--bg);
	}
	.panes {
		flex: 1;
		min-width: 0;
		display: flex;
		flex-direction: column;
		position: relative;
	}
	.scrim {
		display: none;
	}
	/* a connection strip: the same box, tint and hairline as the toast strip (ToastStrip) */
	.banner {
		--tone: var(--text-faint);
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 8px;
		min-height: 44px;
		padding: 4px 16px; /* the same 16px side padding as every other strip (toasts, notices): a wrapped line keeps its distance from the edge */
		font-size: var(--fs-sm);
		line-height: 1.4;
		background: color-mix(in srgb, var(--tone) 16%, var(--bg-elev));
		border-bottom: 1px solid color-mix(in srgb, var(--tone) 25%, var(--border-strong));
		color: var(--text);
		flex: none;
	}
	.banner.bad {
		--tone: var(--warn);
	}
	.banner :global(svg) {
		color: var(--tone);
	}
	.banner :global(svg) {
		width: 16px;
		height: 16px;
		stroke: currentColor;
		fill: none;
		stroke-width: 1.9;
		stroke-linecap: round;
		stroke-linejoin: round;
	}
	/* the reconnect action is an underlined text link in the strip's own colour; tap it to retry right away */
	.banner button.link {
		flex: none;
		padding: 0 4px;
		height: auto;
		min-height: var(--control-h-sm);
		background: none;
		border: 0;
		color: var(--tone); /* the same warning tone as the wifi glyph beside it */
		font-size: inherit;
		font-weight: 600;
		text-decoration: underline;
		text-underline-offset: 3px;
		cursor: pointer;
	}
	@media (hover: hover) {
		.banner button.link:hover {
			color: color-mix(in srgb, var(--tone) 75%, var(--text));
		}
	}
	.banner button:not(.link) {
		height: var(--control-h-sm);
		padding: 0 12px;
		border-radius: var(--radius-control);
		background: var(--bg);
		border: 1px solid var(--border-strong);
		font-weight: 600;
		font-size: var(--fs-xs);
	}

	.grip {
		display: none;
	}
	@media (min-width: 861px) {
		.side {
			position: relative;
			transition:
				width var(--motion-normal) var(--ease),
				visibility 0s;
		}
		.side.resizing {
			transition: none; /* follow the pointer exactly */
		}
		.side.resizing .full > :global(.side) {
			width: 100%; /* track `.side`'s live width directly without cascading `--sidebar-w` through the sidebar tree */
		}
		.grip {
			display: block;
			position: absolute;
			z-index: var(--z-popover);
			top: 0;
			bottom: 0;
			right: -4px; /* centres the 9px hit strip over the 1px right border */
			width: 9px;
			cursor: col-resize;
			touch-action: none;
		}
		.grip::before {
			content: "";
			position: absolute;
			inset-block: 0;
			margin-block: auto;
			left: 3px; /* centres the 4px grabber on the 2px hairline at left: 4px */
			width: 4px;
			height: var(--split-grip-length);
			border-radius: 2px;
			background: var(--accent);
			opacity: 0;
			transition: opacity var(--motion-fast) var(--ease-std);
		}
		.grip::after {
			content: "";
			position: absolute;
			top: 0;
			bottom: 0;
			left: 4px;
			width: 2px;
			background: var(--accent);
			opacity: 0;
			transition: opacity var(--motion-fast) var(--ease-std);
		}
		.grip:hover::after,
		.grip:focus-visible::after,
		.side.resizing .grip::after {
			opacity: 0.55;
		}
		.grip:hover::before,
		.grip:focus-visible::before,
		.side.resizing .grip::before {
			opacity: 0.9;
		}
		.grip:focus-visible {
			outline: none;
		}
		/* dragged below minWidth toward the fold snap point: subtle fade signals an imminent snap */
		.side.folding .full {
			opacity: 0.65;
		}
		/* Folding and unfolding cross-fade the two layers while the wrapper's width animates. Both are pinned to the left
		   edge at their own width, so neither reflows nor slides: the rail used to fill the wrapper and shrink from 288 to
		   56px, carrying its logo and icons from x 144 to 28 (the "wiggle"), and the full list popped in and out at once.
		   The hidden layer is `visibility: hidden` once its fade ends, which keeps it out of the tab order. */
		.side {
			background: var(--bg-side); /* under the cross-fade, so the page does not show through at half opacity */
		}
		.full,
		.rail-slot {
			position: absolute;
			top: 0;
			left: 0;
			height: 100%;
			overflow: hidden;
			transition:
				opacity var(--motion-normal) var(--ease-std),
				visibility 0s;
		}
		.full {
			width: 100%; /* clips the list, which keeps its own --sidebar-w (Sidebar.svelte) */
		}
		.rail-slot {
			width: var(--rail-w);
		}
		.side:not(.collapsed) .rail-slot,
		.side.collapsed .full {
			opacity: 0;
			visibility: hidden;
			pointer-events: none;
			transition:
				opacity var(--motion-fast) var(--ease-std),
				visibility 0s linear var(--motion-fast);
		}
		/* the edge line of the moving wrapper: the layers' own borders sit at their fixed widths and are clipped mid-way */
		.side::after {
			content: "";
			position: absolute;
			top: 0;
			right: 0;
			bottom: 0;
			width: 1px;
			background: var(--border);
			pointer-events: none;
		}
		/* Folded: not gone, but a slim rail of the active sessions' agents */
		.side.collapsed {
			width: var(--rail-w);
		}
	}

	@media (max-width: 860px) {
		.rail-slot {
			display: none;
		}
		.full {
			height: 100%;
		}
		.side {
			position: fixed;
			z-index: var(--z-drawer);
			left: 0;
			top: 0;
			bottom: 0;
			/* At high zoom keep up to 200px for the tree, leaving at least 8px of scrim. */
			width: min(clamp(320px, var(--vw) * 0.8, 400px), max(var(--vw) * 0.9, min(200px, var(--vw) - 8px)));
			translate: -102% 0;
			transition: translate var(--motion-normal) var(--ease);
			box-shadow: none;
		}
		.side.open {
			translate: 0 0;
		}
		.scrim {
			display: block;
			position: fixed;
			inset: 0;
			z-index: var(--z-drawer-scrim);
			background: var(--scrim);
			opacity: 0;
			pointer-events: none;
			transition: opacity var(--motion-normal) var(--ease-std);
		}
		.side.dragging,
		.scrim.dragging {
			transition: none; /* follow the finger exactly */
		}
		.scrim.show {
			opacity: 1;
			pointer-events: auto;
		}
		.scrim.catch {
			display: grid;
			place-items: center;
		}
		.catch-hint {
			padding: 4px 12px;
			border-radius: var(--radius-pill);
			background: var(--bg);
			border: 1px solid var(--border-strong);
			font-size: var(--fs-xs);
			font-weight: 600;
			pointer-events: none;
		}
		.scrim.over {
			background: var(--accent-soft);
			outline: 2px solid var(--accent);
			outline-offset: -2px;
		}
	}
</style>
