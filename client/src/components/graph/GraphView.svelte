<script lang="ts">
	import { onMount, untrack } from "svelte";
	import { glowFade, surfaceIn, surfaceOut } from "../../lib/motion";
	import { middle } from "../../lib/fit-text";
	import { fontSpecOf, measureTextWidth, onFontsLoaded, type FontSpec } from "../../lib/text-measure";
	import { app } from "../../lib/store.svelte";
	import { localeTag, t } from "../../lib/i18n";
	import { clock as elapsedClock, hostOf, pastLabel } from "../../lib/format";
	import { onSecond, visibleClock } from "../../lib/visible-clock";
	import { livePast } from "../../lib/minute-clock.svelte";
	import { sessionTitle } from "../../lib/session-title";
	import { BRAND_LABEL } from "../../lib/brand";
	import { activityOf } from "../../lib/activity";
	import { formatCombo, isMac } from "../../lib/keys";
	import { toolIcon, toolLabel, toolSummary } from "../../lib/tools";
	import ToolStack from "../chat/ToolStack.svelte";
	import { graphRuns } from "../../lib/graph-runs.svelte";
	import { GRAPH_PINS_KEY, moveGraphPin, resetGraphPin, onGraphPinForgotten, onGraphPinTransferred, readGraphPins, writeGraphPins } from "../../lib/graph-pins";
	import { pairKey, prunePulses, pulseVisual, recordPulse, type PeerPulse } from "../../lib/graph-pulses";
	import { MIN_ZOOM, isMouseWheel, edgeLength, edgePath, edgePoint, edgeTip, neighborCard, sparkPlan, fitGraph, growthPlan, leavePlan, quietCards, related, coastStep, springStep, allRoleCards, type Card, type Edge, type Graph, type GraphServer } from "../../lib/graph";
	import { frameGraph } from "./graph-framing";
	import EmptyState from "../ui/EmptyState.svelte";
	import Icon from "../ui/Icon.svelte";
	import PinMark from "../ui/PinMark.svelte";
	import IconButton from "../ui/IconButton.svelte";
	import Switch from "../ui/Switch.svelte";
	import ModelLogo from "../models/ModelLogo.svelte";
	import AgentBadge from "../shell/AgentBadge.svelte";
	import SessionQuickModal from "../shell/SessionQuickModal.svelte";
	import GraphDetail from "./GraphDetail.svelte";
	import NavbarItems from "../extensions/NavbarItems.svelte";
	import ExtensionMount from "../extensions/ExtensionMount.svelte";
	import { released } from "../../lib/pointer";
	import { buzz, contextAt, HOLD_MS, HOLD_SLOP, swallowClick, type Point } from "../../lib/press-menu";
	import { isAcpProvider } from "../../lib/agent-family";
	import { bareModelId, modelRefHint, modelRefHintOf, providerDisplayName, splitModelRef } from "../../lib/model-name";
	import { panesOf } from "../../lib/layout";
	import RowMenu from "../ui/RowMenu.svelte";
	import { manageSession } from "../../lib/session-window-menu";
	import { inWindow, routeWindow, sessionActions, watchWindows } from "../../lib/session-windows.svelte";
	import { closeGraphWindow, detached, detachGraph, requestChat } from "../../lib/graph-window";
	import { isDesktopTauri, isTauri, osDrawsClose } from "../../lib/tauri";
	import { viewport } from "../../lib/viewport.svelte";
	import { resolveSessionOpen } from "../../lib/ux-prefs";
	import { backSteps, backTrail } from "../../lib/back-steps.svelte";

	/**
	 * The graph view: every saved server's open chats as columns (server → provider → model → chat → subagent), the lines
	 * between them moving while work flows. Drag the background to pan, a mouse wheel to zoom (a trackpad scrolls with
	 * two fingers and zooms with a pinch), a card to move it. One click on a chat opens it in a large dialog
	 * (read it, its tool calls, write to it) at once; Ctrl/⌘ + click goes to the chat itself. A click on a server,
	 * provider, model or subagent opens its details (`GraphDetail`).
	 */

	// ---- data: what every link keeps live, plus each server's delegate calls ----
	const servers = $derived<GraphServer[]>(
		app.servers.map((s) => {
			const link = app.links[s.id];
			const d = link?.data;
			return {
				id: s.id,
				name: s.name,
				host: hostOf(s.baseUrl),
				online: !!link?.online,
				sessions: d?.sessions ?? [],
				activity: (id: string) => (d ? activityOf(d, id, s.id) : "idle"),
				queued: (id: string) => d?.queued[id]?.length ?? 0,
				runs: graphRuns.runs[s.id] ?? null,
				// the names the owner gave models and connections (the ids when none)
				modelName: (provider: string, id: string) => link?.modelByKey.get(`${provider}\u0000${id}`)?.name?.trim() || bareModelId(provider, id),
				providerName: (id: string) => providerDisplayName(link?.providers ?? [], id),
				accountName: (provider: string, id: string) => link?.modelByKey.get(`${provider}\u0000${id}`)?.accountName,
				endpoint: (id: string) => {
					const custom = link?.customProviderById.get(id);
					if (custom) return { id: custom.id, name: custom.name, baseUrl: custom.baseUrl, api: custom.api, builtin: false };
					const info = link?.providerById.get(id);
					if (info) return { id: info.id, name: info.name, builtin: info.builtin };
					return undefined;
				},
				groups: (d?.groups ?? []).map((g) => ({ name: g.name, members: panesOf(g.layout) })),
			};
		}),
	);
	const multiServer = $derived(servers.length > 1);
	const serverNames = $derived(new Map(servers.map((s) => [s.id, s.name])));
	$effect(() => {
		const map = new Map(app.servers.flatMap((s) => {
			const link = app.links[s.id];
			return link ? [[s.id, { api: link.api, data: link.data }] as const] : [];
		}));
		// untracked: follow reads what its own requests write (the runs, the links' running chats), and tracking that restarted
		// it on every answer: a request loop that took the browser's connections and left a chat opened from here on its skeleton
		return untrack(() => graphRuns.follow(map));
	});

	// ---- layout: pins are cards moved by hand, kept on this device until "다시 배치" ----
	const ACTIVE_ONLY_KEY = "pipaya.graph.activeOnly";
	let activeOnly = $state(
		(() => {
			try {
				return localStorage.getItem(ACTIVE_ONLY_KEY) === "1";
			} catch {
				return false;
			}
		})(),
	);
	function toggleActiveOnly(on: boolean) {
		overview = false;
		activeOnly = on;
		try {
			if (on) localStorage.setItem(ACTIVE_ONLY_KEY, "1");
			else localStorage.removeItem(ACTIVE_ONLY_KEY);
		} catch {
			/* private mode */
		}
		touched = false;
	}
	const PAST_ROLES_KEY = "pipaya.graph.pastRoles";
	let showPastRoles = $state(
		(() => {
			try {
				return localStorage.getItem(PAST_ROLES_KEY) === "1";
			} catch {
				return false;
			}
		})(),
	);
	function togglePastRoles(on: boolean) {
		overview = false;
		showPastRoles = on;
		try {
			if (on) localStorage.setItem(PAST_ROLES_KEY, "1");
			else localStorage.removeItem(PAST_ROLES_KEY);
		} catch {
			/* private mode */
		}
		touched = false;
	}
	let settingsOpen = $state(false);
	backSteps(() => (settingsOpen ? 1 : 0), () => (settingsOpen = false));
	let pins = $state(readGraphPins());

	$effect(() => {
		const syncPins = (e: StorageEvent) => {
			if (e.key !== GRAPH_PINS_KEY && e.key !== null) return;
			const latest = readGraphPins();
			if (dragging && pins[dragging]) latest[dragging] = pins[dragging];
			pins = latest;
		};
		window.addEventListener("storage", syncPins);
		const offForgotten = onGraphPinForgotten((key) => {
			if (!Object.hasOwn(pins, key)) return;
			const { [key]: _, ...rest } = pins;
			pins = rest;
		});
		const offTransferred = onGraphPinTransferred((fromKey, toKey, pin) => {
			const { [fromKey]: _, ...rest } = pins;
			pins = { ...rest, [toKey]: pin };
		});
		return () => {
			window.removeEventListener("storage", syncPins);
			offForgotten();
			offTransferred();
		};
	});

	let measure: HTMLDivElement | undefined = $state();
	/**
	 * A card wider than its kind's width (a long model id, a long host with "연결 안 됨" after it, a long chat title): its
	 * name line and its second line, measured via offscreen Canvas 2D using the hidden `.measure` elements' real computed
	 * fonts (zero DOM mutations / forced layouts per card; falls back to DOM `.measure` when Canvas 2D is unavailable).
	 * Past `CARD_W_MAX` an id loses its middle (`use:middle`) and a display name or title its end; hovering the card flows
	 * the whole of it by (`flow` below), and the tooltip holds it too.
	 */
	type FontSet = { nm: FontSpec; nmMono: FontSpec; meta: FontSpec; metaBold: FontSpec; metaMono: FontSpec; title: FontSpec; when: FontSpec; dotW: number };
	let fonts = $state<FontSet | null>(null);
	let fontGen = $state(0);
	const MAX_WIDTH_CACHE = 2000;
	const widthCache = new Map<string, number>();
	let whenSamplesKey = "";
	let whenSamplesCache: string[] = [];
	const whenWidthCache = new Map<string, number>();

	function cacheWidth(cache: Map<string, number>, key: string, value: number) {
		if (!cache.has(key) && cache.size >= MAX_WIDTH_CACHE) cache.clear();
		cache.set(key, value);
	}

	function readFonts(root: HTMLDivElement): FontSet | null {
		const nmEl = root.querySelector<HTMLElement>('[data-kind="session"]');
		const nmMonoEl = root.querySelector<HTMLElement>('[data-kind="model-id"]');
		const metaEl = root.querySelector<HTMLElement>(".meta");
		const metaMonoEl = root.querySelector<HTMLElement>("[data-mono-meta]");
		const titleEl = root.querySelector<HTMLElement>(".title");
		const whenEl = root.querySelector<HTMLElement>(".when");
		if (!nmEl || !nmMonoEl || !metaEl || !metaMonoEl || !titleEl || !whenEl) return null;
		const meta = fontSpecOf(metaEl);
		const dot = measureTextWidth("·", meta);
		if (dot === null) return null; // Canvas 2D unavailable (happy-dom / SSR): use DOM fallback
		return {
			nm: fontSpecOf(nmEl),
			nmMono: fontSpecOf(nmMonoEl),
			meta,
			metaBold: fontSpecOf(metaEl, "600"),
			metaMono: fontSpecOf(metaMonoEl),
			title: fontSpecOf(titleEl),
			when: fontSpecOf(whenEl),
			dotW: dot + 16, // `.meta i { margin: 0 8px }`
		};
	}

	/** Every form a card's time can take (pastLabel with `time: false`), at its widest, cached per locale. */
	function whenSamples(): string[] {
		const tag = localeTag();
		if (whenSamplesKey === tag && whenSamplesCache.length) return whenSamplesCache;
		const now = new Date(2026, 11, 31, 23, 59).getTime();
		const ago = (ms: number) => pastLabel(now - ms, now, { time: false });
		whenSamplesKey = tag;
		whenSamplesCache = [ago(59 * 60_000), ago(5 * 3_600_000), ago(11 * 3_600_000 + 59 * 60_000), ago(24 * 3_600_000), ago(3 * 86_400_000), ago(13 * 86_400_000), pastLabel(new Date(2025, 11, 30).getTime(), now, { time: false })];
		return whenSamplesCache;
	}

	/** Server/group and last activity share the trailing column, never the same line. Reserve the wider
	 * label even during a run so finishing or ticking over to another minute cannot resize the graph. */
	function trailingWidth(source: string, f: FontSet | null): number {
		const key = `${localeTag()}|${f?.when.font ?? "dom"}|${source}`;
		const hit = whenWidthCache.get(key);
		if (hit !== undefined) return hit;
		let width = 0;
		if (f) {
			width = measureTextWidth(source, f.when) ?? 0;
			for (const x of whenSamples()) width = Math.max(width, measureTextWidth(x, f.meta) ?? 0);
		} else if (measure) {
			const when = measure.querySelector<HTMLElement>(".when");
			const age = measure.querySelector<HTMLElement>(".age");
			if (when && age) {
				when.textContent = source;
				width = when.getBoundingClientRect().width;
				for (const x of whenSamples()) {
					age.textContent = x;
					width = Math.max(width, age.getBoundingClientRect().width);
				}
			}
		}
		cacheWidth(whenWidthCache, key, width);
		return width;
	}

	function widthOf(c: Card): number {
		if (!measure) return 0;
		if (c.kind === "session") return chatWidth(c);
		// a model's id is set in mono; a name the owner gave it in the body face, like the card draws it
		const kind = c.kind === "model" && c.name === c.label ? "model-id" : c.kind;
		const facts = metaOf(c);
		const f = fonts;
		if (f) {
			const nmW = measureTextWidth(c.name, kind === "model-id" ? f.nmMono : f.nm) ?? 0;
			let metaW = 0;
			for (let i = 0; i < facts.parts.length; i++) {
				const p = facts.parts[i]!;
				if (i) metaW += f.dotW;
				const spec = p.mono ? f.metaMono : p.bold ? f.metaBold : f.meta;
				metaW += measureTextWidth(p.text, spec) ?? 0;
			}
			const line = Math.max(nmW + 12, metaW + facts.extra);
			return Math.ceil(line) + 24 + 12 + 32 + 2; // mark + gap + padding + border
		}
		const key = `${kind}|${c.name}|${facts.parts.map((x) => `${x.mono ? "m" : ""}${x.text}`).join("\u0000")}|${facts.extra}`;
		const hit = widthCache.get(key);
		if (hit !== undefined) return hit;
		const nm = measure.querySelector<HTMLElement>(`[data-kind="${kind}"]`);
		const meta = measure.querySelector<HTMLElement>(".meta");
		if (!nm || !meta) return 0;
		nm.textContent = c.name;
		meta.replaceChildren(...facts.parts.flatMap((p, i) => {
			const s = document.createElement("span");
			s.textContent = p.text;
			if (p.mono) s.className = "mono";
			if (p.bold) s.style.fontWeight = "600";
			if (!i) return [s];
			const dot = document.createElement("i");
			dot.textContent = "·";
			dot.style.margin = "0 8px"; // `.meta i`: a scoped rule does not reach elements made here
			return [dot, s];
		}));
		// the name sits in the middle column, with the (empty) third column's 12px gap after it; the facts line spans both
		const line = Math.max(nm.getBoundingClientRect().width + 12, meta.getBoundingClientRect().width + facts.extra);
		const w = Math.ceil(line) + 24 + 12 + 32 + 2; // mark + gap + padding + border
		cacheWidth(widthCache, key, w);
		return w;
	}
	/** The name and title use the same left column. The live activity line never widens a card. */
	function chatWidth(c: Card): number {
		const s = c.session!;
		const srv = multiServer ? (serverNames.get(c.server) ?? c.server) : "";
		const grp = c.group ? `@${c.group}` : "";
		const source = [grp, srv].filter(Boolean).join(" · ");
		const name = c.label;
		const title = s.name ? sessionTitle(s.title) : "";
		const f = fonts;
		if (f) {
			const nmW = measureTextWidth(name, f.nm) ?? 0;
			const tlW = measureTextWidth(title, f.title) ?? 0;
			const line = Math.max(nmW, tlW) + 12 + trailingWidth(source, f);
			return Math.ceil(line) + 24 + 12 + 32 + 2; // mark + gap + padding + border
		}
		const key = `session|${localeTag()}|${source}|${name}|${title}`;
		const hit = widthCache.get(key);
		if (hit !== undefined) return hit;
		const nm = measure!.querySelector<HTMLElement>('[data-kind="session"]');
		const tl = measure!.querySelector<HTMLElement>(".title");
		if (!nm || !tl) return 0;
		nm.textContent = name;
		tl.textContent = title;
		const line = Math.max(nm.getBoundingClientRect().width, tl.getBoundingClientRect().width) + 12 + trailingWidth(source, null);
		const w = Math.ceil(line) + 24 + 12 + 32 + 2; // mark + gap + padding + border
		cacheWidth(widthCache, key, w);
		return w;
	}
	/**
	 * The facts line of a card as plain text, to measure it: the same parts the card shows, and the px its marks add
	 * (a role's model logo and gap, the sparkle of a model the agent picked).
	 */
	function metaOf(c: Card): { parts: { text: string; mono?: boolean; bold?: boolean }[]; extra: number } {
		const n = (text: string) => ({ text });
		if (c.kind === "server") return { parts: [n(c.host ?? ""), c.online ? n(t("대화 {n}개", { n: c.count })) : { text: t("연결 안 됨"), bold: true }], extra: 0 };
		if (c.kind === "provider") {
			return {
				parts: [
					...(c.servers && c.servers.length > 1 ? [n(t("서버 {n}개", { n: c.servers.length }))] : []),
					n(t("모델 {n}개", { n: c.children.length })),
					n(t("대화 {n}개", { n: c.count })),
				],
				extra: 0,
			};
		}
		// Reserve the maximum count even at rest so starting a run never widens the column.
		if (c.kind === "model") return { parts: [n(modelSource(c)), n(t("대화 {n}개", { n: c.count })), n(t("실행 중 {n}", { n: c.count }))], extra: 0 };
		if (c.kind !== "subagent") return { parts: [], extra: 0 };
		const m = c.model;
		// a running call is told on the live line below (who called it, on what model), so the facts line keeps to the role
		const parts = [
			...(m ? [{ text: m.name, mono: true }] : []), // `.mn` is always set in mono
			n(t("{n}회", { n: c.count })),
			...(c.free ? [n(t("즉석"))] : []),
			...(multiServer ? [n(serverNames.get(c.server) ?? c.server)] : []),
		];
		// the model's 14px logo + 4px gap
		return { parts, extra: m ? 18 : 0 };
	}

	/** The view's size: the layout wraps many chats into columns when that shows the graph larger in it. */
	const EMPTY_GRAPH: Graph = { cards: new Map(), edges: [], bands: [], cols: [], width: 0, height: 0 };
	let viewEl: HTMLDivElement | undefined = $state();
	let viewW = $state(0);
	let viewH = $state(0);
	let ready = $state(false);
	// Wait until `.view` and `.measure` mount so `fitGraph` runs once with real dimensions and fonts (not twice).
	$effect.pre(() => {
		if (!viewEl || !measure) return;
		const el = viewEl;
		const m = measure;
		untrack(() => {
			viewW = el.clientWidth;
			viewH = el.clientHeight;
			fonts = readFonts(m);
			ready = true;
		});
	});
	// Each link's first real list replaces placeholders that have no activity. Rank again then, not on every stream update.
	let previousLayoutKey = "";
	const layoutKey = $derived(JSON.stringify([viewW, viewH, activeOnly, showPastRoles,
		app.servers.map(s => [s.id, !!app.links[s.id]?.listed]),
	]));
	const graph: Graph = $derived.by(() => {
		void fontGen;
		if (!ready) return EMPTY_GRAPH;
		const previous = previousLayoutKey === layoutKey ? prev ?? undefined : undefined;
		return fitGraph(servers, { widths: widthOf, pins, activeOnly, showPastRoles, previous }, viewW, viewH);
	});
	/** Every subagent card across open sessions (including finished ones hidden on canvas), for detail modals and hidden counts. */
	const allRoles = $derived(allRoleCards(servers));
	const hiddenRoleCount = $derived.by(() => {
		if (!ready || activeOnly || showPastRoles) return 0;
		let n = 0;
		for (const id of allRoles.keys()) {
			if (!graph.cards.has(id)) n++;
		}
		return n;
	});

	/** Reduced motion: no sparks (SMIL, which CSS cannot stop), cards and the view go straight to their place. */
	const motion = $derived(!app.prefs.isReducedMotion);

	// ---- view: pan and zoom ----
	let view = $state({ k: 1, x: 24, y: 24 });
	// Snap only at rest so text stays crisp without stepping through a glide.
	let viewMoving = $state(false);
	const zoomedOut = $derived(view.k < 0.68);
	const viewX = $derived(viewMoving ? view.x : Math.round(view.x));
	const viewY = $derived(viewMoving ? view.y : Math.round(view.y));
	let wheelTimer: ReturnType<typeof setTimeout> | undefined;
	let coast: { x: number; y: number } | null = null;
	function syncViewMotion() {
		const active = !!goal || !!coast || panning || (!!pinch && fingers.size === 2) || wheelTimer !== undefined;
		if (viewMoving !== active) viewMoving = active;
	}
	/** Until the user pans, zooms or moves a card, the view keeps fitting the graph as it grows (the subagents arrive later). */
	let touched = false;
	/** The frame loop that moves cards, lines and the view (running only while something moves). */
	let raf = 0;
	let last = 0;
	/**
	 * Where the view is gliding to (fit, a zoom step), or null while the hand moves it directly (drag, pinch, a trackpad).
	 * A zoom step keeps the graph point under the pointer still: it springs the scale only and places x, y around it.
	 */
	let goal: { k: number; x: number; y: number; at?: { cx: number; cy: number; px: number; py: number } } | null = null;
	const vel = { k: 0, x: 0, y: 0 };
	/** The hand takes the view: any glide stops where it is. */
	const hold = () => {
		coast = null;
		goal = null;
		vel.k = vel.x = vel.y = 0;
	};
	let fitted = false;
	let overview = false;
	/** F and the button: keep the whole-graph overview even on phones until the user pans or zooms. */
	const refit = () => {
		overview = true;
		touched = false;
		fit();
	};
	function fit() {
		coast = null;
		if (!viewEl) return;
		const to = frameGraph(graph, viewEl.clientWidth, viewEl.clientHeight, viewport.phone, overview);
		// the first fit places the view; later ones (the graph grew, F, the button) glide there
		if (!fitted || !motion) view = to;
		else {
			goal = to;
			kick();
		}
		fitted = true;
	}
	$effect.pre(() => {
		void graph;
		void viewW;
		void viewH;
		if (ready && !touched && graph.cards.size && viewEl) untrack(fit);
	});
	// the window or the sidebar changes the view's size: the layout and the fit follow (until the user takes the view)
	$effect(() => {
		if (!viewEl) return;
		const el = viewEl;
		const ro = new ResizeObserver(() => {
			if (el.clientWidth !== viewW) viewW = el.clientWidth;
			if (el.clientHeight !== viewH) viewH = el.clientHeight;
		});
		ro.observe(el);
		return () => ro.disconnect();
	});
	const MAX_ZOOM = 2;
	// A full overview may be below the manual floor. Zoom back in one step at a time, without a jump.
	const clampK = (k: number, from = view.k) => Math.min(MAX_ZOOM, Math.max(Math.min(MIN_ZOOM, from), k));
	/** Zoom right now about a point (a pinch: the fingers lead, nothing may lag behind them). */
	const zoomAt = (k: number, cx: number, cy: number) => {
		touched = true;
		hold();
		const nk = clampK(k);
		view = { k: nk, x: cx - ((cx - view.x) / view.k) * nk, y: cy - ((cy - view.y) / view.k) * nk };
	};
	/** One step of the zoom: a wheel notch, the +/- keys and buttons. Steps in a row add up while it glides. */
	const ZOOM_STEP = 1.2;
	function zoomStep(f: number, cx: number, cy: number) {
		coast = null;
		touched = true;
		const from = goal?.k ?? view.k;
		const nk = clampK(from * f, from);
		const px = (cx - view.x) / view.k, py = (cy - view.y) / view.k;
		if (!motion) return void (view = { k: nk, x: cx - px * nk, y: cy - py * nk });
		goal = { k: nk, x: cx - px * nk, y: cy - py * nk, at: { cx, cy, px, py } };
		kick();
	}
	const zoomBy = (f: number) => viewEl && zoomStep(f, viewEl.clientWidth / 2, viewEl.clientHeight / 2);
	function wheel(e: WheelEvent) {
		e.preventDefault();
		clearTimeout(wheelTimer);
		wheelTimer = setTimeout(() => {
			wheelTimer = undefined;
			syncViewMotion();
		}, 100);
		syncViewMotion();
		const r = viewEl!.getBoundingClientRect();
		// a mouse wheel zooms; so does a pinch on a trackpad (it arrives as ctrl + wheel). Two fingers on a trackpad scroll.
		const [cx, cy] = [e.clientX - r.left, e.clientY - r.top];
		if (e.ctrlKey || e.metaKey) zoomAt(view.k * Math.exp(-e.deltaY / 300), cx, cy);
		// one notch, one step of the +/- buttons; units differ between browsers, the direction does not
		else if (isMouseWheel(e)) zoomStep(ZOOM_STEP ** -Math.sign(e.deltaY), cx, cy);
		else {
			touched = true;
			hold();
			view = { ...view, x: view.x - e.deltaX, y: view.y - e.deltaY };
		}
	}

	// ---- motion: cards and the view ease to where the layout puts them instead of jumping ----
	/**
	 * Where each card is drawn now, and how fast it moves. The layout (`graph`) says where it belongs; a spring carries it
	 * there, so a chat that starts working, a column that re-sorts or a subagent that arrives slides into place.
	 */
	const shown = new Map<string, { x: number; y: number; h: number; vx: number; vy: number; vh: number }>();
	/** Bumped once per animation frame: what reads `at()` redraws. */
	let frame = $state(0);
	/** The animation clock (performance.now), advanced each frame. */
	let clock = $state(typeof performance === "object" ? performance.now() : 0);

	/*
	 * Growth: a branch grows from left to right. A line draws itself out of the card it leaves, and the card at its end
	 * fades in as the line reaches it, column after column (graph.ts `growthPlan`). Leaving is the reverse: the rightmost
	 * fades first and its line pulls back into the card it came from (`leavePlan`); until then the card stays drawn as a
	 * ghost (not clickable). Opening the view shows the whole graph at once: growth is for what changes while it is open.
	 */
	const GROW = { lead: 70, draw: 480, fade: 360 };
	const LEAVE = { fade: 240, retract: 320 };
	/** When each card starts to fade in, and each line to draw (ms, on `clock`). */
	const born = new Map<string, number>();
	const edgeBorn = new Map<string, number>();
	/** The fade-in each card was given and the draw time of each line (opening is quicker). */
	const fadeOf = new Map<string, number>();
	const drawOf = new Map<string, number>();
	let ghostCards = $state<Card[]>([]);
	let ghostEdges = $state<Edge[]>([]);
	const leaveAt = new Map<string, number>();
	const leaveEdgeAt = new Map<string, number>();
	let prev: Graph | null = null;
	let growUntil = 0;
	// before the DOM updates: a new card must not show for one frame before its plan hides it
	$effect.pre(() => {
		if (!ready) return;
		const g = graph;
		untrack(() => {
			const now = performance.now();
			const opening = !prev;
			const timing = GROW;
			const edgeIds = new Set(g.edges.map((e) => e.id));
			// back before it finished leaving: it is simply there again
			if (ghostCards.some((c) => g.cards.has(c.id))) ghostCards = ghostCards.filter((c) => !g.cards.has(c.id));
			if (ghostEdges.some((e) => edgeIds.has(e.id))) ghostEdges = ghostEdges.filter((e) => !edgeIds.has(e.id));
			let needsTick = !!goal || ghostCards.length > 0 || ghostEdges.length > 0;
			if (motion && !opening) {
				const plan = growthPlan(g, (id) => born.get(id), (id) => edgeBorn.has(id), now, timing);
				for (const [id, t] of plan.cards) {
					born.set(id, t);
					fadeOf.set(id, timing.fade);
					if (t + timing.fade > growUntil) growUntil = t + timing.fade;
					needsTick = true;
				}
				for (const [id, t] of plan.edges) {
					edgeBorn.set(id, t);
					drawOf.set(id, timing.draw);
					if (t + timing.draw > growUntil) growUntil = t + timing.draw;
					needsTick = true;
				}
			} else {
				for (const id of g.cards.keys()) if (!born.has(id)) born.set(id, -Infinity);
				for (const e of g.edges) if (!edgeBorn.has(e.id)) edgeBorn.set(e.id, -Infinity);
			}
			// what left the layout leaves the screen right to left
			if (prev && motion) {
				const goneCards = [...prev.cards.values()].filter((c) => !g.cards.has(c.id));
				const goneEdges = prev.edges.filter((e) => !edgeIds.has(e.id) && prev!.cards.has(e.from) && prev!.cards.has(e.to));
				if (goneCards.length || goneEdges.length) {
					const plan = leavePlan(new Set(goneCards.map((c) => c.id)), goneEdges, now, LEAVE);
					for (const [id, t] of plan.cards) {
						leaveAt.set(id, t);
						if (t + LEAVE.fade > growUntil) growUntil = t + LEAVE.fade;
					}
					for (const [id, t] of plan.edges) {
						leaveEdgeAt.set(id, t);
						if (t + LEAVE.retract > growUntil) growUntil = t + LEAVE.retract;
					}
					ghostCards = [...ghostCards, ...goneCards];
					// a line keeps its ends drawn: a gone card from this snapshot, a staying one from the layout
					ghostEdges = [...ghostEdges, ...goneEdges];
					needsTick = true;
				}
			}
			const ghostCardIds = ghostCards.length ? new Set(ghostCards.map((c) => c.id)) : null;
			for (const id of born.keys()) if (!g.cards.has(id) && !ghostCardIds?.has(id)) born.delete(id);
			for (const id of edgeBorn.keys()) if (!edgeIds.has(id)) {
				edgeBorn.delete(id);
				drawOf.delete(id);
			}
			for (const c of g.cards.values()) {
				const s = shown.get(c.id);
				if (!s) shown.set(c.id, { x: c.x, y: c.y, h: c.h, vx: 0, vy: 0, vh: 0 });
				else if (s.x !== c.x || s.y !== c.y || s.h !== c.h) needsTick = true;
			}
			for (const id of shown.keys()) if (!g.cards.has(id) && !ghostCardIds?.has(id)) shown.delete(id);
			previousLayoutKey = layoutKey;
			prev = g;
			if (needsTick || now < growUntil) kick();
		});
	});
	const ghostById = $derived(new Map(ghostCards.map((c) => [c.id, c])));
	const ghostEdgeIds = $derived(new Set(ghostEdges.map((e) => e.id)));
	let pulses = $state<PeerPulse[]>([]);
	const spawnByPair = $derived(new Map(graph.edges.filter((e) => e.kind === "spawn").map((e) => [pairKey(e.from, e.to), e])));
	const orderedEdges = $derived.by(() => {
		const idle: Edge[] = [];
		const held: Edge[] = [];
		const liveFlow: Edge[] = [];
		for (const x of graph.edges) {
			if (x.live) liveFlow.push(x);
			else if (x.held) held.push(x);
			else idle.push(x);
		}
		return [...idle, ...held, ...liveFlow, ...ghostEdges];
	});
	const allCards = $derived([...graph.cards.values(), ...ghostCards]);
	/** A card where it is drawn this frame (the layout's place once it has settled). */
	function at(c: Card): Card {
		void frame;
		const s = shown.get(c.id);
		return s ? { ...c, x: s.x, y: s.y, h: s.h } : c;
	}
	const clamp01 = (x: number) => (x <= 0 ? 0 : x >= 1 ? 1 : x);
	const easeOutCubic = (t: number) => 1 - (1 - clamp01(t)) ** 3;
	/** How far a card has come in (0 hidden, 1 there), or how much of it is left while it leaves. */
	function presence(id: string): number {
		const lv = leaveAt.get(id);
		if (lv !== undefined && ghostById.has(id)) return 1 - easeOutCubic((clock - lv) / LEAVE.fade);
		const b = born.get(id);
		if (b === undefined || b === -Infinity) return 1;
		return easeOutCubic((clock - b) / (fadeOf.get(id) ?? GROW.fade));
	}
	/** How much of a line is drawn: it grows out of its first card, and pulls back into it when it leaves. */
	function reach(e: Edge, ghost: boolean): number {
		if (ghost) {
			const lv = leaveEdgeAt.get(e.id);
			return lv === undefined ? 0 : 1 - clamp01((clock - lv) / LEAVE.retract) ** 2;
		}
		const b = edgeBorn.get(e.id);
		if (b === undefined || b === -Infinity) return 1;
		return easeOutCubic((clock - b) / (drawOf.get(e.id) ?? GROW.draw));
	}
	/** Something still grows or leaves: the frame loop keeps going. */
	function growing(now: number): boolean {
		let busy = false;
		for (const [id, b] of born) if (b > -Infinity && now < b + (fadeOf.get(id) ?? GROW.fade)) busy = true;
		for (const [id, b] of edgeBorn) if (b > -Infinity && now < b + (drawOf.get(id) ?? GROW.draw)) busy = true;
		if (ghostCards.length || ghostEdges.length) {
			const cards = ghostCards.filter((c) => now < (leaveAt.get(c.id) ?? 0) + LEAVE.fade);
			const edges = ghostEdges.filter((e) => now < (leaveEdgeAt.get(e.id) ?? 0) + LEAVE.retract);
			if (cards.length !== ghostCards.length) {
				for (const c of ghostCards) if (!cards.includes(c)) {
					leaveAt.delete(c.id);
					born.delete(c.id);
					if (!graph.cards.has(c.id)) shown.delete(c.id);
				}
				ghostCards = cards;
			}
			if (edges.length !== ghostEdges.length) {
				for (const e of ghostEdges) if (!edges.includes(e)) leaveEdgeAt.delete(e.id);
				ghostEdges = edges;
			}
			busy ||= cards.length > 0 || edges.length > 0;
		}
		if (pulses.length) {
			const next = prunePulses(
				pulses,
				now,
				(p) => {
					const ca = graph.cards.get(p.from);
					const cb = graph.cards.get(p.to);
					if (!ca || !cb) return null;
					const spawnEdge = spawnByPair.get(pairKey(p.from, p.to));
					const ga = spawnEdge ? (graph.cards.get(spawnEdge.from) ?? ca) : ca;
					const gb = spawnEdge ? (graph.cards.get(spawnEdge.to) ?? cb) : cb;
					return { lengthPx: edgeLength(ga, gb, "direct"), hasSpawnEdge: !!spawnEdge };
				},
				motion,
			);
			if (next.length !== pulses.length) pulses = next;
			busy ||= next.length > 0;
		}
		return busy;
	}
	function kick() {
		if (raf || typeof requestAnimationFrame !== "function") return;
		last = performance.now();
		raf = requestAnimationFrame(tick);
	}
	const near = (a: number, b: number, v: number, eps: number) => Math.abs(a - b) < eps && Math.abs(v) < eps * 10;
	function tick(now: number) {
		// a frame late (a busy tab, the window in the background) moves at most 50ms: no leap across the canvas
		const dt = Math.min(0.05, (now - last) / 1000);
		last = now;
		let moving = false;
		let cardMoved = false;
		for (const [id, s] of shown) {
			const c = graph.cards.get(id);
			if (!c) continue; // a ghost: it stays where it was while it leaves
			if (s.x === c.x && s.y === c.y && s.h === c.h && s.vx === 0 && s.vy === 0 && s.vh === 0) continue;
			cardMoved = true;
			// the card under the hand, or no motion wanted: exactly where it belongs
			if (!motion || dragging === id) {
				Object.assign(s, { x: c.x, y: c.y, h: c.h, vx: 0, vy: 0, vh: 0 });
				continue;
			}
			[s.x, s.vx] = springStep(s.x, s.vx, c.x, dt);
			[s.y, s.vy] = springStep(s.y, s.vy, c.y, dt);
			[s.h, s.vh] = springStep(s.h, s.vh, c.h, dt);
			if (near(s.x, c.x, s.vx, 0.05) && near(s.y, c.y, s.vy, 0.05) && near(s.h, c.h, s.vh, 0.05)) Object.assign(s, { x: c.x, y: c.y, h: c.h, vx: 0, vy: 0, vh: 0 });
			else moving = true;
		}
		if (goal) {
			const g = goal;
			if (g.at) {
				const [k, vk] = springStep(view.k, vel.k, g.k, dt);
				vel.k = vk;
				view = { k, x: g.at.cx - g.at.px * k, y: g.at.cy - g.at.py * k };
				if (near(k, g.k, vk, 0.0005)) view = { k: g.k, x: g.x, y: g.y };
			} else {
				let k, x, y;
				[k, vel.k] = springStep(view.k, vel.k, g.k, dt);
				[x, vel.x] = springStep(view.x, vel.x, g.x, dt);
				[y, vel.y] = springStep(view.y, vel.y, g.y, dt);
				view = near(k, g.k, vel.k, 0.0005) && near(x, g.x, vel.x, 0.1) && near(y, g.y, vel.y, 0.1) ? { k: g.k, x: g.x, y: g.y } : { k, x, y };
			}
			if (view.k === g.k && view.x === g.x && view.y === g.y) hold();
			else moving = true;
		}
		if (coast && !motion) coast = null;
		if (coast) {
			const [dx, x] = coastStep(coast.x, dt);
			const [dy, y] = coastStep(coast.y, dt);
			if (dx || dy) view = { ...view, x: view.x + dx, y: view.y + dy };
			coast = Math.hypot(x, y) < 8 ? null : { x, y };
			if (coast) moving = true;
		}
		syncViewMotion();
		if (growUntil > 0 || ghostCards.length || ghostEdges.length || pulses.length) {
			clock = now;
			const still = growing(now);
			if (still) moving = true;
			else growUntil = 0;
		}
		if (cardMoved) frame++;
		raf = moving ? requestAnimationFrame(tick) : 0;
	}
	onMount(() => {
		const stopFonts = onFontsLoaded(() => {
			whenWidthCache.clear();
			widthCache.clear();
			if (measure) fonts = readFonts(measure);
			fontGen++;
		});
		const stopPeers = graphRuns.onPeer((server, ev) => {
			const now = performance.now();
			pulses = recordPulse(
				pulses,
				{ server, from: `s:${server}/${ev.from}`, to: `s:${server}/${ev.to}`, kind: ev.kind, group: ev.group },
				now,
			);
			clock = now;
			kick();
		});
		return () => {
			clearTimeout(wheelTimer);
			clearTimeout(menuTimer);
			cancelAnimationFrame(raf);
			raf = 0;
			stopFonts();
			stopPeers();
		};
	});


	// ---- pointer: pan the background, drag a card, click / double click a chat ----
	let hover = $state<string | null>(null);
	let selected = $state<string | null>(null);
	/** The chat the quick look shows (the store keeps it: it opens that chat on its server under the dialog). */
	async function popOut() {
		try {
			await detachGraph();
			app.toggleGraph(false);
		} catch {
			app.toast(t("그래프 창을 열 수 없습니다. 팝업 허용 여부를 확인하세요."), "error");
		}
	}
	const quick = $derived(app.graphPeek);
	const peek = (server: string, session: string) => void app.peekChat(server, session);
	/** The server, provider, model or subagent card whose details are open. */
	let detail = $state<string | null>(null);
	/** Back walks through the cards looked at in the details, and from a chat opened there back to them. */
	const trail = backTrail({
		place: () => detail,
		key: (p) => p,
		restore: (p) => showDetail(p),
		usable: (p) => graph.cards.has(p) || allRoles.has(p),
	});
	function showDetail(id: string) {
		detail = id;
		selected = graph.cards.has(id) ? id : null;
	}
	/** Open a session from the graph canvas or GraphDetail according to `prefs.graphClick` (inverted when `mod` is held). */
	let windowMenu: ReturnType<typeof RowMenu> | undefined = $state();
	let menuCard = $state<string | null>(null);
	onMount(() => detached ? watchWindows() : undefined);
	const popupError = () => app.toast(t("세션 창을 열 수 없습니다"), "error");
	function separateCard(c: Card) {
		if (c.session) void routeWindow("open", { server: c.server, session: c.session.id }).then(ok => { if (!ok) popupError(); });
	}
	function sessionMenu(e: MouseEvent) {
		const el = (e.target as Element).closest<HTMLElement>("[data-card]");
		const card = graph.cards.get(el?.dataset.card ?? "");
		if (el && card?.session) contextAt(e, el, (pt) => openCardMenu(card, pt));
	}
	function openCardMenu(card: Card, pt: Point) {
		if (!card.session) return;
		const { server, session } = card;
		const items = sessionActions(server, session.id, popupError);
		// The detached graph only observes lists. The main window owns dialogs and close safeguards.
		function manage(action: "settings" | "close") {
			if (!detached) manageSession(server, session.id, action);
			else if (!requestChat(server, session.id, action)) app.toast(t("메인 창이 닫혀 있습니다"), "error");
		}
		items.push(
			{ icon: "settings", label: t("세션 설정"), title: "", run: () => manage("settings") },
			{ icon: "x", label: t("닫기"), footer: true, title: t("닫기 (/resume 으로 다시 열기)"), run: () => manage("close") },
		);
		selected = card.id;
		windowMenu?.openAt(pt, card.id, items);
	}
	function openSessionFromGraph(server: string, sessionId: string, mod: boolean) {
		if (inWindow(server, sessionId)) {
			void routeWindow("open", {server, session:sessionId}).then(ok => { if (!ok) popupError(); });
			return;
		}
		if (detached) {
			if (!requestChat(server, sessionId)) app.toast(t("메인 창이 닫혀 있습니다"), "error");
			return;
		}
		const closed = Boolean(app.sessionAny(sessionId, server)?.closed);
		if (resolveSessionOpen(app.prefs.graphClick, mod, { closed }) === "open") {
			app.graphFrom = null;
			app.graphOpen = false;
			app.closePeek();
			void app.openAnyOn(server, sessionId);
		} else {
			peek(server, sessionId);
		}
	}
	/** A click (or Enter) on a card: a chat follows `prefs.graphClick` (inverted by `mod`), any other card opens its details. */
	function openCard(c: Card, mod = false) {
		if (c.kind === "session") openSessionFromGraph(c.server, c.session!.id, mod);
		else detail = c.id;
	}
	/** card: the one being moved (mouse or pen only); tapped: the one under the pointer, which a click selects */
	let drag: { x: number; y: number; vx: number; vy: number; card: string | null; tapped: string | null; cx: number; cy: number; moved: boolean; held: boolean } | null = null;
	let menuTimer: ReturnType<typeof setTimeout> | undefined;
	let dragging = $state<string | null>(null);
	let panning = $state(false);
	/** Ctrl (⌘ on a Mac) held with the click: go to the chat instead of looking at it. */
	const goKey = (e: { ctrlKey: boolean; metaKey: boolean }) => (isMac ? e.metaKey : e.ctrlKey);

	/** Fingers on the canvas: two make a pinch, which zooms about their midpoint and pans with it. */
	const fingers = new Map<number, { x: number; y: number }>();
	let pinch: { d: number; mx: number; my: number } | null = null;
	const pinchOf = () => {
		const [a, b] = [...fingers.values()];
		return { d: Math.hypot(a!.x - b!.x, a!.y - b!.y) || 1, mx: (a!.x + b!.x) / 2, my: (a!.y + b!.y) / 2 };
	};

	const samples: { x: number; y: number; time: number }[] = [];
	function samplePan(e: PointerEvent) {
		samples.push({ x: e.clientX, y: e.clientY, time: e.timeStamp });
		while (samples[0]!.time < e.timeStamp - 80) samples.shift();
	}
	function releasePan(e: PointerEvent) {
		const first = samples[0], end = samples.at(-1);
		// A pause before release means the user stopped deliberately.
		if (!motion || !first || !end || end.time <= first.time || e.timeStamp - end.time > 50) return;
		const dx = end.x - first.x, dy = end.y - first.y;
		const scale = Math.min(1000 / (end.time - first.time), 2500 / Math.hypot(dx, dy));
		if (Math.hypot(dx, dy) * scale < 8) return;
		hold();
		coast = { x: dx * scale, y: dy * scale };
		kick();
	}

	const cardAt = (target: EventTarget | null) => (target as HTMLElement | null)?.closest<HTMLElement>("[data-card]")?.dataset.card ?? null;
	function down(e: PointerEvent) {
		if (coast) {
			coast = null;
			syncViewMotion();
		}
		if (e.button !== 0 || (e.target as HTMLElement).closest(".panel, .empty, .restore-pin")) return;
		clearTimeout(menuTimer);
		samples.length = 0;
		if (settingsOpen) settingsOpen = false;
		canvasFocused = false;
		if (e.pointerType === "touch") {
			fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
			if (fingers.size === 2) {
				// the second finger turns the drag into a pinch; nothing is clicked or moved
				drag = null;
				dragging = null;
				panning = false;
				pinch = pinchOf();
				syncViewMotion();
				viewEl!.setPointerCapture(e.pointerId);
				return;
			}
			if (fingers.size > 2) return;
		}
		// a finger on a card pans like one on the background: on a phone the canvas is mostly cards
		const id = e.pointerType === "touch" ? null : cardAt(e.target);
		const tapped = cardAt(e.target);
		const c = id ? graph.cards.get(id) : undefined;
		drag = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y, card: id, tapped, cx: c?.x ?? 0, cy: c?.y ?? 0, moved: false, held: false };
		if (e.pointerType === "touch" && tapped && graph.cards.get(tapped)?.session) {
			menuTimer = setTimeout(() => {
				if (!drag || drag.moved || drag.tapped !== tapped) return;
				drag.held = true;
				buzz();
			}, HOLD_MS);
		}
		if (!id) {
			hold(); // a press on the background stops a glide where it is
			syncViewMotion();
			samplePan(e);
		}
		try {
			viewEl!.setPointerCapture(e.pointerId);
		} catch {
			/* a pointer already gone (a synthetic or cancelled one): no capture needed */
		}
	}
	function move(e: PointerEvent) {
		if (fingers.has(e.pointerId)) fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
		if (pinch && fingers.size === 2) {
			const now = pinchOf();
			const r = viewEl!.getBoundingClientRect();
			view = { ...view, x: view.x + now.mx - pinch.mx, y: view.y + now.my - pinch.my };
			zoomAt((view.k * now.d) / pinch.d, now.mx - r.left, now.my - r.top);
			pinch = now;
			return;
		}
		if (!drag) {
			if (e.pointerType === "mouse") hover = cardAt(e.target);
			return;
		}
		// let go where no pointerup reached us: end a pan or card move, and a press that never moved is not a click
		if (released(e)) {
			if (drag.moved) up(e);
			else drag = null;
			return;
		}
		if (!drag.card) samplePan(e);
		const slop = e.pointerType === "touch" ? HOLD_SLOP : 3;
		if (!drag.moved && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) > slop) {
			clearTimeout(menuTimer);
			drag.moved = true;
			touched = true;
			if (drag.card) dragging = drag.card;
			else {
				panning = true;
				syncViewMotion();
			}
		}
		if (!drag.moved) return;
		if (drag.card) {
			pins = { ...pins, [drag.card]: { x: drag.cx + (e.clientX - drag.x) / view.k, y: drag.cy + (e.clientY - drag.y) / view.k } };
			kick(); // the dragged card follows the hand this frame, the cards it pushes ease along
		}
		else view = { ...view, x: drag.vx + e.clientX - drag.x, y: drag.vy + e.clientY - drag.y };
	}
	let previousTap: string | null = null;
	let doubleTarget: string | null = null;
	function up(e: PointerEvent) {
		clearTimeout(menuTimer);
		const last = previousTap;
		previousTap = doubleTarget = null;
		fingers.delete(e.pointerId);
		if (pinch) {
			// the pinch ends with its first lifted finger; the other does not start a pan
			if (!fingers.size) pinch = null;
			syncViewMotion();
			return;
		}
		const d = drag;
		drag = null;
		panning = false;
		if (d?.moved && !d.card && e.type === "pointerup") releasePan(e);
		syncViewMotion();
		if (dragging) {
			const pin = pins[dragging];
			if (pin) pins = moveGraphPin(dragging, pin, pins);
			dragging = null;
		}
		if (!d || d.moved || e.type === "pointercancel") return;
		const c = d.tapped ? graph.cards.get(d.tapped) : undefined;
		selected = c?.id ?? null;
		if (!c) return;
		// Pointer capture belongs to the canvas. Only a stationary hold opens a menu on release,
		// never a pan, pinch, cancelled press, or the tap that opens the chat.
		if (d.held && c.session) {
			swallowClick();
			openCardMenu(c, { x: d.x, y: d.y, touch: true });
			return;
		}
		// Pointer capture sends native dblclick to .view, not the card. Require two taps on the same card.
		if ((detached || e.shiftKey) && c.kind === "session") {
			previousTap = c.id;
			if (last === c.id) doubleTarget = c.id;
			viewEl?.closest("section")?.focus({ preventScroll: true });
			return;
		}
		// a click opens the chat per `prefs.graphClick` (Ctrl/⌘ + click does the opposite); other cards open details
		openCard(c, goKey(e));
	}
	function restoreCard(id: string) {
		pins = resetGraphPin(id, pins);
		selected = id;
		viewEl?.closest("section")?.focus({ preventScroll: true });
	}
	function arrange() {
		pins = {};
		writeGraphPins(pins);
	}
	function key(e: KeyboardEvent) {
		if (e.ctrlKey || e.metaKey || e.altKey) return;
		if (quick || detail || menuCard) return; // let the menu or dialog handle keys first
		const target = e.target as HTMLElement | null;
		// Close the settings panel on Escape even when focus sits on its button.
		if (e.key === "Escape" && settingsOpen && !target?.closest("input, textarea")) {
			e.preventDefault();
			settingsOpen = false;
			// focus inside the panel would vanish with it, and the graph's keys with the focus
			if (target?.closest(".panel")) viewEl?.closest("section")?.focus({ preventScroll: true });
			return;
		}
		if (target?.closest("input, textarea, button, summary")) return;
		const c = selected ? graph.cards.get(selected) : undefined;
		if (c && pins[c.id] && e.key === "Home") {
			e.preventDefault();
			restoreCard(c.id);
		} else if (c?.session && (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10"))) {
			const r = viewEl?.querySelector(".card.sel")?.getBoundingClientRect();
			if (r) {
				e.preventDefault();
				openCardMenu(c, { x: r.left + 12, y: r.bottom, key: true });
			}
		} else if (e.key === "Escape") {
			if (selected) {
				e.preventDefault();
				selected = null;
			}
		} else if (e.key === "ArrowUp" || e.key === "ArrowDown" || e.key === "ArrowLeft" || e.key === "ArrowRight") {
			e.preventDefault();
			coast = null;
			const dir = e.key === "ArrowUp" ? "up" : e.key === "ArrowDown" ? "down" : e.key === "ArrowLeft" ? "left" : "right";
			const next = neighborCard(graph, selected, dir);
			if (next) {
				hover = null;
				canvasFocused = true;
				selected = next;
				const card = graph.cards.get(next);
				if (card && viewEl) {
					const base = goal ?? view;
					const sx = base.x + card.x * base.k;
					const sy = base.y + card.y * base.k;
					const padX = (card.w * base.k) / 2 + 24;
					const padY = (card.h * base.k) / 2 + 24;
					let nx = base.x;
					let ny = base.y;
					if (sx < padX) nx += padX - sx;
					else if (sx > viewEl.clientWidth - padX) nx -= sx - (viewEl.clientWidth - padX);
					if (sy < padY) ny += padY - sy;
					else if (sy > viewEl.clientHeight - padY) ny -= sy - (viewEl.clientHeight - padY);
					if (nx !== base.x || ny !== base.y) {
						touched = true;
						if (!motion) view = { k: base.k, x: nx, y: ny };
						else {
							goal = { k: base.k, x: nx, y: ny };
							kick();
						}
					}
				}
			}
		} else if (e.key === "Enter" && c) {
			e.preventDefault();
			if (detached && e.shiftKey && c.session) separateCard(c);
			else openCard(c, e.shiftKey);
		} else if (e.key === "f") refit();
		else if (e.key === "+" || e.key === "=") zoomBy(ZOOM_STEP);
		else if (e.key === "-") zoomBy(1 / ZOOM_STEP);
	}

	// ---- focus: the cards a pointer is about stand out, the rest steps back ----
	let canvasFocused = $state(false);
	const highlighted = $derived(hover ?? (canvasFocused ? selected : null));
	const focus = $derived(highlighted && !dragging && graph.cards.has(highlighted) ? related(graph, highlighted) : null);

	/**
	 * Marquee overflow only applies while a card is hovered (`.card:hover .fl[data-over]`), so measure only the hovered
	 * card's `.fl` elements instead of attaching hundreds of ResizeObservers when opening a large graph.
	 */
	$effect(() => {
		const id = hover;
		if (!id || !viewEl) return;
		void graph;
		const el = viewEl;
		const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(id) : id.replace(/["\\]/g, "\\$&");
		const cardEl = el.querySelector<HTMLElement>(`[data-card="${escaped}"]`);
		if (!cardEl) return;
		const nodes = cardEl.querySelectorAll<HTMLElement>(".fl");
		const measured: { node: HTMLElement; over: boolean; dur: string }[] = [];
		for (const node of nodes) {
			const mq = node.querySelector<HTMLElement>(".mq");
			if (!mq) continue;
			const over = node.scrollWidth > node.clientWidth + 1 || mq.offsetWidth > node.clientWidth + 1;
			measured.push({ node, over, dur: over ? `${Math.max(6, (mq.offsetWidth + 32) / 40)}s` : "" });
		}
		for (const r of measured) {
			if (r.over) {
				r.node.dataset.over = "";
				r.node.style.setProperty("--mq-d", r.dur);
			} else delete r.node.dataset.over;
		}
	});

	// ---- text ----
	let now = $state(Date.now());
	$effect(() => visibleClock(30_000)(value => { now = value; }));
	/** Cards at rest step back with the lines into them (`quietCards`), unless the pointer is on them or what they belong to. */
	const quiet = $derived(quietCards(graph, now));
	const faded = (id: string) => quiet.has(id) && !focus?.has(id) && selected !== id;
	/** What a model card says it comes from: its account for an agent CLI ("me@x.com"; the CLI is the card above), else its maker, else its connection's name. */
	const modelSource = (c: Card) => c.account ?? (c.brand ? BRAND_LABEL[c.brand] : (c.provider ? providerDisplayName(app.links[c.server]?.providers ?? [], c.provider) : "")); // not `graph`: widths are measured while it is built
	const linkOf = (c: Card) => {
		if (app.links[c.server]?.conn) return app.links[c.server];
		const id = c.servers?.find((s) => app.links[s]?.conn);
		return id ? app.links[id] : app.links[c.server];
	};
	/** The mark the owner picked for a model on any server sharing it, if any. */
	const iconOf = (server: string, provider: string | undefined, id: string, serversList?: string[]) => {
		if (!id) return undefined;
		const key = `${provider ?? ""}\u0000${id}`;
		const hit = app.links[server]?.modelByKey.get(key)?.icon;
		if (hit || !serversList) return hit;
		for (const s of serversList) {
			const x = app.links[s]?.modelByKey.get(key)?.icon;
			if (x) return x;
		}
		return undefined;
	};
	// A single visible-window timer. This value never participates in graph layout or the 30s quiet-card pass.
	let runNow = $state(Date.now());
	const ticking = $derived.by(() => {
		for (const c of graph.cards.values()) if (c.activity === "working" && c.session && app.links[c.server]?.data.runStartedAt[c.session.id]) return true;
		return false;
	});
	$effect(() => ticking ? onSecond(value => { runNow = value; }) : undefined);
	/** On a chat card: what a click does, and the modifier that performs the opposite action. */
	const openHint = $derived(
		detached ? t("더블클릭으로 이동 · Shift + 더블클릭으로 새 창") : app.prefs.graphClick === "open"
			? t("클릭: 대화로 이동 · {key}+클릭: 빠른 보기", { key: isMac ? "⌘" : "Ctrl" })
			: t("클릭: 빠른 보기 · {key}+클릭: 대화로 이동", { key: isMac ? "⌘" : "Ctrl" }),
	);
	/** The same, as rows of the settings panel: what the hand does, and what happens. */
	const controls = $derived.by((): [string, string][] => {
		const mod = isMac ? "⌘" : "Ctrl";
		const open = app.prefs.graphClick === "open";
		return [
			...(detached
				? ([[t("더블클릭"), t("대화로 이동")], [t("Shift + 더블클릭"), t("새 창")]] as [string, string][])
				: ([[t("클릭"), open ? t("대화로 이동") : t("빠른 보기")], [t("{key} + 클릭", { key: mod }), open ? t("빠른 보기") : t("대화로 이동")]] as [string, string][])),
			[t("카드 끌기"), t("위치 옮기기")],
			["Home", t("선택한 카드를 제자리로")],
			["← ↑ ↓ →", t("카드 선택")],
			["Enter", t("선택한 카드 열기")],
			["F", t("전체 보기")],
			["+ / −", t("확대·축소")],
		];
	});
	const detailHint = t("클릭: 자세히 보기");
	const keyHint = $derived(app.prefs.bindings.openGraph ? ` (${formatCombo(app.prefs.bindings.openGraph)})` : "");
</script>

<!-- One line of a card that may not fit: idle it ends in "…" (an id: loses its middle, `.cut`); while the card is hovered,
     one that does not fit flows by and loops back to its start (`marquee` measures it, CSS moves it). -->
{#snippet flow(text: string, mid = false)}
	{#if mid}<span class="cut" use:middle={text}></span>{/if}<span class="track" aria-hidden={mid ? "true" : undefined}><span class="mq">{text}</span><span class="dup" aria-hidden="true">{text}</span></span>
{/snippet}

<!-- A region the keyboard can reach: F fits, +/- zoom, Enter opens the selected card (a chat's quick look, Shift+Enter
     the chat itself; any other card its details). A click on a chat opens its dialog; Ctrl/⌘ + click goes to the chat. -->
<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
<section class="graph" aria-label={t("그래프 뷰")} tabindex="0" onkeydown={key} onfocus={(e) => (canvasFocused = e.currentTarget.matches(":focus-visible"))} onblur={() => (canvasFocused = false)}>
	<header class="head">
		<!-- the app header's extension parts (Header.svelte drops them while this view covers it), so each mounts once -->
		{#if !detached}<ExtensionMount slot="header.start" />{/if}
		<div class="ttl">{t("그래프 뷰")}</div>
		{#if !detached}
			<NavbarItems />
			<ExtensionMount slot="header.end" />
			{#if isDesktopTauri() || (!isTauri() && !viewport.phone)}
				<IconButton icon="pop-out" label={t("그래프 뷰를 새 창에서 열기")} tip onclick={popOut} />
			{/if}
		{/if}
		<IconButton icon="settings" label={t("그래프 설정")} tip class={{ on: settingsOpen || activeOnly }} aria-expanded={settingsOpen} onclick={() => (settingsOpen = !settingsOpen)} />
		{#if !detached || !osDrawsClose()}
			<IconButton icon="x" label={t("그래프 뷰 닫기")} title={t("그래프 뷰 닫기") + (detached ? "" : keyHint)} onclick={() => detached ? closeGraphWindow() : app.toggleGraph(false)} />
		{/if}
	</header>

	<div class="body">
	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<div
		class="view"
		oncontextmenu={sessionMenu}
		ondblclick={(e) => {
			const card = doubleTarget && graph.cards.get(doubleTarget);
			if (card && selected === card.id) {
				if (e.shiftKey) separateCard(card);
				else openCard(card);
			}
			doubleTarget = null;
		}}
		data-own-swipe
		class:panning
		bind:this={viewEl}
		onpointerdown={down}
		onpointermove={move}
		onpointerup={up}
		onpointercancel={up}
		onpointerleave={() => (hover = null)}
		onwheel={wheel}
		style:--grid-fade={clamp01((view.k - 0.5) / 0.5)}
		style:background-size="{24 * view.k}px {24 * view.k}px"
		style:background-position="{viewX}px {viewY}px"
	>
		<div class="world" class:compact={graph.compact} class:zoomedOut style:transform="translate({viewX}px, {viewY}px) scale({view.k})">
			<svg class="edges" aria-hidden="true">
				<defs>
				</defs>
				{#each orderedEdges as e (e.id)}
					{@const ghost = !graph.cards.has(e.from) || !graph.cards.has(e.to) || ghostEdgeIds.has(e.id)}
					{@const ca = graph.cards.get(e.from) ?? ghostById.get(e.from)}
					{@const cb = graph.cards.get(e.to) ?? ghostById.get(e.to)}
					{@const r = reach(e, ghost)}
					{#if ca && cb && r > 0}
						{@const a = at(ca)}
						{@const b = at(cb)}
						{@const on = !focus || (focus.has(e.from) && focus.has(e.to))}
						{@const call = e.kind === "delegate"}
						{@const edgeStyle = call || e.kind === "spawn" || (ca.kind === "server" && cb.kind === "provider") ? "direct" : "elbow"}
						{@const d = edgePath(a, b, r, edgeStyle)}
						{@const full = r >= 1 && !ghost}
						{@const isQuiet = e.kind === "spawn" ? faded(e.to) : faded(e.from) || faded(e.to)}
						{@const idleHide = call && !e.live && faded(e.from) && !(focus && on)}
						<g class="e-{e.kind}" class:live={e.live && !ghost} class:held={!!e.held && !e.live && !ghost} class:dim={!on} class:hot={!!focus && on} class:quiet={on && isQuiet} class:idle-hide={idleHide}>
							<path class="base" {d} style:stroke-width={call && !e.live ? 1.25 + Math.min(2, Math.log2(e.weight) * 0.5) : undefined} />
							{#if call && full}
								<!-- a call points at the subagent: a small level chevron on the card's edge (the line arrives level) -->
								{@const tip = edgeTip(a, b)}
								<path class="tip" d="M{tip.x - 6 * tip.dir} {tip.y - 4.5}L{tip.x} {tip.y}L{tip.x - 6 * tip.dir} {tip.y + 4.5}" />
							{/if}
							{#if e.live && e.kind !== "spawn" && motion && full}
								<!-- work travelling: sparks glide down the line at an even speed (sparkPlan: a long line gets more of them, not
								     faster ones), each fading in as it leaves the card and out as it arrives, a soft two-step tail behind it.
								     Timed on the layout's line, not the easing one, so a card settling does not restart them. -->
								{@const sp = sparkPlan(edgeLength(ca, cb, edgeStyle), call)}
								<g class="moving" transition:glowFade>
								{#each { length: sp.n } as _, i (i)}
									{@const t0 = (-sp.dur * i) / sp.n}
									<g class="spark">
										{#each [[0.16, call ? 3.6 : 3.2, "tail2"], [0.07, call ? 4.6 : 4, "tail"], [0, call ? 2.2 : 1.9, "dot"]] as [lag, rad, part] (part)}
											<circle class={part as string} r={rad as number}>
												<animateMotion dur="{sp.dur}s" begin="{t0 - (lag as number)}s" repeatCount="indefinite" path={d} />
												<animate attributeName="opacity" values="0;1;1;0" keyTimes="0;0.2;0.8;1" dur="{sp.dur}s" begin="{t0 - (lag as number)}s" repeatCount="indefinite" />
											</circle>
										{/each}
									</g>
								{/each}
								</g>
							{/if}
						</g>
					{/if}
				{/each}
				{#if pulses.length}
					<g class="pulses">
						{#each pulses as p (p.key)}
							{@const ca = graph.cards.get(p.from)}
							{@const cb = graph.cards.get(p.to)}
							{#if ca && cb}
								{@const spawnEdge = spawnByPair.get(pairKey(p.from, p.to))}
								{@const hasSpawn = !!spawnEdge}
								{@const reversed = !!spawnEdge && spawnEdge.from === p.to}
								{@const ga = spawnEdge ? (graph.cards.get(spawnEdge.from) ?? ca) : ca}
								{@const gb = spawnEdge ? (graph.cards.get(spawnEdge.to) ?? cb) : cb}
								{@const a = at(ga)}
								{@const b = at(gb)}
								{@const v = pulseVisual(p, clock, edgeLength(ga, gb, "direct"), hasSpawn, motion)}
								{#if !v.done && v.reach > 0 && v.lineOpacity > 0.005}
									{@const on = !focus || (focus.has(p.from) && focus.has(p.to))}
									{@const d = edgePath(a, b, v.reach, "direct")}
									<g class="e-peer" class:solid={v.solid} class:ephemeral={!hasSpawn} class:dim={!on}>
										<path class="base" {d} style:opacity={v.lineOpacity} />
										{#if v.tipOpacity > 0.01 && v.reach >= 0.99}
											{@const tip = reversed ? edgeTip(b, a) : edgeTip(a, b)}
											<path class="tip" d="M{tip.x - 6 * tip.dir} {tip.y - 4.5}L{tip.x} {tip.y}L{tip.x - 6 * tip.dir} {tip.y + 4.5}" style:opacity={v.tipOpacity} />
										{/if}
										{#if v.packetT !== null && motion}
											{@const fade = Math.min(1, v.packetT / 0.12, (1 - v.packetT) / 0.12)}
											{@const tHead = reversed ? 1 - v.packetT : v.packetT}
											{@const tTail = reversed ? Math.min(1, 1 - v.packetT + 0.045) : Math.max(0, v.packetT - 0.045)}
											{@const tTail2 = reversed ? Math.min(1, 1 - v.packetT + 0.095) : Math.max(0, v.packetT - 0.095)}
											{@const pHead = edgePoint(a, b, tHead, "direct")}
											{@const pTail = edgePoint(a, b, tTail, "direct")}
											{@const pTail2 = edgePoint(a, b, tTail2, "direct")}
											<g class="spark" style:opacity={fade}>
												<circle class="tail2" cx={pTail2.x} cy={pTail2.y} r="3.6" />
												<circle class="tail" cx={pTail.x} cy={pTail.y} r="4.5" />
												<circle class="dot" cx={pHead.x} cy={pHead.y} r="2.2" />
											</g>
										{/if}
									</g>
								{/if}
							{/if}
						{/each}
					</g>
				{/if}
			</svg>
			{#each allCards as c (c.id)}
				{@const p = at(c)}
				{@const ghost = !graph.cards.has(c.id)}
				{@const u = presence(c.id)}
				<div
					class="card {c.kind} {c.kind === 'session' ? c.activity : ''}"
					class:down={c.kind === "server" && !c.online}
					class:run={c.kind === "subagent" && !!c.running}
					class:working={!ghost && ((c.kind === "session" && c.activity === "working") || (c.kind === "subagent" && !!c.running))}
					class:asking={!ghost && c.kind === "session" && c.activity === "asking"}
					class:dim={!!focus && !focus.has(c.id)}
					class:quiet={!ghost && faded(c.id)}
					class:sel={selected === c.id}
					class:dragging={dragging === c.id}
					class:ghost
					class:arriving={u < 1}
					data-card={ghost ? undefined : c.id}
					data-tip={ghost ? undefined : c.kind === "session" ? openHint : detailHint}
					style:--in={u}
					style:width="{c.w}px"
					style:height="{p.h}px"
					style:transform="translate({p.x - c.w / 2}px, {p.y - p.h / 2}px)"
				>
					<span class="lead">
						{#if c.kind === "server"}<Icon name="server" />
						{:else if c.kind === "provider"}<Icon name="plug" />
						{:else if c.kind === "model"}<ModelLogo conn={linkOf(c)?.conn} icon={iconOf(c.server, c.provider, c.label, c.servers)} provider={c.provider} model={c.label} size={24} colored />
						{:else if c.kind === "subagent"}<Icon name="bot" />
						{:else}<AgentBadge id={c.session!.id} server={c.server} state={c.activity} size={24} />{/if}
						{#if !ghost && pins[c.id]}
							{@const restore = t("{name} 카드를 제자리로", { name: c.name })}
							<PinMark label={restore} />
							<button class="restore-pin" aria-label={restore} data-tip={restore} onclick={() => restoreCard(c.id)}></button>
						{/if}
					</span>
					{#if c.kind === "server"}
						<span class="nm fl" data-tip={c.label}>{@render flow(c.label)}</span>
						<span class="meta"><span class="give fl mid" data-tip={c.host}>{@render flow(c.host ?? "", true)}</span><i>·</i>{#if c.online}<span>{t("대화 {n}개", { n: c.count })}</span>{:else}<em class="bad">{t("연결 안 됨")}</em>{/if}</span>
					{:else if c.kind === "provider"}
						<span class="nm fl" data-tip={c.name !== c.label && !isAcpProvider(c.label) ? `${c.name} · ${c.label}` : c.name}>{@render flow(c.name)}</span>
						{#if graph.compact}
							{@const counts = metaOf(c).parts.map((p) => p.text).join("·")}
							<span class="meta fl counts" data-tip={counts}>{@render flow(counts)}</span>
						{:else}
							<span class="meta">{#if c.servers && c.servers.length > 1}<span>{t("서버 {n}개", { n: c.servers.length })}</span><i>·</i>{/if}<span>{t("모델 {n}개", { n: c.children.length })}</span><i>·</i><span>{t("대화 {n}개", { n: c.count })}</span></span>
						{/if}
					{:else if c.kind === "model"}
						{@const hint = modelRefHint(c.provider, c.label)}
						{#if c.name === c.label}<span class="nm mono fl mid" data-tip={c.name}>{@render flow(c.name, true)}</span>
						{:else}<span class="nm fl" data-tip={hint ? `${c.name} · ${hint}` : c.account ? `${c.name} · ${c.account}` : c.name}>{@render flow(c.name)}</span>{/if}
						<span class="meta model-load">
							<span class="give fl">{@render flow(modelSource(c))}</span><i>·</i>
							<span>{t("대화 {n}개", { n: c.count })}</span><i>·</i>
							<span class:computing={!!c.workingCount}>{t("실행 중 {n}", { n: c.workingCount ?? 0 })}</span>
						</span>
					{:else if c.kind === "subagent"}
						{@const m = c.model}
						{@const ref = m ? splitModelRef(m.model) : null}
						<span class="nm fl mid" data-tip={c.label}>{@render flow(c.label, true)}</span>
						<span class="meta">
							{#if m}
								<span class="model" data-tip={m.name !== ref?.id ? modelRefHintOf(m.model) || undefined : undefined}>
									<ModelLogo conn={app.links[c.server]?.conn} icon={iconOf(c.server, ref?.provider, ref?.id ?? "")} provider={ref?.provider} model={ref?.id} size={14} colored />
									<span class="mn fl" class:mono={m.name === ref?.id} class:mid={m.name === ref?.id}>{@render flow(m.name, m.name === ref?.id)}</span>
								</span><i>·</i>
							{/if}
							<span>{t("{n}회", { n: c.count })}</span>
							{#if c.free}<i>·</i><span data-tip={t("역할 파일 없이 에이전트가 이름을 정한 서브에이전트입니다. 읽기 전용 도구만 쓰고 작업 내용이 곧 지침입니다")}>{t("즉석")}</span>{/if}
							{#if multiServer}<i>·</i><span>{serverNames.get(c.server) ?? c.server}</span>{/if}
						</span>
						{#if c.running && c.calls?.length}
							<!-- who runs it now (the card says on what model): the newest caller's handle in the working colour -->
							{@const k = c.calls[0]!}
							<span class="doing" in:glowFade={{ delay: 120 }} data-tip={c.calls.map((x) => x.who).join("\n")}>
								<Icon name="fork" /><b class="by fl">{@render flow(k.who)}</b>
								<span class="what">{t("실행 중")}</span>
								{#if c.calls.length > 1}<span class="q" data-tip={t("실행 중 {n}", { n: c.calls.length })}>{t("외 {n}", { n: c.calls.length - 1 })}</span>{/if}
							</span>
						{/if}
					{:else}
						{@const s = c.session!}
						{@const calls = ghost ? undefined : app.links[c.server]?.data.tool[s.id]}
						{@const started = !ghost && c.activity === "working" && app.links[c.server]?.data.running[s.id] ? app.links[c.server]?.data.runStartedAt[s.id] : undefined}
						{@const busy = c.activity === "working" || c.activity === "asking"}
						<span class="nm fl" class:alone={!s.name} class:who={!!s.name} data-tip={c.label}>{@render flow(c.label)}</span>
						{@const separate = inWindow(c.server, s.id)}
						{@const showSource = separate || multiServer || !!c.group}
						{#if showSource}
							<span class="when" class:alone={!s.name && busy}>
								{#if separate}<span class="separate" role="img" aria-label={t("세션 창으로 이동")} data-tip={t("세션 창으로 이동")}><Icon name="pop-out" /></span>{/if}
								{#if c.group}<span class="grp" data-tip={t("그룹 @{name}", { name: c.group })}>@{c.group}</span>{/if}
								{#if c.group && multiServer}<i>·</i>{/if}
								{#if multiServer}<span class="srv" data-tip={serverNames.get(c.server)}>{serverNames.get(c.server) ?? c.server}</span>{/if}
							</span>
						{/if}
						{#if s.name}<span class="title fl" class:dated={!busy} data-tip={sessionTitle(s.title)}>{@render flow(sessionTitle(s.title))}</span>{/if}
						{#if !busy}<span class="age" class:alone={!s.name && !showSource}>{livePast(s.updatedAt, { time: false })}</span>{/if}
						{#if busy}
							<span class="doing" class:ask={c.activity === "asking"} in:glowFade={{ delay: 120 }}>
								{#if c.activity === "asking"}
									<Icon name="alert" /><span class="what">{t("답을 기다립니다")}</span>
								{:else if app.links[c.server]?.data.compacting[s.id]}
									<Icon name="list" /><span class="what">{t("압축 중")}</span>
								{:else if zoomedOut}
									<Icon name="bolt" /><span class="what">{t("실행 중")}</span>
								{:else if calls && calls.length}
									{@const first = calls[0]!}
									{@const label = toolLabel(first.name, first.args)}
									{@const summary = calls.length > 1 ? t("도구 {n}개 실행 중", { n: calls.length }) : toolSummary(first.name, first.args) || label}
									<span class="marks" aria-hidden="true">
										<ToolStack {calls} fallback={toolIcon(first.name, first.args)} source={{ serverId: c.server, cwd: s.cwd }} />
									</span>
									<span class="what fl" data-tip={calls.length > 1 ? calls.map(call => toolLabel(call.name, call.args)).join(" · ") : label}>{@render flow(summary)}</span>
								{:else}
									<Icon name="brain" /><span class="what">{t("생각 중")}</span>
								{/if}
								{#if c.queued}<span class="q" data-tip={t("전달 대기 중인 메시지")}><Icon name="list" />{c.queued}</span>{/if}
								{#if started}
									{@const value = elapsedClock(runNow - started)}
									<span class="elapsed" aria-label={t("이번 실행 경과 시간 {v}", { v: value })} data-tip={t("이번 실행 경과 시간")}>{value}</span>
								{/if}
							</span>
						{/if}
					{/if}
				</div>
			{/each}
		</div>

		{#if ready && !graph.cards.size}
			<div class="empty">
				{#if activeOnly && servers.length}
					<div class="empty-box">
						<EmptyState tone="plain">{t("진행 중인 작업이 없습니다")}</EmptyState>
						<button type="button" class="btn sm" onclick={() => toggleActiveOnly(false)}>{t("전체 보기")}</button>
					</div>
				{:else}
					<EmptyState tone="plain">{t("저장된 서버가 없습니다")}</EmptyState>
				{/if}
			</div>
		{/if}

		{#if settingsOpen}
			<!-- the wheel scrolls the panel, not the canvas under it -->
			<div class="panel" role="group" onwheel={(e) => e.stopPropagation()} in:surfaceIn={{ y: -8 }} out:surfaceOut={{ y: -8 }} aria-label={t("그래프 설정")}>
				<div class="lopt">
					<span class="lopt-lbl">{t("배율")}</span>
					<div class="zoom">
						<button class="tbtn icon tap" disabled={!graph.cards.size || view.k <= MIN_ZOOM} onclick={() => zoomBy(1 / ZOOM_STEP)} aria-label={t("축소")} data-tip={t("축소")}><Icon name="minus" /></button>
						<button class="tbtn pct mono tap" disabled={!graph.cards.size} data-tip={t("원래 크기로")} aria-label={`${Math.round(view.k * 100)}% · ${t("원래 크기로")}`} onclick={() => zoomBy(1 / (goal?.k ?? view.k))}>
							{Math.round(view.k * 100)}%
						</button>
						<button class="tbtn icon tap" disabled={!graph.cards.size || view.k >= MAX_ZOOM} onclick={() => zoomBy(ZOOM_STEP)} aria-label={t("확대")} data-tip={t("확대")}><Icon name="plus" /></button>
						<button class="tbtn icon tap" disabled={!graph.cards.size} onclick={refit} aria-label={t("전체 보기")} data-tip={t("전체 보기 (F)")}><Icon name="expand" /></button>
					</div>
				</div>
				<div class="lopt">
					<span class="lopt-lbl">{t("카드 위치")}</span>
					<button class="tbtn tap" onclick={arrange} disabled={!Object.keys(pins).length} data-tip={t("옮긴 카드를 제자리로")}>{t("다시 배치")}</button>
				</div>
				<div class="lopt" data-tip={t("작업 중이거나 답을 기다리는 세션과 아직 읽지 않은 완료 세션 표시")}>
					<span class="lopt-lbl">{t("진행 중만 표시")}</span>
					<Switch checked={activeOnly} label={t("진행 중인 세션만 보기")} onchange={toggleActiveOnly} />
				</div>
				<div class="lopt" class:off={activeOnly} data-tip={activeOnly ? t("'진행 중만 표시'가 켜져 있으면 꺼집니다") : t("완료된 서브에이전트도 캔버스에 표시")}>
					<div class="lopt-txt">
						<span class="lopt-lbl">{t("지난 서브에이전트")}</span>
						{#if activeOnly}
							<span class="lopt-sub">{t("'진행 중만 표시' 중에는 꺼짐")}</span>
						{:else if hiddenRoleCount > 0}
							<span class="lopt-sub">{t("{n}개 숨김", { n: hiddenRoleCount })}</span>
						{/if}
					</div>
					<Switch checked={showPastRoles && !activeOnly} disabled={activeOnly} label={t("지난 서브에이전트 보기")} onchange={togglePastRoles} />
				</div>
				<details class="keys">
					<summary class="tap">{t("그래프 조작법")}<Icon name="chevron-down" /></summary>
					<dl>
						{#each controls as [how, what] (how)}
							<div class="krow"><dt>{how}</dt><dd>{what}</dd></div>
						{/each}
					</dl>
				</details>
				<div class="lsep" role="separator"></div>
				<div class="lrow">
					<svg class="lsw" viewBox="0 0 28 12" aria-hidden="true"><path class="ls-ok" d="M2 6H26" /><circle class="ld-ok" cx="17" cy="6" r="2.2" /></svg>
					<span>{t("작업 중 (실행 흐름)")}</span>
				</div>
				<div class="lrow">
					<svg class="lsw" viewBox="0 0 28 12" aria-hidden="true"><path class="ls-held" d="M2 6H26" /></svg>
					<span>{t("답을 기다립니다")}</span>
				</div>
				<div class="lrow">
					<svg class="lsw" viewBox="0 0 28 12" aria-hidden="true"><path class="ls-info" d="M2 6H24M20 2.5L24.5 6L20 9.5" /></svg>
					<span>{t("서브에이전트 위임")}</span>
				</div>
				<div class="lrow">
					<svg class="lsw" viewBox="0 0 28 12" aria-hidden="true"><path class="ls-spawn" d="M2 6H26" /></svg>
					<span>{t("하위 세션 생성")}</span>
				</div>
				<div class="lrow">
					<svg class="lsw" viewBox="0 0 28 12" aria-hidden="true"><path class="ls-peer" d="M2 6H24M20 2.5L24.5 6L20 9.5" /><circle class="ld-peer" cx="12" cy="6" r="2.2" /></svg>
					<span>{t("세션 간 대화")}</span>
				</div>
			</div>
		{/if}
	</div>

	</div>

	<!-- hidden copies of the one-line names, to measure a long one -->
	<div class="measure" bind:this={measure} aria-hidden="true">
		{#each ["server", "provider", "model", "model-id", "subagent", "session"] as k (k)}<span class="nm" class:mono={k === "model-id"} data-kind={k}></span>{/each}
		<span class="meta"></span>
		<span class="meta mono" data-mono-meta></span>
		<span class="title"></span>
		<span class="when"></span>
		<span class="age"></span>
	</div>
</section>
<RowMenu bind:this={windowMenu} bind:open={menuCard} />

<!-- stays under a chat opened from it, so Back from the chat lands on it again -->
{#if detail}
	<GraphDetail
		{graph}
		{allRoles}
		id={detail}
		onpick={showDetail}
		onback={trail.depth ? trail.back : undefined}
		onopen={(server, session, mod) => { openSessionFromGraph(server, session, mod); if (!app.graphPeek) detail = null; }}
		onclose={() => (detail = null)}
	/>
{/if}
{#if quick}
	<SessionQuickModal server={quick.server} session={quick.session} mode="graph" onstepback={detail ? () => app.closePeek() : undefined} onclose={() => { detail = null; app.closePeek(); }} />
{/if}


<style>
	.graph {
		--graph-left: 0px; /* The persistent sidebar already clears the left inset. */
		position: relative;
		flex: 1;
		min-height: 0;
		display: flex;
		flex-direction: column;
		outline: none;
	}
	@media (max-width: 860px) {
		.graph { --graph-left: var(--sal); }
	}
	.graph:focus-visible:not(:has(.card.sel)) {
		outline: 2px solid var(--accent);
		outline-offset: -2px;
	}
	.head {
		flex: none;
		display: flex;
		align-items: center;
		gap: 4px; /* the app header's, between extension items and before the close button (the title keeps 12, below) */
		/* the app header's box (44px + 1px hairline), so its line meets the sidebar brand row's */
		box-sizing: content-box;
		height: 44px;
		padding: 0 calc(16px + var(--sar)) 0 calc(16px + var(--graph-left));
		border-bottom: 1px solid var(--border);
	}
	.ttl {
		min-width: 0;
		flex: 1;
		margin-right: 8px;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
		font-size: var(--fs-md);
		font-weight: 600;
		line-height: 20px;
	}
	.separate { display: inline-flex; color: var(--text); }
	/* The shared 38px IconButton (19px glyph). It follows the header's 4px gap, also right after the extension items. */
	.head :global(.iconbtn:last-child) {
		margin-right: -9.5px; /* the 19px glyph's right edge lands on the 16px gutter (DESIGN.md 5) */
	}
	.head :global(.iconbtn:focus-visible) {
		outline-offset: -2px;
	}

	/* ---- the canvas, and the chat panel beside it ---- */
	.body {
		position: relative;
		flex: 1;
		min-height: 0;
		display: flex;
	}
	.view {
		position: relative;
		flex: 1;
		min-width: 0;
		min-height: 0;
		overflow: hidden;
		cursor: grab;
		touch-action: none;
		user-select: none;
		/* quiet dots; they fade out (--grid-fade) before zooming out packs them into noise */
		background-image: radial-gradient(circle, color-mix(in srgb, var(--grid-dot) calc(var(--grid-fade, 1) * 100%), transparent) 1px, transparent 1.5px);
	}
	.view.panning {
		cursor: grabbing;
	}
	.world {
		position: absolute;
		left: 0;
		top: 0;
		transform-origin: 0 0;
	}
	.split {
		position: absolute;
		left: 0;
		height: 1px;
		background: var(--border);
		pointer-events: none;
		transition:
			top var(--motion-slow) var(--ease-std),
			width var(--motion-slow) var(--ease-std);
	}
	.empty {
		position: absolute;
		inset: 0;
		display: grid;
		place-items: center;
		margin: 0;
		pointer-events: none;
	}
	.empty-box {
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 8px;
		pointer-events: auto;
	}
	.empty-box :global(.es.plain) {
		padding: 0 12px;
	}

	/* ---- lines ---- */
	.edges {
		position: absolute;
		left: 0;
		top: 0;
		width: 1px;
		height: 1px;
		overflow: visible;
		pointer-events: none;
	}
	/* a line that starts or stops carrying work changes colour and weight over a moment, not in one frame */
	.edges path {
		fill: none;
		transition:
			stroke var(--motion-slow) var(--ease-std),
			stroke-width var(--motion-slow) var(--ease-std),
			opacity var(--motion-slow) var(--ease-std);
	}
	.edges g {
		transition: opacity var(--motion-slow) var(--ease-std);
	}
	.edges .base {
		stroke-width: 1.25;
		opacity: 0.4;
		stroke-linecap: round;
		stroke-linejoin: round;
	}
	.edges .tip {
		stroke-width: 1.5;
		stroke-linecap: round;
		stroke-linejoin: round;
		opacity: 0.7;
	}
	.edges g.live .tip {
		stroke-width: 1.75;
		opacity: 1;
	}
	/* structure (server → provider → model → chat): quiet grey; once a chat under it works, the whole line up lights */
	.e-tree path {
		stroke: var(--tree-line);
	}
	.e-spawn path {
		stroke: var(--text-faint);
	}
	.e-spawn .base {
		stroke-width: 1.5;
		stroke-dasharray: 4 4; /* a branch: drawn dashed, so it reads apart from the structure */
	}
	.e-delegate path {
		stroke: var(--info);
	}
	.e-delegate .base {
		opacity: 0.4;
	}
	/* a line carrying work: a solid coloured stroke, a dash train and sparks running along it (no blurred glow under it);
	   an asking path (`held`) is a calm solid line with no sparks; a spawn link stays quiet dashed until a peer pulse crosses it */
	.edges g.live:not(.e-spawn) .base {
		stroke-width: 1.75;
		opacity: 0.9;
		stroke-dasharray: none;
	}
	.e-tree.live path {
		stroke: var(--ok);
	}
	.e-tree.held path {
		stroke: var(--text-dim);
	}
	.e-tree.held .base {
		stroke-width: 1.5;
		opacity: 0.72;
	}
	.edges g.e-delegate.live .base {
		stroke-width: 2.25;
	}
	.e-peer path {
		stroke: var(--peer);
	}
	.e-peer.solid .base {
		stroke-width: 2;
		stroke-dasharray: none;
	}
	.e-peer.ephemeral .base {
		stroke-width: 1.5;
		stroke-dasharray: 4 4;
	}
	.e-peer .tip {
		stroke-width: 1.8;
	}
	/* a spark: a bright head and a tail that thins out behind it (fill-opacity: the opacity itself fades it at the ends) */
	.spark .dot {
		fill: #fff;
	}
	.e-tree .spark circle:not(.dot) {
		fill: var(--ok);
	}
	.e-delegate .spark circle:not(.dot) {
		fill: var(--info);
	}
	.e-peer .spark circle:not(.dot) {
		fill: var(--peer);
	}
	.spark .tail {
		fill-opacity: 0.3;
	}
	.spark .tail2 {
		fill-opacity: 0.12;
	}
	:global(:root[data-theme="light"]) .spark .dot {
		fill: var(--bg);
		stroke-width: 1.5;
	}
	:global(:root[data-theme="light"]) .e-tree .spark .dot {
		stroke: var(--ok);
	}
	:global(:root[data-theme="light"]) .e-delegate .spark .dot {
		stroke: var(--info);
	}
	:global(:root[data-theme="light"]) .e-peer .spark .dot {
		stroke: var(--peer);
	}
	.edges g.dim {
		opacity: 0.12;
	}
	.edges g.quiet {
		opacity: 0.7; /* a line with a card at rest on either end steps back with it */
	}
	.edges g.idle-hide {
		opacity: 0; /* hide resting delegate hairlines until hovered/focused so dense graphs stay legible */
	}
	.edges g.dim .spark {
		display: none;
	}
	.edges g.hot .base {
		opacity: 1;
	}

	/* ---- cards: a 24px mark spanning two 20px lines, 12px gap, 16px inside the border (like a list card) ---- */
	.card {
		position: absolute;
		left: 0;
		top: 0;
		contain: layout style;
		display: grid;
		grid-template-columns: 24px minmax(0, 1fr) auto;
		grid-template-rows: 20px 20px;
		grid-auto-rows: 24px;
		gap: 0 12px;
		align-content: start;
		align-items: center;
		padding: 15px 16px; /* 15 + the 1px border = 16 */
		border: 1px solid var(--border-strong);
		border-radius: var(--radius);
		background: var(--bg);
		cursor: pointer;
		overflow: hidden;
		transition:
			opacity var(--motion-slow) var(--ease-std),
			border-color var(--motion-slow) var(--ease-std);
	}
	.compact .card {
		padding: 7px 8px; /* 8px vertical frame including the hairline, matching the compact graph heights */
		column-gap: 8px;
	}
	.compact .meta i {
		margin: 0 4px;
	}
	@media (hover: hover) {
		.card:hover {
			border-color: var(--text-faint);
		}
	}
	.card.dragging {
		z-index: 1;
		cursor: grabbing;
		border-color: var(--text-faint);
	}
	/*
	 * A card at work: a light runs round its border (a conic gradient behind a transparent border, turning on the
	 * registered --ring-a), in the colour of the line it sits on: green for a chat, blue for a subagent. No glow
	 * around it (a blurred halo read as decoration). A chat waiting for an answer holds a steady amber ring, no running light.
	 */
	.card.working,
	.card.asking {
		--ring: var(--ok);
		border-color: transparent;
		background:
			linear-gradient(var(--bg), var(--bg)) padding-box,
			conic-gradient(
					from var(--ring-a),
					color-mix(in srgb, var(--ring) 35%, var(--border-strong)) 0 30%,
					color-mix(in srgb, var(--ring) 55%, var(--border-strong)) 52%,
					var(--ring) 72%,
					color-mix(in srgb, var(--ring) 55%, var(--border-strong)) 88%,
					color-mix(in srgb, var(--ring) 35%, var(--border-strong)) 100%
				)
				border-box;
		animation: ring-turn 4.8s linear infinite;
	}
	.card.subagent.working {
		--ring: var(--info);
	}
	.card.asking {
		--ring: var(--warn);
		background:
			linear-gradient(var(--bg), var(--bg)) padding-box,
			linear-gradient(color-mix(in srgb, var(--ring) 70%, var(--border-strong)), color-mix(in srgb, var(--ring) 70%, var(--border-strong))) border-box;
		animation: none;
	}
	@keyframes ring-turn {
		to {
			--ring-a: 360deg;
		}
	}
	.card.sel {
		border-color: var(--text);
		outline: 2px solid var(--accent);
		outline-offset: -1px;
	}
	.card.dim {
		opacity: 0.45; /* still readable: the related cards stand out, the rest stays legible */
	}
	/* coming in (or going): --in runs 0 → 1 per frame as its line reaches it; it fades up, from a touch smaller and from the
	   left where the line comes from. `scale` and `translate` leave the transform that places the card alone. */
	.card.arriving {
		opacity: var(--in);
		scale: calc(0.96 + 0.04 * var(--in));
		translate: calc((1 - var(--in)) * -12px) 0;
		transition: none;
	}
	.card.dim.arriving {
		opacity: calc(0.45 * var(--in));
	}
	/* at rest (an idle chat, a hub with only idle chats, a role's old model, an offline server's cards): quieter than what is at
	   work, still readable, full again while the pointer is on it or what it belongs to */
	.card.quiet:not(.dim) {
		opacity: 0.8;
	}
	.card.ghost {
		pointer-events: none;
	}
	.computing { color: var(--info); }
	.lead {
		position: relative;
		grid-row: 1 / 3;
		display: grid;
		place-items: center;
		width: 24px;
		height: 24px;
		font-size: 24px;
		color: var(--text-dim);
	}
	.lead :global(.pinmark.k-pin) {
		scale: 1.5;
		background: var(--bg);
		border-radius: 50%;
	}
	.restore-pin {
		position: absolute;
		inset: -4px;
		border-radius: var(--radius-sm);
		background: transparent;
		cursor: pointer;
	}
	.restore-pin:focus-visible { outline: 2px solid var(--text-dim); }
	@media (hover: hover) {
		.restore-pin:hover { outline: 1px solid var(--border-strong); }
	}
	.server.down .lead {
		color: var(--danger);
	}
	.run .lead {
		color: var(--info);
		animation: pulse var(--anim-working-duration) var(--anim-working-ease) infinite;
	}
	.nm {
		grid-column: 2;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-size: var(--fs-md);
		font-weight: 600;
		line-height: 20px;
	}
	.nm.mono {
		font-family: var(--mono);
		font-size: var(--fs-sm);
		font-weight: 500;
	}
	.meta {
		grid-column: 2 / 4;
		grid-row: 2;
		display: flex;
		align-items: center;
		min-width: 0;
		overflow: hidden;
		white-space: nowrap;
		font-size: var(--fs-xs);
		line-height: 20px;
		color: var(--text-faint);
	}
	.meta.counts {
		display: block;
		text-overflow: ellipsis;
	}
	.meta > * {
		flex: none;
	}
	/* the long part of a facts line (a host, a maker or connection name) gives way to the state and the counts after it */
	.meta > .give {
		flex: 0 1 auto;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.meta i {
		margin: 0 8px;
		font-style: normal;
		opacity: 0.6; /* a quiet dot between facts */
	}
	.meta em {
		font-style: normal;
		font-weight: 600;
	}
	.meta .bad {
		color: var(--danger);
	}
	.meta .model {
		flex: 0 1 auto; /* the model name gives way first */
		display: inline-flex;
		align-items: center;
		gap: 4px;
		min-width: 0;
	}
	.meta .model .mn {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		font-family: var(--mono);
		color: var(--text-dim);
	}

	/* Centre a lone title or label; align paired metadata with the two text rows. */
	.card .alone { grid-row: 1 / 3; }
	.card.session {
		grid-template-columns: 24px minmax(0, 1fr) fit-content(45%);
	}
	.when, .age {
		grid-column: 3;
		justify-self: end;
		min-width: 0;
		font-size: var(--fs-xs);
		line-height: 16px;
		white-space: nowrap;
	}
	.card .when { max-width: 100%; }
	.when {
		grid-row: 1;
		display: flex;
		align-items: center;
		gap: 4px;
		color: var(--text-dim);
		font-weight: 500;
	}
	.when i {
		font-style: normal;
		opacity: 0.6;
	}
	.when .srv, .when .grp {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	/* A long group yields to a short server name; two long labels still share the space. */
	.when .grp ~ .srv {
		flex-shrink: 0;
		max-width: 60%;
	}
	.age {
		grid-row: 2;
		color: var(--text-faint);
		font-variant-numeric: tabular-nums;
	}
	.title.dated { grid-column: 2; }
	/* a chat's `@name` takes its badge's state colour, as the handle does in the sidebar, the tabs and the strip (Handle) */
	.working .nm.who {
		color: var(--info);
	}
	.asking .nm.who {
		color: var(--warn);
	}
	.done .nm.who {
		color: var(--ok);
	}
	.failed .nm.who {
		color: var(--danger);
	}
	.title {
		grid-column: 2 / 4;
		grid-row: 2;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-size: var(--fs-sm);
		line-height: 20px;
		color: var(--text-dim);
	}
	/* The activity mark starts at the name, not under the agent logo. */
	.doing {
		grid-column: 2 / 4;
		grid-row: 3;
		align-self: end;
		display: flex;
		align-items: center;
		gap: 4px;
		min-width: 0;
		height: 20px;
		font-size: var(--fs-xs);
		line-height: 16px;
		color: var(--text-dim);
	}
	.doing > :global(.ic), .doing .marks {
		flex: none;
		font-size: 16px;
	}
	.doing .marks { display: flex; }
	.doing.ask > :global(.ic) { color: var(--warn); }
	.doing .elapsed, .doing .q {
		flex: none;
		margin-left: auto;
		padding-left: 4px; /* 8px separation from the activity, including the row gap */
	}
	.doing .elapsed {
		color: var(--text-faint);
		font-variant-numeric: tabular-nums;
	}
	.doing .q + .elapsed { margin-left: 0; }
	.doing b.by {
		min-width: 0;
		flex: 0 1 auto;
		font-weight: 600;
		color: var(--info);
	}
	.doing b.by + .what {
		flex: none;
	}

	.doing .what {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.doing .q {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		font-weight: 600;
		color: var(--text-dim);
	}
	.doing .q :global(.ic) {
		font-size: 12px;
		color: var(--text-faint);
	}
	/* Only simplify the ink: zoom never changes card bounds, hit targets or routing. */
	.zoomedOut .card .when,
	.zoomedOut .card .age,
	.zoomedOut .card .title,
	.zoomedOut .card:not(.model):not(.down) .meta,
	.zoomedOut .model-load > .give,
	.zoomedOut .model-load > i:first-of-type { display: none; }
	.zoomedOut .card .nm {
		grid-column: 2 / 4;
		font-size: var(--fs-lg);
	}
	.zoomedOut .card:not(.model):not(.down) .nm { grid-row: 1 / 3; }
	.zoomedOut .doing, .zoomedOut .meta {
		font-size: var(--fs-lg);
		color: var(--text-dim);
	}
	.zoomedOut .doing { line-height: 20px; }
	.zoomedOut .meta i { margin: 0 4px; }
	.zoomedOut .card:not(.working):not(.asking):not(.sel) {
		border-color: color-mix(in srgb, var(--border-strong), var(--text-faint) 24%);
	}
	.zoomedOut .edges .e-tree:not(.live):not(.held) .base {
		stroke-width: 1.75;
		opacity: 0.6;
	}
	@keyframes pulse {
		50% {
			opacity: var(--anim-working-dim);
		}
	}

	/* ---- the settings panel, under the header's gear ---- */
	.tbtn {
		display: inline-flex;
		align-items: center;
		gap: 8px;
		height: 32px;
		padding: 0 8px;
		margin-right: -8px; /* the label, not its box, ends on the panel's 16px line */
		border-radius: var(--radius-sm);
		color: var(--text-dim);
		font-size: var(--fs-xs);
		font-weight: 600;
		line-height: 16px;
	}
	.tbtn.icon {
		width: 32px;
		margin-right: 0;
		padding: 0;
		justify-content: center;
		font-size: 16px;
	}
	.tbtn :global(.ic) {
		font-size: 16px;
	}
	@media (hover: hover) {
		.tbtn:hover:not(:disabled) {
			background: var(--bg-hover);
			color: var(--text);
		}
	}
	.tbtn:disabled {
		color: var(--disabled-fg);
		cursor: default;
	}
	.zoom {
		display: flex;
		align-items: center;
		gap: 4px;
		margin-right: -8px; /* the last 16px glyph, not its 32px box, ends on the panel's 16px line */
	}
	.panel {
		position: absolute;
		/* Leave the connection notice and launcher usable above the scrolling controls. */
		right: calc(16px + var(--sar));
		top: calc(8px + var(--graph-overlay-h, 0px));
		width: 280px;
		max-width: calc(100% - 32px - var(--graph-left) - var(--sar));
		max-height: calc(100% - 16px - var(--graph-overlay-h, 0px) - var(--sab));
		overflow-y: auto;
		overscroll-behavior: contain;
		touch-action: pan-y; /* the canvas takes every other touch */
		z-index: var(--z-popover);
		display: flex;
		flex-direction: column;
		gap: 8px;
		padding: 12px 16px;
		border: 1px solid var(--border);
		border-radius: var(--radius-control);
		background: var(--bg-elev);
		box-shadow: var(--shadow-overlay);
		cursor: default;
	}
	.lopt {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 16px;
		min-height: 32px;
		flex: none;
	}
	.lopt-txt {
		display: flex;
		flex-direction: column;
		min-width: 0;
	}
	.lopt-lbl {
		font-size: var(--fs-sm);
		font-weight: 500;
		line-height: 20px;
		color: var(--text);
		white-space: nowrap;
	}
	.lopt-sub {
		font-size: var(--fs-2xs);
		line-height: 16px;
		color: var(--text-faint);
		white-space: nowrap;
	}
	.lopt.off .lopt-lbl {
		color: var(--text-dim);
	}
	.lsep {
		flex: none;
		height: 1px;
		margin: 4px 0;
		background: var(--border);
	}
	.keys summary {
		display: flex;
		align-items: center;
		justify-content: space-between;
		height: 32px;
		list-style: none;
		cursor: pointer;
		font-size: var(--fs-sm);
		line-height: 20px;
		color: var(--text-dim);
	}
	.keys summary::-webkit-details-marker { display: none; }
	.keys summary :global(.ic) { font-size: 16px; }
	.keys[open] summary :global(.ic) { rotate: 180deg; }
	.keys dl {
		margin: 0;
		display: flex;
		flex-direction: column;
		gap: 8px;
	}
	.krow {
		display: flex;
		justify-content: space-between;
		gap: 16px;
		font-size: var(--fs-xs);
		line-height: 16px;
		color: var(--text-dim);
	}
	.krow dd {
		margin: 0;
		color: var(--text);
	}
	.lrow {
		display: flex;
		align-items: center;
		gap: 8px;
		font-size: var(--fs-xs);
		line-height: 16px;
		color: var(--text-dim);
		white-space: nowrap;
	}
	.lsw {
		width: 28px;
		height: 12px;
		flex: none;
		fill: none;
		stroke-linecap: round;
		stroke-linejoin: round;
	}
	.ls-ok {
		stroke: var(--ok);
		stroke-width: 2;
	}
	.ld-ok {
		fill: var(--ok);
	}
	.ls-held {
		stroke: var(--text-dim);
		stroke-width: 1.5;
	}
	.ls-info {
		stroke: var(--info);
		stroke-width: 1.75;
	}
	.ls-spawn {
		stroke: var(--text-faint);
		stroke-width: 1.5;
		stroke-dasharray: 4 4;
	}
	.ls-peer {
		stroke: var(--peer);
		stroke-width: 1.75;
	}
	.ld-peer {
		fill: var(--peer);
	}
	.pct {
		width: 44px;
		margin-right: 0;
		padding: 0;
		justify-content: center;
		background: var(--bg-side);
	}

	/* ---- a line that does not fit: "…" idle, flowing by while its card is hovered ---- */
	.fl .track {
		display: inline;
	}
	.fl .dup {
		display: none;
	}
	/* an id: idle it shows the middle cut; the whole text waits beside it (unseen, still measured) */
	.fl.mid {
		position: relative;
	}
	.fl.mid .cut {
		display: block;
		overflow: hidden;
		white-space: nowrap;
	}
	.fl.mid .track {
		position: absolute;
		left: 0;
		top: 0;
		visibility: hidden;
	}
	@media (hover: hover) and (prefers-reduced-motion: no-preference) {
		.card:hover .fl:global([data-over]) {
			text-overflow: clip;
			-webkit-mask-image: var(--mq-mask);
			mask-image: var(--mq-mask);
		}
		.card:hover .fl:global([data-over]) .cut {
			display: none;
		}
		.card:hover .fl:global([data-over]) .track {
			position: static;
			display: flex;
			width: max-content;
			visibility: visible;
			/* a beat on the start first, so a pointer passing over does not set every line moving */
			animation: graph-mq var(--mq-d, 8s) linear 400ms infinite;
		}
		.card:hover .fl:global([data-over]) .mq,
		.card:hover .fl:global([data-over]) .dup {
			display: block;
			flex: none;
			padding-right: 32px;
		}
	}
	@keyframes graph-mq {
		from {
			translate: 0;
		}
		to {
			translate: -50%;
		}
	}
	.measure {
		position: absolute;
		left: -9999px;
		top: 0;
		visibility: hidden;
		pointer-events: none;
	}
	.measure .nm,
	.measure .meta,
	.measure .title,
	.measure .when,
	.measure .age {
		display: block;
		width: max-content;
		overflow: visible;
	}
	@media (prefers-reduced-motion: reduce) {
		.edges path,
		.edges g,
		.split,
		.card {
			transition: none;
		}
		/* still: the ring stays where it is, a steady colour all round */
		.card.working {
			animation: none;
			background:
				linear-gradient(var(--bg), var(--bg)) padding-box,
				linear-gradient(color-mix(in srgb, var(--ring) 70%, var(--border-strong)), color-mix(in srgb, var(--ring) 70%, var(--border-strong))) border-box;
		}
		.card.asking,
		.run .lead {
			animation: none;
		}
	}
	:global(html[data-reduced-motion="true"]) .edges path,
	:global(html[data-reduced-motion="true"]) .edges g,
	:global(html[data-reduced-motion="true"]) .split,
	:global(html[data-reduced-motion="true"]) .card {
		transition: none;
	}
	:global(html[data-reduced-motion="true"]) .card.working {
		animation: none;
		background:
			linear-gradient(var(--bg), var(--bg)) padding-box,
			linear-gradient(color-mix(in srgb, var(--ring) 70%, var(--border-strong)), color-mix(in srgb, var(--ring) 70%, var(--border-strong))) border-box;
	}
	:global(html[data-reduced-motion="true"]) .card.asking,
	:global(html[data-reduced-motion="true"]) .run .lead {
		animation: none;
	}
	/* touch: the 44px hit box fills the 4px gap edge to edge (height stays 44px) without covering a neighbour */
	@media (pointer: coarse) {
		.lopt { min-height: 36px; }
		.keys {
			display: none; /* mouse and keyboard only */
		}
		.tbtn.icon.tap::after {
			width: calc(100% + 4px);
		}
	}
</style>
