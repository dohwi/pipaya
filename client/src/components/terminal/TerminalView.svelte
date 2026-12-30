<script lang="ts">
	import "@xterm/xterm/css/xterm.css";
	import { Terminal, type IBufferRange, type ITheme } from "@xterm/xterm";
	import { FitAddon } from "@xterm/addon-fit";
	import { onMount } from "svelte";
	import { t } from "../../lib/i18n";
	import { app } from "../../lib/store.svelte";
	import { copyText } from "../../lib/clipboard";
	import { fadeIn, fadeOut } from "../../lib/motion";
	import Button from "../ui/Button.svelte";
	import Icon from "../ui/Icon.svelte";
	import Spinner from "../ui/Spinner.svelte";
	import Modal from "../ui/Modal.svelte";
	import DialogBody from "../ui/DialogBody.svelte";
	import DialogFooter from "../ui/DialogFooter.svelte";
	import { cellAt, extend, needsPasteReview, wordAt } from "../../lib/terminal-selection";
	import TerminalKeybar from "./TerminalKeybar.svelte";
	import { viewport } from "../../lib/viewport.svelte";
	import { isTouch } from "../../lib/format";
	import { shouldTakeFocus } from "../../lib/focus-guard";
	import { followUps } from "../../lib/composer/follow-ups.svelte";
	import { navChain } from "../../lib/nav-focus";
	import { voice } from "../../lib/voice.svelte";
	import { applyMods, keySequence, touchLines, type Mods } from "../../lib/terminal-keys";
	import { appTakesKey, clipboardKey, localEcho, terminalEditAction, terminalSocketUrl, windowsPtyOptions, type TerminalInfo } from "../../lib/terminal";
	import { Api } from "../../lib/api";

	/**
	 * The screen of one server terminal. Loaded on demand (xterm.js stays out of the start-up chunk). The shell runs on
	 * the server; this only draws its output and sends keys and the size. Reconnects by itself, and the server replays
	 * what was on screen.
	 */
	let { terminal, focused }: { terminal: TerminalInfo; focused: boolean } = $props();
	const targetId = $derived(terminal.id);
	const pty = $derived(terminal.pty);

	let host: HTMLDivElement | undefined = $state();
	let status = $state<"connecting" | "open" | "offline" | "exited">("connecting");
	let exitCode = $state<number | null>(null);
	/** The connection dropped and is not back yet. Stays on through every retry, so the note does not change its words each time. */
	let lost = $state(false);
	let term: Terminal | undefined;
	let mountedServerId: string | null = $state(null);
	let refitNow: (() => void) | undefined;
	/** Helper-key bar above the soft keyboard: on touch screens and phone-width windows */
	const showBar = $derived(isTouch() || viewport.narrow);
	let mods = $state<Mods>({ ctrl: false, alt: false, shift: false });
	let scrolledUp = $state(false);
	let sendInput: ((data: string) => void) | undefined;
	let toggleKeyboard: (() => void) | undefined;
	let toBottom: (() => void) | undefined;
	const appCursor = () => !!term?.modes.applicationCursorKeysMode;

	// The renderer owns the selection. Position the two touch targets from its buffer coordinates,
	// not the DOM text (soft wraps, wide glyphs and scrollback all differ from DOM offsets).
	const edges = ["start", "end"] as const;
	type Grip = Point & { flip: boolean };
	let handles = $state<{ start: Grip | null; end: Grip | null }>();
	type Point = { x: number; y: number };
	let dragging: { edge: "start" | "end"; dx: number; dy: number } | undefined;
	function screenRect() {
		return host?.querySelector(".xterm-screen")?.getBoundingClientRect();
	}
	function syncHandles() {
		const range = term?.getSelectionPosition();
		const rect = range && screenRect();
		if (!term || !range || !rect || !host || !showBar || status === "exited") {
			handles = undefined;
			return;
		}
		const view = host.parentElement!.getBoundingClientRect();
		const { cols, rows, buffer } = term;
		const point = (cell: Point, start: boolean) => {
			const row = cell.y - buffer.active.viewportY;
			if (row < 0 || row >= rows) return null;
			const x = rect.left - view.left + cell.x * rect.width / cols;
			const y = rect.top - view.top + (row + 0.5) * rect.height / rows;
			return { x, y, flip: start ? y < 28 : y > view.height - 28 };
		};
		handles = { start: point(range.start, true), end: point(range.end, false) };
	}
	function grid(xt: Terminal, x: number, y: number) {
		const rect = screenRect();
		if (!rect?.width || !rect.height) return;
		return {
			x: Math.max(0, Math.min(xt.cols - 1, Math.floor((x - rect.left) * xt.cols / rect.width))),
			y: xt.buffer.active.viewportY + Math.max(0, Math.min(xt.rows - 1, Math.floor((y - rect.top) * xt.rows / rect.height))),
		};
	}
	function select(xt: Terminal, { start, end }: IBufferRange) {
		const length = (end.y - start.y) * xt.cols + end.x - start.x;
		if (length <= 0) return;
		xt.select(start.x, start.y, length);
		// xterm can skip onSelectionChange when the same range is selected again after clearSelection().
		syncHandles();
	}
	function grab(e: PointerEvent & { currentTarget: HTMLElement }, edge: "start" | "end") {
		const point = handles?.[edge];
		if (!point || !e.isPrimary) return;
		e.preventDefault();
		e.currentTarget.setPointerCapture(e.pointerId);
		const view = e.currentTarget.parentElement!.getBoundingClientRect();
		dragging = { edge, dx: view.left + point.x - e.clientX, dy: view.top + point.y - e.clientY };
	}
	function drag(e: PointerEvent) {
		const range = term?.getSelectionPosition();
		if (!dragging || !range || !term || !e.isPrimary) return;
		const { edge, dx, dy } = dragging;
		const cell = grid(term, e.clientX + dx + (edge === "end" ? -1 : 0), e.clientY + dy);
		if (!cell) return;
		range[edge] = cellAt(term.buffer.active, term.cols, cell)[edge];
		select(term, range);
	}
	function selectLine() {
		const range = term?.getSelectionPosition();
		if (!term || !range) return;
		const b = term.buffer.active;
		let from = range.start.y, to = range.end.y;
		while (from > 0 && b.getLine(from)?.isWrapped) from--;
		while (b.getLine(to + 1)?.isWrapped) to++;
		term.selectLines(from, to);
	}
	let copyMessage = $state("");
	let clearMessage: ReturnType<typeof setTimeout> | undefined;
	function copied(ok: boolean) {
		// A regular toast would intercept the next long press or cover the Paste key.
		copyMessage = ok ? t("복사했습니다") : t("복사하지 못했습니다");
		clearTimeout(clearMessage);
		clearMessage = setTimeout(() => (copyMessage = ""), 1400);
	}
	async function copySelection() {
		const xt = term;
		const text = xt?.getSelection();
		if (!text || !xt) {
			copied(false);
			return;
		}
		const keepFocus = document.activeElement === xt.textarea;
		const ok = await copyText(text);
		if (term !== xt) return;
		// The plain HTTP fallback temporarily selects a textarea outside xterm.
		if (keepFocus && focused && document.activeElement === document.body) xt.textarea?.focus({ preventScroll: true });
		if (ok && xt.getSelection() === text) xt.clearSelection();
		copied(ok);
	}

	let pasteDraft = $state<string | null>(null);
	let reading: object | undefined;
	let replaying = $state(0);
	function paste(text: string) {
		if (!text || !term || replaying || status !== "open" || !focused) return;
		mods = { ctrl: false, alt: false, shift: false };
		term.paste(text);
		pasteDraft = null;
	}
	async function readPaste() {
		if (reading || !focused || status !== "open") return;
		const request = {};
		reading = request;
		copyMessage = "";
		let text = "";
		try {
			text = await navigator.clipboard.readText();
		} catch {
			// Plain HTTP and some webviews only allow the system Paste menu in an editable field.
		}
		if (request !== reading) return;
		reading = undefined;
		if (!term || !focused || status !== "open") return;
		if (!text || replaying || needsPasteReview(text)) pasteDraft = text;
		else paste(text);
	}
	$effect(() => {
		if (!focused || status !== "open") {
			reading = undefined;
			pasteDraft = null;
		}
	});

	function css(name: string, fallback: string) {
		return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
	}
	function theme(): ITheme {
		const dark = app.prefs.resolvedDark;
		return {
			background: css("--bg", dark ? "#161616" : "#ffffff"),
			foreground: css("--text", dark ? "#ededed" : "#0a0a0b"),
			cursor: css("--text", dark ? "#ededed" : "#0a0a0b"),
			cursorAccent: css("--bg", dark ? "#161616" : "#ffffff"),
			selectionBackground: dark ? "#ffffff33" : "#00000026",
			// the app's own scrollbar colour (app.css); the ruler lane it stands in stays invisible
			scrollbarSliderBackground: css("--border-strong", dark ? "#3f3f46" : "#d4d4d8"),
			scrollbarSliderHoverBackground: css("--text-faint", dark ? "#9494a0" : "#63636c"),
			scrollbarSliderActiveBackground: css("--text-faint", dark ? "#9494a0" : "#63636c"),
			overviewRulerBorder: "#00000000",
			...(dark
				? {}
				: {
						// xterm's defaults are made for a dark background; keep light-on-white readable.
						black: "#1f2328", white: "#6e7781", brightWhite: "#8c959f", yellow: "#9a6700", brightYellow: "#7d4e00",
						green: "#116329", brightGreen: "#1a7f37", cyan: "#1b7c83", brightCyan: "#3192aa",
					}),
		};
	}

	$effect(() => {
		void app.prefs.resolvedDark;
		if (term) term.options.theme = theme();
	});
	/** The chosen family first, then the app's mono stack so Korean and missing glyphs still draw. */
	function fontStack() {
		return `${app.prefs.terminal.fontFamily}, ${css("--mono", "ui-monospace, monospace")}`;
	}
	$effect(() => {
		const p = app.prefs.terminal;
		const xt = term;
		if (!xt) return;
		xt.options.fontFamily = fontStack();
		xt.options.fontSize = p.fontSize;
		xt.options.lineHeight = p.lineHeight;
		xt.options.cursorBlink = p.cursorBlink;
		xt.options.scrollback = p.scrollback;
		// Cell size changed: fit again (the resize observer does not fire for this).
		requestAnimationFrame(() => refitNow?.());
	});
	$effect(() => {
		const support = (mountedServerId ? app.links[mountedServerId] : app.link)?.terminalSupport;
		if (term) term.options.windowsPty = windowsPtyOptions(pty, support);
	});
	$effect(() => {
		// not while the user walks the tab strip or the sidebar with the arrows (as the composer, lib/focus-guard)
		if (focused && term && status !== "exited" && shouldTakeFocus(document.activeElement)) term.focus();
	});

	onMount(() => {
		const conn = app.conn;
		if (!host || !conn) return;
		const serverId = app.serverId;
		mountedServerId = serverId;
		// Bound to the server this terminal lives on, like `conn`: switching servers must not move its socket.
		const api = new Api(conn);
		const fit = new FitAddon();
		const windowsPty = windowsPtyOptions(terminal.pty, (serverId ? app.links[serverId] : app.link)?.terminalSupport);
		const xt = new Terminal({
			fontFamily: fontStack(),
			fontSize: app.prefs.terminal.fontSize,
			lineHeight: app.prefs.terminal.lineHeight,
			cursorBlink: app.prefs.terminal.cursorBlink,
			scrollback: app.prefs.terminal.scrollback,
			convertEol: false,
			overviewRuler: { width: 8 }, // the scrollbar's width: 8px like every other one in the app (xterm's own is 14)
			...(windowsPty ? { windowsPty } : {}),
			theme: theme(),
		});
		term = xt;
		xt.loadAddon(fit);
		xt.open(host);
		// xterm cancels every key it handles; the app's own Mod+Shift/Alt shortcuts must pass through untouched.
		xt.attachCustomKeyEventHandler((e) => {
			// The voice shortcut, when the user lets it work in inputs, is the app's here too (its key reaches no shell).
			if (voice.takesKeyInInputs(e)) return false;
			if (appTakesKey(e, followUps.globalBindings, app.prefs.terminal.appKeysFirst, app.prefs.nativeInputKeys, undefined, navChain.active)) return false;
			const edit = terminalEditAction(e, {
				nativeEdit: app.prefs.nativeInputKeys,
				pty,
				alternate: xt.buffer.active.type === "alternate",
				platform: (serverId ? app.links[serverId] : app.link)?.terminalSupport?.platform,
			});
			if (edit) {
				if (e.type !== "keydown") return false;
				e.preventDefault();
				if (edit.kind === "send") input(edit.data);
				return false;
			}
			const action = clipboardKey(e, xt.hasSelection());
			if (!action) return true;
			if (e.type !== "keydown") return false;
			if (action === "copy") {
				// Ctrl+Shift+C would open the browser's inspector: cancel it and copy ourselves.
				e.preventDefault();
				const text = xt.getSelection();
				if (text) {
					void copyText(text);
					xt.clearSelection(); // the next Ctrl+C is an interrupt again
				}
			}
			// Paste: leave the browser's own paste alone; xterm receives it as a paste event (works on plain http too).
			// Except Ctrl+Win+V (Windows clipboard history): the webview does not paste for it, so read the clipboard ourselves.
			if (action === "paste" && e.ctrlKey && e.metaKey) {
				e.preventDefault();
				void navigator.clipboard?.readText().then((text) => text && xt.paste(text), () => {});
			}
			return false;
		});
		let ws: WebSocket | null = null;
		let retry: ReturnType<typeof setTimeout> | undefined;
		let openTimer: ReturnType<typeof setTimeout> | undefined;
		let delay = 500;
		let disposed = false;
		let fresh = true;
		/** The next binary message is the server's kept output; how many of those xterm is still working through. */
		let replayNext = false;
		const OPEN_TIMEOUT_MS = 15_000;

		const send = (msg: unknown) => {
			if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
		};
		const sendSize = () => send({ type: "resize", cols: xt.cols, rows: xt.rows });
		const refit = () => {
			if (!host || host.clientWidth < 20 || host.clientHeight < 10) return;
			try {
				fit.fit();
			} catch {
				/* not laid out yet */
			}
		};

		refitNow = refit;
		// A web font that arrives after the first measurement leaves wrong cell sizes: measure again once it is in.
		void document.fonts?.load(`${app.prefs.terminal.fontSize}px ${app.prefs.terminal.fontFamily}`).then(() => {
			if (disposed) return;
			xt.options.fontFamily = fontStack();
			refit();
		}, () => {});

		const again = () => {
			clearTimeout(retry);
			const wait = Math.round(delay * (0.8 + Math.random() * 0.4));
			retry = setTimeout(() => void connect(), wait);
			delay = Math.min(delay * 2, 10_000);
		};
		const clearOpenTimer = () => {
			if (openTimer !== undefined) {
				clearTimeout(openTimer);
				openTimer = undefined;
			}
		};
		async function connect() {
			if (disposed) return;
			clearTimeout(retry);
			clearOpenTimer();
			status = "connecting";
			// A one-time ticket, so the access token is not part of the socket's URL.
			let credential: string;
			try {
				credential = await api.streamCredential();
			} catch {
				if (disposed) return;
				status = "offline";
				lost = true;
				return again();
			}
			if (disposed) return;
			const sock = new WebSocket(terminalSocketUrl(conn!.baseUrl, credential, terminal.id));
			sock.binaryType = "arraybuffer";
			ws = sock;
			// Abort a stuck CONNECTING/pre-hello handshake so high-latency drops do not hang the terminal forever.
			openTimer = setTimeout(() => {
				if (ws !== sock || disposed) return;
				sock.close();
			}, OPEN_TIMEOUT_MS);
			sock.onerror = () => {
				if (ws !== sock || disposed) return;
				sock.close();
			};
			sock.onmessage = (m) => {
				if (typeof m.data !== "string") {
					if (replayNext) {
						// Old output may hold queries a program sent long ago: xterm's answers to them must not reach the shell now.
						replayNext = false;
						replaying++;
						xt.write(new Uint8Array(m.data as ArrayBuffer), () => { replaying--; });
						return;
					}
					xt.write(new Uint8Array(m.data as ArrayBuffer));
					return;
				}
				let msg: { type?: string; code?: number | null; missing?: boolean; error?: string; replay?: boolean };
				try {
					msg = JSON.parse(m.data);
				} catch {
					return;
				}
				if (msg.type === "hello") {
					clearOpenTimer();
					status = "open";
					lost = false;
					delay = 500;
					// The server replays the kept output next: start from a clean screen so nothing shows twice.
					if (!fresh) xt.reset();
					fresh = false;
					replayNext = msg.replay === true;
					refit();
					sendSize();
				} else if (msg.type === "exit") {
					clearOpenTimer();
					status = "exited";
					lost = false;
					exitCode = msg.code ?? null;
					// nothing left to type into: let the soft keyboard go
					if (showBar) xt.textarea?.blur();
					if (msg.missing) app.dropTerminal(terminal.id, true);
				}
			};
			sock.onclose = () => {
				if (ws !== sock || disposed) return;
				clearOpenTimer();
				ws = null;
				if (status === "exited") return;
				status = "offline";
				lost = true;
				again();
			};
		}
		const reconnectNow = () => {
			if (disposed || status !== "offline") return;
			delay = 500;
			void connect();
		};
		const onVisible = () => { if (!document.hidden) reconnectNow(); };
		window.addEventListener("online", reconnectNow);
		document.addEventListener("visibilitychange", onVisible);

		const input = (data: string) => {
			if (status !== "open") return;
			if (!pty) xt.write(localEcho(data));
			send({ type: "input", data });
		};
		sendInput = input;
		const onData = xt.onData((raw) => {
			if (replaying) return;
			// Sticky Ctrl/Alt of the helper bar apply to the next typed character
			const r = applyMods(raw, mods);
			if (r.used) mods = { ctrl: false, alt: false, shift: false };
			input(r.data);
		});
		const onResize = xt.onResize(() => sendSize());
		// Coalesce rapid container resizes (e.g. sidebar edge drags) and viewport shifts to one fit per frame.
		let raf = 0;
		const later = () => {
			if (raf) return;
			raf = requestAnimationFrame(() => {
				raf = 0;
				refit();
				if (xt.buffer.active.viewportY >= xt.buffer.active.baseY) xt.scrollToBottom();
				syncScrolled();
			});
		};
		const ro = new ResizeObserver(later);
		ro.observe(host);

		// Soft keyboard / rotation: the visual viewport changes without the host always resizing (iOS), so measure again.
		const vv = window.visualViewport;
		vv?.addEventListener("resize", later);
		window.addEventListener("orientationchange", later);

		const syncScrolled = () => (scrolledUp = xt.buffer.active.viewportY < xt.buffer.active.baseY);
		const onScroll = xt.onScroll(syncScrolled);
		const onWrite = xt.onWriteParsed(syncScrolled);
		toBottom = () => {
			cancelAnimationFrame(glide); // a flick still coasting would carry the view back up
			xt.scrollToBottom();
		};
		toggleKeyboard = () => {
			if (xt.textarea && document.activeElement === xt.textarea) xt.textarea.blur();
			else xt.focus();
		};

		// Touch: drag to scroll (with a little momentum), pinch to change the font size, tap to type.
		let sy = 0, carry = 0, vel = 0, lastT = 0, moved = false, glide = 0;
		let pinch0 = 0, pinchSize = 0;
		const cellH = () => (host!.querySelector(".xterm-screen") as HTMLElement | null)?.clientHeight! / xt.rows || 16;
		const dist = (e: TouchEvent) => Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
		const scrollBy = (lines: number) => {
			if (!lines) return;
			if (xt.buffer.active.type === "alternate") {
				if (handles) return; // selection gestures must never send keys to a running program
				// Full-screen apps (vim, less) have no scrollback: the arrow keys scroll them
				const seq = keySequence(lines < 0 ? "up" : "down", {}, appCursor());
				input(seq.repeat(Math.min(Math.abs(lines), 8)));
			} else xt.scrollLines(lines);
		};
		let hold: ReturnType<typeof setTimeout> | undefined;
		let anchor: IBufferRange | undefined;
		let sx = 0, selecting = false;
		const onSelection = xt.onSelectionChange(() => {
			if (showBar && xt.hasSelection()) cancelAnimationFrame(glide);
			syncHandles();
		});
		const onRender = xt.onRender(() => { if (handles) syncHandles(); });
		const suppressMenu = (e: Event) => {
			if (hold || selecting || (handles && e instanceof PointerEvent && e.pointerType === "touch")) {
				e.preventDefault();
				e.stopPropagation();
			}
		};
		const cancelHold = () => {
			clearTimeout(hold);
			hold = undefined;
		};
		const tStart = (e: TouchEvent) => {
			cancelHold();
			copyMessage = "";
			anchor = undefined;
			selecting = false;
			cancelAnimationFrame(glide);
			if (e.touches.length >= 2) {
				if (handles) xt.clearSelection();
				pinch0 = dist(e);
				pinchSize = app.prefs.terminal.fontSize;
				moved = true;
				return;
			}
			sx = e.touches[0].clientX;
			sy = e.touches[0].clientY;
			if (showBar) {
				hold = setTimeout(() => {
					cancelHold();
					const cell = grid(xt, sx, sy);
					if (!cell) return;
					anchor = wordAt(xt.buffer.active, xt.cols, cell) ?? undefined;
					if (anchor) {
						selecting = true;
						select(xt, anchor);
					}
				}, 420);
			}
			carry = vel = 0;
			lastT = e.timeStamp;
			moved = false;
		};
		const tMove = (e: TouchEvent) => {
			if (e.touches.length === 2 && pinch0) {
				e.preventDefault();
				const size = Math.round(pinchSize * (dist(e) / pinch0));
				if (size !== app.prefs.terminal.fontSize) app.prefs.setTerminal({ fontSize: size });
				return;
			}
			if (e.touches.length !== 1 || pinch0) return;
			const x = e.touches[0].clientX;
			if (selecting) {
				e.preventDefault();
				const cell = grid(xt, x, e.touches[0].clientY);
				if (anchor && cell) select(xt, extend(anchor, cellAt(xt.buffer.active, xt.cols, cell)));
				return;
			}
			const y = e.touches[0].clientY;
			const dy = y - sy;
			if (!moved && Math.hypot(x - sx, dy) < 8) return;
			cancelHold();
			moved = true;
			e.preventDefault();
			const dt = Math.max(1, e.timeStamp - lastT);
			vel = dy / dt;
			lastT = e.timeStamp;
			sy = y;
			const r = touchLines(carry, dy, cellH());
			carry = r.carry;
			scrollBy(r.lines);
		};
		const tEnd = (e: TouchEvent) => {
			cancelHold();
			if (e.touches.length) return;
			if (e.type === "touchcancel" || pinch0 || selecting || (handles && !moved)) {
				if (e.cancelable) e.preventDefault();
				if (!selecting && !moved && e.type === "touchend") xt.clearSelection();
				pinch0 = 0;
				selecting = false;
				anchor = undefined;
				return;
			}
			if (!moved || Math.abs(vel) < 0.3 || e.timeStamp - lastT > 80) return;
			let v = vel * 16;
			let c = 0;
			const step = () => {
				const r = touchLines(c, v, cellH());
				c = r.carry;
				scrollBy(r.lines);
				v *= 0.94;
				if (Math.abs(v) > 0.8) glide = requestAnimationFrame(step);
			};
			glide = requestAnimationFrame(step);
		};
		// Capture phase + stopPropagation: xterm's own touch handling must not scroll a second time
		const opts = { capture: true, passive: false } as const;
		const stop = (fn: (e: TouchEvent) => void) => (e: TouchEvent) => {
			fn(e);
			e.stopPropagation();
		};
		const ts = stop(tStart), tm = stop(tMove), te = stop(tEnd);
		host.addEventListener("contextmenu", suppressMenu, true);
		host.addEventListener("touchstart", ts, opts);
		host.addEventListener("touchmove", tm, opts);
		host.addEventListener("touchend", te, opts);
		host.addEventListener("touchcancel", te, opts);
		refit();
		void connect();
		if (focused && shouldTakeFocus(document.activeElement)) xt.focus();

		return () => {
			disposed = true;
			clearTimeout(retry);
			clearOpenTimer();
			window.removeEventListener("online", reconnectNow);
			document.removeEventListener("visibilitychange", onVisible);
			ro.disconnect();
			cancelAnimationFrame(raf);
			cancelAnimationFrame(glide);
			vv?.removeEventListener("resize", later);
			window.removeEventListener("orientationchange", later);
			onScroll.dispose();
			onWrite.dispose();
			cancelHold();
			onSelection.dispose();
			onRender.dispose();
			host?.removeEventListener("contextmenu", suppressMenu, true);
			host?.removeEventListener("touchstart", ts, opts);
			host?.removeEventListener("touchmove", tm, opts);
			host?.removeEventListener("touchend", te, opts);
			host?.removeEventListener("touchcancel", te, opts);
			sendInput = toggleKeyboard = toBottom = undefined;
			onData.dispose();
			onResize.dispose();
			ws?.close();
			xt.dispose();
			term = undefined;
			refitNow = undefined;
		};
	});
</script>

<div class="term" data-terminal={targetId}>
	<div class="view">
		<div class="screen" bind:this={host}></div>
		{#if handles}
			{#each edges as side}
				{@const point = handles[side]}
				{#if point}
					<!-- Touch hit area only. Keyboard selection remains xterm's. -->
					<span aria-hidden="true" class="grip" class:start={side === "start"} class:flip={point.flip} style:left="{point.x}px" style:top="{point.y}px"
						onpointerdown={(e) => grab(e, side)} onpointermove={drag} onlostpointercapture={() => (dragging = undefined)}></span>
				{/if}
			{/each}
		{/if}
		{#if lost || status === "connecting"}
			<div class="note" class:first={!lost} role="status"><Spinner size={14} />{lost ? t("터미널에 다시 연결하는 중…") : t("연결하는 중…")}</div>
		{/if}
		{#if copyMessage}<div class="note copied" role="status">{copyMessage}</div>{/if}
		{#if !handles && scrolledUp}
			<!-- pointerdown is cancelled so the terminal keeps its focus, and a phone its keyboard -->
			<button class="jump tap" onpointerdown={(e) => e.preventDefault()} onclick={() => toBottom?.()} in:fadeIn out:fadeOut aria-label={t("맨 아래로")} data-tip={t("맨 아래로")}>
				<Icon name="arrow-down" />
			</button>
		{/if}
	</div>
	{#if status === "exited"}
		<div class="ended">
			<span role="status">{exitCode === null ? t("셸이 종료되었습니다") : t("셸이 종료되었습니다 (코드 {code})", { code: exitCode })}</span>
			<Button size="sm" onclick={() => app.dropTerminal(terminal.id)}>{t("터미널 닫기")}</Button>
		</div>
	{:else if showBar && handles}
		<div class="selection" role="toolbar" tabindex="-1" aria-label={t("선택")} onpointerdown={(e) => e.preventDefault()}>
			<Button variant="ghost" size="sm" onclick={() => term?.clearSelection()}>{t("취소")}</Button>
			<Button variant="ghost" size="sm" onclick={selectLine}>{t("줄 선택")}</Button>
			<Button variant="ghost" size="sm" onclick={() => term?.selectAll()}>{t("전체 선택")}</Button>
			<Button variant="primary" size="sm" onclick={copySelection}><Icon name="copy" />{t("복사")}</Button>
		</div>
	{:else if showBar}
		<TerminalKeybar
			bind:mods
			{appCursor}
			off={lost}
			onsend={(d) => sendInput?.(d)}
			onkeyboard={() => toggleKeyboard?.()}
			onpaste={readPaste}
		/>
	{/if}
</div>

{#if pasteDraft !== null}
	<Modal title={t("터미널에 붙여넣기")} onclose={() => (pasteDraft = null)} width="s" portal sheet={false}>
		<DialogBody>
			<textarea class="field" rows="4" aria-label={t("붙여넣기")} placeholder={t("여기를 길게 눌러 붙여넣으세요")} bind:value={pasteDraft} spellcheck={false} autocapitalize="off" autocomplete="off"></textarea>
			{#if needsPasteReview(pasteDraft)}<p class="warning">{t("줄바꿈이나 제어 문자가 있으면 명령이 실행될 수 있습니다.")}</p>{/if}
		</DialogBody>
		<DialogFooter>
			<Button variant="primary" disabled={!pasteDraft || !!replaying || status !== "open"} onclick={() => paste(pasteDraft ?? "")}>{t("붙여넣기")}</Button>
		</DialogFooter>
	</Modal>
{/if}

<style>
	.selection {
		flex: none;
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 4px;
		/* Match the helper bar, including the home indicator: xterm clears selection on a row resize. */
		padding: 0 16px var(--sab);
		height: calc(var(--control-h-sm) + 9px + var(--sab));
		border-top: 1px solid var(--border);
		background: var(--bg-elev);
		overflow-x: auto;
		scrollbar-width: none;
	}
	.selection :global(.btn) { height: 36px; padding-inline: 8px; flex: none; }
	.warning { margin: 0; color: var(--warn); font-size: var(--fs-sm); }
	.grip {
		position: absolute;
		z-index: 3;
		width: 36px;
		height: 36px;
		transform: translate(-12px, -8px);
		touch-action: none;
		cursor: grab;
	}
	.grip::before, .grip::after {
		content: "";
		position: absolute;
		background: var(--info);
		left: 12px;
		top: 0;
		width: 2px;
		height: 16px;
	}
	.grip::after {
		top: 16px;
		width: 12px;
		height: 12px;
		border-radius: 0 50% 50%;
	}
	.grip.start { transform: translate(-24px, -28px) rotate(180deg); }
	/* Keep both handles within reach at the edges of the viewport. */
	.grip.start.flip { transform: translate(-24px, -8px) scaleX(-1); }
	.grip.flip:not(.start) { transform: translate(-12px, -28px) scaleY(-1); }

	.term {
		flex: 1;
		min-height: 0;
		position: relative;
		display: flex;
		flex-direction: column;
		background: var(--bg);
	}
	/* The screen and what floats over it. The key bar and the closing strip are outside, so nothing here can cover them. */
	.view {
		flex: 1;
		min-height: 0;
		position: relative;
		display: flex;
		overflow: hidden;
	}
	.screen {
		flex: 1;
		min-width: 0;
		min-height: 0;
		overflow: hidden;
		margin: 4px 4px 4px 16px; /* text starts on the same 16px line as the tabs above and the conversation column */
		touch-action: none;
		-webkit-touch-callout: none;
		overscroll-behavior: contain;
	}
	.screen :global(.xterm) {
		height: 100%;
	}
	.screen :global(.xterm-viewport) {
		background: transparent !important;
	}
	.screen :global(.xterm .scrollbar > .slider) {
		border-radius: var(--radius-sm); /* as ::-webkit-scrollbar-thumb in app.css */
	}
	/* At the top, like the conversation's "moving to a message" note: the prompt and the newest output are at the bottom */
	.note {
		position: absolute;
		top: 12px;
		left: 50%;
		translate: -50% 0;
		max-width: calc(100% - 32px);
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 8px 12px;
		border: 1px solid var(--border-strong);
		border-radius: var(--radius-control);
		background: var(--bg-elev);
		color: var(--text-dim);
		font-size: var(--fs-sm);
		line-height: 20px;
		z-index: 5;
		pointer-events: none;
	}
	.note.copied { top: auto; bottom: 12px; }
	/* A terminal usually connects in a few ms: name the wait only when there is one, instead of flashing it on every open */
	.note.first {
		animation: appear 1ms 400ms backwards;
	}
	@keyframes appear {
		from {
			opacity: 0;
		}
	}
	/* the conversation's own jump button (MessageList) */
	.jump {
		position: absolute;
		bottom: 12px;
		left: 50%;
		translate: -50% 0;
		width: 36px;
		height: 36px;
		display: grid;
		place-items: center;
		border-radius: 50%;
		background: var(--bg);
		border: 1px solid var(--border-strong);
		color: var(--text-dim);
		z-index: 5;
		transition:
			background var(--motion-fast) var(--ease-std),
			color var(--motion-fast) var(--ease-std);
	}
	@media (hover: hover) {
		.jump:hover {
			background: var(--bg-hover);
			color: var(--text);
		}
	}
	.jump:is(:active, :global([data-touch-press])) {
		background: var(--bg-press);
	}
	.jump :global(svg) {
		width: 18px;
		height: 18px;
		stroke-width: 2;
	}
	/* Takes the key bar's place at the same height; a strip, not a box over the last lines of output */
	.ended {
		flex: none;
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 4px 12px;
		padding: 4px 16px calc(4px + var(--sab));
		border-top: 1px solid var(--border);
		background: var(--bg-elev);
		color: var(--text-dim);
		font-size: var(--fs-sm);
		line-height: 20px;
	}
</style>
