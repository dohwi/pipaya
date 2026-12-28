import { nonCacheTokens } from "@shared/token-budget";
import { chatModelOptions } from "./chat-model-options";
import { isAcpChat, isAcpProvider } from "./agent-family";
import { modelArgument, modelDisplayName, providerDisplayName } from "./model-name";
import { ACTIVITY_LABEL, activityOf } from "./activity";
import { workDir } from "./nav";
import { relativeToRoot } from "./workdir-path";
import type { PaletteItem, PaletteSpec } from "./store-model";
import { cliValue } from "./acp-auto";
import { sessionTitle } from "./session-title";
import { app } from "./store.svelte";
import { startingThinkingLevel } from "./thinking";
import { btw } from "./btw.svelte";
import { extensions } from "./extensions/host.svelte";
import { copyText } from "./clipboard";
import { clip } from "./format";
import type { AssistantItem, ModelInfo, Session, UserItem } from "./types";
import { msg, t } from "./i18n";
import { SKILL_PREFIX } from "./slash-menu";
import { errorText } from "./api";
import { goalLabel, readGoal, resumable, sameGoal } from "./goals";
import { bestRank, matchRank, NO_MATCH, rankBy } from "./text-match";

export interface CommandArgument {
	value: string;
	desc: string;
	current?: boolean;
}

export interface SlashCommand {
	name: string;
	/** Other names that reach the same command: typing one still suggests (and runs) this command under its own name. */
	aliases?: readonly string[];
	/** Argument hint shown in the menu, e.g. "<title>". */
	args?: string;
	desc: string;
	/** Needs an open conversation. */
	needsChat?: boolean;
	/** A composer row that explains why the command cannot run here. */
	disabledReason?: string;
	/** Finite argument choices, evaluated against the current model/settings. */
	argumentOptions?: () => CommandArgument[];
	argumentEmpty?: string;
	/** The argument may also be free text (`/goal <objective>`): no menu while nothing matches. */
	argumentFree?: boolean;
	/** `false`: it did not do what was asked (and said so), so the input keeps the argument. */
	run(arg: string): void | false | Promise<void | false>;
}

export const COMMAND_PREFIX = "/";
export const commandText = (cmd: SlashCommand) => `${COMMAND_PREFIX}${cmd.name}`;

/** `/skill:name` is not a client command: the server turns it into a manual skill call. */
export { SKILL_PREFIX };
export const isSkillCall = (text: string) => text.trimStart().startsWith(`${COMMAND_PREFIX}${SKILL_PREFIX}`);
export const commandQuery = (text: string): string | null => /^\/([a-z][a-z0-9-]*(?::[A-Za-z0-9_.-]*)?|)$/i.exec(text)?.[1] ?? null;

const dirLabel = (cwd: string) => {
	const r = app.relPath(cwd);
	return r === "." ? t("서버 기본 폴더") : r;
};

/** Sessions as palette rows: title + "작업 디렉터리 · 3분 전" (the time is drawn live by the palette). */
function sessionRows(list: Session[], opts: { current?: string; showClosed?: boolean } = {}) {
	return list.map((s) => ({
		id: s.id,
		title: sessionTitle(s.title),
		sub: dirLabel(s.cwd),
		when: s.updatedAt,
		tag: opts.showClosed && s.closed ? t("닫힘") : s.scheduled ? t("예약 전용") : undefined,
		current: s.id === opts.current,
		dim: s.closed,
	}));
}

export function resume() {
	if (app.serverId) app.openSessions(app.serverId);
}

function chatPaletteItem(server: string, s: Session, when = s.updatedAt): PaletteItem {
	const link = app.links[server];
	const serverName = link ? app.serverLabel(link.server) : "";
	const model = modelDisplayName(link?.models ?? [], s.provider, s.model);
	const folder = workDir(s);
	const project = app.projectNameOfFolder(server, folder);
	const relative = relativeToRoot(folder, link?.workspace?.root);
	const statusOf = () => {
		if (link?.closedSessionById.has(s.id) || (s.closed && !link?.sessionById.has(s.id))) return "closed";
		return link ? activityOf(link.data, s.id, server) : "idle";
	};
	return {
		id: `${server}:${s.id}`,
		title: sessionTitle(s.title),
		sub: [s.name && `@${s.name}`, serverName, project, app.sidebar.dirName(server, folder) ?? (relative === "." ? t("서버 기본 폴더") : relative), model].filter(Boolean).join(" · "),
		keywords: [s.purpose, folder, s.cwd, s.provider, providerDisplayName(link?.providers ?? [], s.provider), s.model].filter(Boolean).join(" "),
		when,
		get status() { return statusOf(); },
		get tag() { const st = statusOf(); return st === "closed" ? t("닫힘") : st !== "idle" ? ACTIVITY_LABEL[st] : s.scheduled ? t("예약 전용") : undefined; },
		current: s.id === app.activeId && server === app.serverId,
		get dim() { return statusOf() === "closed"; },
	};
}

/** Show cached chats immediately, then fill in history from each server without stealing focus. */
export function findChat() {
	const links = Object.values(app.links);
	const ids = new Map<string, { server: string; session: Session }>();
	const rows = () => [...ids.values()].sort((a, b) => b.session.updatedAt - a.session.updatedAt)
		.map(({ server, session }) => chatPaletteItem(server, session));
	const put = (server: string, sessions: Session[]) => {
		for (const session of sessions) ids.set(`${server}:${session.id}`, { server, session });
	};
	for (const link of links) put(link.id, [...link.data.closedSessions, ...link.data.sessions]);
	const onpick: PaletteSpec["onpick"] = (item) => {
		const target = ids.get(item.id);
		if (target) void app.openAnyOn(target.server, target.session.id, target.session.closed);
	};
	let pending = links.length;
	let incomplete = false;
	const update = () => {
		app.palette = {
			closeShortcut: "findChat",
			title: t("대화 찾기"),
			empty: msg("대화가 없습니다"),
			items: rows(),
			onpick,
			loading: pending > 0,
			incomplete,
		};
	};
	update();
	for (const link of links) void link.api.allSessions().then((sessions) => {
		if (app.palette?.onpick !== onpick || app.links[link.id] !== link) return;
		put(link.id, sessions);
		// Prefer live open/closed membership when events race the pagination.
		put(link.id, [...link.data.closedSessions, ...link.data.sessions]);
	}).catch(() => { incomplete = true; }).finally(() => {
		pending--;
		if (app.palette?.onpick === onpick) update();
	});
}

/** A live dashboard of open chats, the same from every entry point; the palette groups rows by state and hides idle ones at first. */
export function showWorkStatus() {
	app.sidebar.open = false;
	app.palette = {
		closeShortcut: "workStatus",
		get incomplete() { return app.servers.some(s => !app.links[s.id]?.online || app.links[s.id]?.cached); },
		title: t("작업 현황"),
		empty: msg("열린 대화가 없습니다"),
		get items() {
			return [...app.workChats].sort((a, b) => b.session.updatedAt - a.session.updatedAt)
				.map(({ server, session }) => openChatItem(server, session));
		},
		onpick: (item) => {
			const target = app.workChats.find(({ server, session }) => `${server}:${session.id}` === item.id);
			if (!target) return;
			if (app.zoomId && app.zoomId !== target.session.id) app.zoomId = null;
			void app.openAnyOn(target.server, target.session.id, false);
		},
	};
}

/** An open chat's row: the agent's logo and `@name` lead it (so the line under the title leaves the name out). */
function openChatItem(server: string, s: Session, when = s.updatedAt): PaletteItem {
	const item = chatPaletteItem(server, s, when);
	const handle = s.name ? `@${s.name}` : undefined;
	// defined on the item itself: spreading it would freeze its live status getters
	item.chat = { server, id: s.id, handle };
	if (handle) {
		item.sub = item.sub?.split(" · ").slice(1).join(" · ");
		item.keywords = `${handle} ${item.keywords ?? ""}`;
	}
	return item;
}

/** MRU is distinct from Back/Forward and ignores terminal panes and background updates. */
export function showRecentChats() {
	const targets = new Map<string, { server: string; session: Session; at: number }>(app.recentChats.flatMap(({ server, id, at }) => {
		const session = app.links[server]?.sessionById.get(id);
		return session && !(id === app.activeId && server === app.serverId)
			? [[`${server}:${id}`, { server, session, at }] as const] : [];
	}));
	app.palette = {
		closeShortcut: "recentChats",
		title: t("최근 사용 대화"),
		empty: msg("최근에 본 다른 대화가 없습니다"),
		items: [...targets.values()].map(({ server, session, at }) => openChatItem(server, session, at)),
		onpick: (item) => {
			const target = targets.get(item.id);
			if (target && app.links[target.server]?.sessionById.has(target.session.id)) void app.openAnyOn(target.server, target.session.id, false);
		},
	};
}

/** Session targeted by slash commands: the chat peek modal when open, otherwise `activeId`. */
const commandModels = () => chatModelOptions(app.models, id => providerDisplayName(app.providers, id)).map(({model, name}) => model.name === name ? model : { ...model, name });
/** The `/model` row a chat on `cur` is on: its own, or the "any account" one of its account's model. */
const isCurrent = (m: ModelInfo, cur: { provider: string; id: string } | null | undefined) =>
	!!cur && cur.provider === m.provider && (cur.id === m.id || (isAcpProvider(m.provider) && cliValue(cur.id) === cliValue(m.id)));
const focusedId = (): string | null => app.focusedSessionId ?? app.activeId;

/** Parent/child forks as an indented tree, across active and closed sessions. */
async function tree() {
	const all = await app.listAll();
	const byId = new Map(all.map((s) => [s.id, s]));
	const kids = new Map<string, Session[]>();
	const roots: Session[] = [];
	for (const s of all) {
		if (s.parentId && byId.has(s.parentId)) {
			if (!kids.has(s.parentId)) kids.set(s.parentId, []);
			kids.get(s.parentId)!.push(s);
		} else roots.push(s);
	}
	// Show only the family of the open chat when there is one, otherwise everything grouped by working directory.
	const targetId = focusedId();
	const familyRoot = (() => {
		let cur = app.session(targetId);
		while (cur?.parentId && byId.has(cur.parentId)) cur = byId.get(cur.parentId);
		return cur;
	})();
	const out: ReturnType<typeof sessionRows> = [];
	const walk = (s: Session, depth: number) => {
		out.push({ ...sessionRows([s], { current: targetId ?? undefined, showClosed: true })[0]!, depth } as never);
		for (const c of (kids.get(s.id) ?? []).sort((a, b) => a.createdAt - b.createdAt)) walk(c, depth + 1);
	};
	for (const r of familyRoot ? [familyRoot] : roots) walk(r, 0);
	app.palette = {
		title: familyRoot ? t("이 대화의 분기 트리") : t("대화 트리 (분기 관계)"),
		empty: msg("대화가 없습니다"),
		items: out as never,
		onpick: (it) => void app.openAny(it.id),
	};
}

/** Fork from a chosen message of the open chat (default: everything so far). */
async function fork(arg: string) {
	const id = focusedId();
	const chat = app.chatOf(id);
	const s = app.session(id);
	if (!chat || !s) return void app.toast(t("분기할 대화가 없습니다. 먼저 대화를 시작하세요"), "error", id);
	type Msg = UserItem | AssistantItem;
	const done = (i: Msg) => i.kind === "user" || i.stopReason === "stop" || i.stopReason === "length";
	// Only finished turns are valid branch points (a cut inside a tool call would leave it without a result).
	const msgs = chat.items.filter((i): i is Msg => (i.kind === "user" || (i.kind === "assistant" && !i.streaming)) && i.seq !== null && done(i));
	if (!msgs.length) return void app.toast(t("아직 분기할 메시지가 없습니다"), "error", s.id);
	if (arg.trim() === "last") {
		const last = [...msgs].reverse().find((i) => i.kind === "assistant");
		return void (last ? app.fork(s.id, last.seq!) : app.fork(s.id));
	}
	const textOf = (i: Msg): string =>
		i.kind === "user" ? i.text : i.blocks.flatMap((b) => (b.type === "text" ? [b.text] : [])).join(" ") || t("(도구 호출)");
	const rows = msgs
		.map((i, n) => ({
			id: String(i.seq),
			title: clip(textOf(i).replace(/\s+/g, " "), 80),
			sub: `${i.kind === "user" ? t("나") : t("에이전트")} · #${n + 1}`,
		}))
		.reverse();
	app.palette = {
		title: t("어느 메시지까지 복사해 분기할까요?"),
		empty: msg("분기할 메시지가 없습니다"),
		items: rows,
		onpick: (it) => void app.fork(s.id, Number(it.id)),
	};
}

function pickList<T extends string>(title: string, items: { id: T; title: string; sub?: string; current?: boolean }[], apply: (id: T) => void, closeShortcut?: "workdir") {
	app.palette = { title, closeShortcut, empty: msg("선택할 항목이 없습니다"), items, onpick: (it) => apply(it.id as T) };
}

const DEFINITIONS: SlashCommand[] = [
	{ name: "resume", aliases: ["reopen"], desc: msg("닫은 대화 다시 열기"), run: () => resume() },
	{ name: "tree", desc: msg("대화 분기 트리"), run: () => tree() },
	{ name: "fork", aliases: ["branch"], args: "[last]", desc: msg("대화 분기"), needsChat: true, run: (a) => fork(a) },
	{
		name: "close",
		desc: msg("대화 닫기 · 기록 유지"),
		needsChat: true,
		run: () => {
			const id = focusedId();
			return void (id && id !== app.activeId ? app.close(id) : app.closeActive());
		},
	},
	{
		name: "new",
		desc: msg("새 대화 열기 · 지금 대화는 그대로"),
		run: () => app.newChatInPane(),
	},
	{
		name: "clear",
		desc: msg("세션 설정을 유지하고 새로 시작 · 이전 대화는 닫힘"),
		run: () => app.clearChatInPane(),
	},
	{
		name: "model",
		args: "[model]",
		desc: msg("모델 선택"),
		argumentOptions: () => {
			const usable = commandModels();
			const cur = app.effectiveModelOf(focusedId());
			return usable.map((m) => ({
				value: modelArgument(m, usable, app.providers),
				desc: isAcpProvider(m.provider) ? providerDisplayName(app.providers, m.provider) : m.name,
				current: isCurrent(m, cur),
			}));
		},
		argumentEmpty: msg("사용할 수 있는 모델이 없습니다"),
		run: async (a) => {
			const id = focusedId();
			const q = a.trim().toLowerCase();
			if (!q) return void app.modelPickerTick++;
			const usable = commandModels();
			const hit =
				usable.find((m) => modelArgument(m, usable, app.providers).toLowerCase() === q) ??
				usable.find((m) => `${m.provider}/${m.id}`.toLowerCase() === q) ??
				usable.filter((m) => m.id.toLowerCase() === q || m.name.toLowerCase() === q)[0];
			if (!hit) return void app.toast(t("모델을 찾을 수 없습니다: {name}", { name: a.trim() }), "error", id);
			// A model and its starting strength travel together (like the model picker): the target's own default, else "medium",
			// clamped to a strength the target actually supports.
			const lvl = startingThinkingLevel(hit);
			if (await app.chooseChatModel({ provider: hit.provider, model: hit.id, ...(lvl ? { thinkingLevel: lvl } : {}) }, id))
				app.toast(t("모델을 {name}(으)로 바꿨습니다", { name: hit.name }), "ok", id);
		},
	},
	{
		name: "cd",
		aliases: ["cwd"],
		args: "[path]",
		desc: msg("작업 폴더 변경"),
		run: (a) => {
			if (a.trim()) return void app.changeWorkdir(a);
			if (app.workdirInfo) return void (app.dirPicker = true);
			const dirs = app.workspace?.workdirs ?? [];
			const seen = new Set<string>();
			const items = [{ id: ".", title: t("서버 기본 폴더"), sub: app.workspace?.root, current: app.workdir === "." }];
			seen.add(".");
			for (const w of dirs) {
				if (seen.has(w.path)) continue;
				seen.add(w.path);
				items.push({ id: w.path, title: w.path, sub: t("활성 {active} · 닫힘 {closed}", { active: w.active, closed: w.closed }), current: w.path === app.workdir });
			}
			pickList(t("작업 폴더"), items, (id) => void app.changeWorkdir(id), "workdir");
		},
	},
	{
		name: "rename",
		args: "<title>",
		desc: msg("대화 이름 바꾸기"),
		needsChat: true,
		run: (a) => {
			const id = focusedId();
			if (!a.trim()) return void app.toast(t("새 제목을 입력하세요. 예: /rename 로그인 버그"), "error", id);
			if (id) void app.rename(id, a);
		},
	},
	{
		name: "compact",
		aliases: ["compress"],
		args: "[instructions]",
		desc: msg("컨텍스트 압축 · 요약 호출 비용 발생"),
		needsChat: true,
		run: async (a) => { if (!await app.compact(a, focusedId())) return false as const; },
	},
	{ name: "retry", aliases: ["regenerate"], desc: msg("응답 재시도"), needsChat: true, run: () => void app.retry(focusedId()) },
	{
		name: "goal",
		args: "[objective|edit|pause|resume|clear]",
		desc: msg("목표를 정하고 끝날 때까지 이어서 작업"),
		needsChat: true,
		argumentFree: true,
		argumentOptions: () => {
			const g = app.goals.of(app.serverId, focusedId());
			if (!g) return [];
			return [
				{ value: "edit", desc: t("목표와 토큰 예산 고치기") },
				...(g.status === "active" ? [{ value: "pause", desc: t("이어서 작업하지 않고 멈추기") }] : []),
				...(resumable(g.status) ? [{ value: "resume", desc: t("다시 이어서 작업") }] : []),
				{ value: "clear", desc: t("목표 지우기") },
			];
		},
		run: async (a) => {
			const id = focusedId();
			const serverId = app.serverId;
			const api = app.api;
			if (!id || !serverId || !api) return;
			const arg = a.trim();
			const newGoal = !!arg && !["edit", "pause", "resume", "clear"].includes(arg);
			const seen = app.goals.of(serverId, id);
			try {
				const g = await readGoal(api, id);
				if (app.api !== api || app.serverId !== serverId || focusedId() !== id) return newGoal ? false : undefined;
				// A newer server event may have populated the book while this request was pending.
				const now = app.goals.of(serverId, id);
				if (!sameGoal(now, seen) && !sameGoal(now, g)) { app.openGoal(id); return false; }
				app.goals.patch(serverId, id, g);
				if (!arg || arg === "edit") return void app.openGoal(id);
				if (arg === "pause" || arg === "resume" || arg === "clear") {
					if (!sameGoal(seen, g)) return void app.openGoal(id);
					if (!g) return void app.toast(t("이 대화에는 목표가 없습니다"), "error", id);
					if (arg === "clear") {
						await api.deleteGoal(id);
						app.goals.patch(serverId, id, null);
					} else if (arg === "pause" ? g.status === "active" : resumable(g.status)) {
						const saved = await api.patchGoal(id, { status: arg === "pause" ? "paused" : "active" });
						app.goals.patch(serverId, id, saved);
					} else {
						return void app.toast(t("목표가 {state} 상태입니다", { state: goalLabel(g.status) }), "error", id);
					}
					return void app.toast(arg === "clear" ? t("목표를 지웠습니다") : arg === "pause" ? t("목표를 일시정지했습니다") : t("목표를 다시 이어 갑니다"), "ok", id);
				}
				// `/goal <text>`: a new goal starts at once; one that is still open is edited in the dialog so it is not overwritten silently.
				if ((g && g.status !== "complete") || (seen && !sameGoal(seen, g))) { app.openGoal(id); return false; }
				const saved = await api.putGoal(id, { objective: arg });
				app.goals.patch(serverId, id, saved);
				app.toast(t("목표를 정했습니다. 끝날 때까지 이어서 작업합니다"), "ok", id);
			} catch (e) {
				app.toast(errorText(e), "error", id);
				return false;
			}
		},
	},
	{
		name: "budget",
		args: "[tokens|off]",
		desc: msg("대화 토큰 예산 확인·설정·해제"),
		needsChat: true,
		run: async (a) => {
			const id = focusedId();
			const api = app.api;
			if (!id || !api) return;
			const arg = a.trim();
			if (arg && arg !== "off" && (!/^[1-9]\d*$/.test(arg) || !Number.isSafeInteger(Number(arg)))) {
				return void app.toast(t("토큰 예산은 양의 정수나 off로 입력하세요."), "error", id);
			}
			try {
				if (arg) await api.patchSession(id, { tokenBudget: arg === "off" ? null : Number(arg) });
				const { tokenBudget: budget, usage } = await api.getSession(id);
				if (app.api !== api) return;
				const used = nonCacheTokens(usage);
				const message = !budget ? t("토큰 예산이 설정되어 있지 않습니다.")
					: used >= budget ? t("토큰 예산({used} / {budget})에 도달해 일시정지했습니다. /budget으로 예산을 늘리거나 /budget off로 해제한 뒤 메시지를 보내 이어 가세요.", { used, budget })
					: t("토큰 예산: {used} / {budget} (캐시 제외 누적)", { used, budget });
				app.toast(message, "info", id);
			} catch (e) {
				if (app.api === api) app.toast(errorText(e), "error", id);
			}
		},
	},
	{ name: "stop", aliases: ["abort"], desc: msg("진행 중인 작업 중지"), needsChat: true, run: () => void app.abort(focusedId()) },
	{ name: "cancel", desc: msg("대기열 / 끼워 넣기 취소"), needsChat: true, run: () => app.openQueue(focusedId()) },
	{
		name: "copy",
		desc: msg("마지막 답변 복사"),
		needsChat: true,
		run: async () => {
			const id = focusedId();
			const last = app.chatOf(id)?.lastAssistant;
			const text = last?.blocks
				.filter((b): b is { type: "text"; text: string } => b.type === "text")
				.map((b) => b.text)
				.join("\n\n");
			if (!text) return void app.toast(t("복사할 답변이 없습니다"), "error", id);
			app.toast((await copyText(text)) ? t("마지막 답변을 복사했습니다") : t("복사하지 못했습니다"), "ok", id);
		},
	},
	{
		name: "btw",
		args: "<question>",
		desc: msg("기록에 남지 않는 짧은 사이드 질문"),
		needsChat: true,
		run: async (a) => {
			const id = focusedId();
			const q = a.trim();
			if (!q) return void app.toast(t("질문을 입력하세요. 예: /btw 이 함수는 어디서 호출돼?"), "error", id);
			if (!id) return;
			if (!isAcpChat(app.session(id))) return btw.ask(id, q);
			const api = app.api;
			if (!api) return false as const;
			const target = (await api.systemModelSettings()).settings.model;
			if (api !== app.api || id !== focusedId()) return false as const;
			if (!target) {
				app.toast(t("CLI에서 /btw를 쓰려면 시스템 모델을 설정하세요."), "info", id);
				return false as const;
			}
			const { provider, model } = target;
			pickList(t("최근 대화 텍스트와 질문을 시스템 모델에 보낼까요?"), [
				{ id: "no", title: t("취소") },
				{ id: "yes", title: `${provider} / ${model}`, sub: t("별도 API 요금이 발생할 수 있습니다.") },
			], choice => {
				if (choice === "yes" && api === app.api && id === focusedId()) btw.ask(id, q, { provider, model });
			});
		},
	},
	{
		name: "delete",
		aliases: ["remove", "rm"],
		desc: msg("대화 영구 삭제 · 복구 불가"),
		needsChat: true,
		run: () => {
			const s = app.session(focusedId());
			if (!s) return;
			pickList(t("정말 삭제할까요? 복구할 수 없습니다"), [{ id: "no", title: t("취소") }, { id: "yes", title: t("삭제: {title}", { title: sessionTitle(s.title) }), sub: dirLabel(s.cwd) }], (id) => {
				if (id === "yes") void app.remove(s.id).then((ok) => ok && app.toast(t("대화를 삭제했습니다")));
			});
		},
	},
];

// Stable default order: conversations → settings → execution → history → utilities.
const DEFAULT_ORDER = ["new", "clear", "model", "resume", "fork", "tree", "rename", "close", "cd", "compact", "goal", "budget", "retry", "stop", "cancel", "copy", "btw", "delete"];
export const isUnavailableInAcpChat = (cmd: Pick<SlashCommand, "name">, commands?: readonly { name: string }[]): boolean =>
	cmd.name === "compact" && !commands?.some(c => c.name === "compact");

// Keep disabled commands reserved (including aliases and ./clear); never pass them to the model as text.
const MAIN_ONLY = new Set(["resume", "close", "clear", "delete", "cd"]);
export const COMMANDS: SlashCommand[] = DEFAULT_ORDER.map((name) => {
	const cmd = DEFINITIONS.find((c) => c.name === name)!;
	if (!MAIN_ONLY.has(name)) return cmd;
	const reason = () => app.conversation ? msg("메인 창에서 사용하세요")
		: name === "clear" && app.chatPeek ? msg("미리 보기를 닫고 대화를 연 뒤 다시 시도하세요") : undefined;
	return {
		...cmd,
		get disabledReason() { return reason(); },
		run(arg: string) {
			const blocked = reason();
			if (blocked) return void app.toast(t(blocked), "info", focusedId());
			return cmd.run(arg);
		},
	};
});

/** Run a built-in command by name, as a shortcut would: with its "needs an open chat" rule applied. */
export function runCommand(name: string, arg = ""): void | false | Promise<void | false> {
	const cmd = COMMANDS.find((c) => c.name === name);
	if (!cmd) return;
	if (cmd.needsChat && !focusedId()) return void app.toast(t("열려 있는 대화가 없습니다"), "error");
	if (isAcpChat(app.session(focusedId())) && isUnavailableInAcpChat(cmd, app.chatOf(focusedId())?.acp?.commands)) {
		return void app.toast(t("CLI 채팅에서는 사용할 수 없습니다"), "info", focusedId());
	}
	return cmd.run(arg);
}

/**
 * Commands that extensions inside the server handle (`pi.registerCommand`). Picking one sends `/name args` as the
 * message; the server runs it instead of the model. A name the app or a client extension already uses stays theirs.
 */
export function serverCommands(taken: Set<string>): SlashCommand[] {
	return (app.serverCommands ?? [])
		.filter((c) => /^[a-z][a-z0-9-]*$/.test(c.name) && !taken.has(c.name))
		.map((c) => ({
			name: c.name,
			args: c.args ?? "[args]",
			desc: c.description || c.extension,
			disabledReason: app.conversation && app.chat?.compacting ? msg("압축이 끝난 뒤 다시 보내세요") : undefined,
			run: async (arg: string) => { await app.send(`${COMMAND_PREFIX}${c.name}${arg.trim() ? ` ${arg.trim()}` : ""}`, [], focusedId()); },
		}));
}

export function allCommands(): SlashCommand[] {
	const own = [...COMMANDS, ...extensions.commands];
	return [...own, ...serverCommands(new Set(own.map((c) => c.name)))];
}

/** Match English names and aliases only: exact, prefix, a word inside, then anywhere inside (`pact` → `/compact`). */
export function matchCommands(query: string): SlashCommand[] {
	const hasChat = !!focusedId();
	// A command is as good as its best-matching name, so an alias (`/reopen`) brings its command (`/resume`) to the top.
	const usable = allCommands().filter((c) => !c.needsChat || hasChat);
	return rankBy(usable, query, (c, q) => bestRank([c.name, ...(c.aliases ?? [])], q));
}

/** Argument recommendations appear only after a known finite-choice command and a space. */
export function argumentSuggestions(text: string): { cmd: SlashCommand; options: CommandArgument[]; empty: string } | null {
	if (!/^\/[a-z][a-z0-9-]*[ \t]+[^\r\n]*$/i.test(text)) return null;
	const parsed = parseSlash(text);
	if (!parsed?.cmd.argumentOptions) return null;
	const all = parsed.cmd.argumentOptions();
	const query = parsed.arg.trim().toLowerCase();
	if (parsed.cmd.argumentFree && !all.some((option) => option.value.toLowerCase().startsWith(query))) return null;
	return {
		cmd: parsed.cmd,
		// Free-text arguments (`/goal <objective>`) only suggest by prefix, so an objective is never mistaken for an action.
		options: parsed.cmd.argumentFree ? all.filter((option) => option.value.toLowerCase().startsWith(query)) : matchArguments(all, query),
		empty: all.length ? msg("일치하는 값이 없습니다") : (parsed.cmd.argumentEmpty ?? msg("선택할 값이 없습니다")),
	};
}

const argWords = (s: string) => s.toLowerCase().split(/[\s/_-]+/).filter(Boolean);

/**
 * Finite argument choices for what is typed so far, best first: the value (exact, prefix, a word inside, anywhere),
 * then the label the same way, then every typed word starting a word of either (`fast 2` → "Acme Fast 2").
 * Ties keep the command's own order.
 */
export function matchArguments<T extends { value: string; desc: string }>(options: readonly T[], query: string): T[] {
	return rankBy(options, query, (o, q) => {
		const v = matchRank(o.value, q);
		if (v < NO_MATCH) return v;
		const d = matchRank(o.desc, q);
		if (d < NO_MATCH) return 4 + d / 10;
		const words = argWords(q);
		const hay = argWords(`${o.value} ${o.desc}`);
		return words.length > 1 && words.every((w) => hay.some((h) => h.startsWith(w))) ? 5 : NO_MATCH;
	});
}

/** The finite argument values of the command a draft starts with (`/model …` → model ids), for the composer's argument chip. */
export function argumentValuesOf(text: string): string[] {
	if (!/^\s*\/[a-z][a-z0-9-]*[ \t]+\S/i.test(text)) return [];
	const parsed = parseSlash(text);
	return parsed?.cmd.argumentOptions ? parsed.cmd.argumentOptions().map((o) => o.value) : [];
}

/**
 * Rank a `prefix:name` entry: the whole token (`skill:rel` → `skill:release-notes`) or just the name, anywhere in it
 * (`notes`, `rel`). Typing the family prefix alone (`skill:`) keeps every entry of it.
 */
function familyRank(prefix: string, name: string, q: string): number {
	const full = `${prefix}:${name}`;
	const head = `${prefix.toLowerCase()}:`;
	if (q.startsWith(head)) return q === head ? 1 : matchRank(name, q.slice(head.length));
	return Math.min(matchRank(full, q), matchRank(name, q));
}

/** Skills as menu rows for a query like "ski", "skill:", "skill:rel" or "notes"; they come after the commands and never run on pick. */
export function matchSkills<T extends { name: string }>(skills: T[], query: string): T[] {
	return rankBy(skills, query, (k, q) => familyRank(SKILL_PREFIX.slice(0, -1), k.name, q));
}

/** Command-family entries (`prefix:name`) as menu rows for a query like "rev", "snip:" or "snip:rev". */
export function matchFamilyEntries<T extends { prefix: string; name: string; description?: string }>(entries: T[], query: string): T[] {
	return rankBy(entries, query, (k, q) => familyRank(k.prefix, k.name, q));
}

/** Built-in prompt templates (`/prompt:name`) as menu rows for queries like "rev", "prompt:", or "prompt:rev". */
export function matchTemplates<T extends { name: string }>(templates: T[], query: string): T[] {
	return rankBy(templates, query, (k, q) => familyRank("prompt", k.name, q));
}

/** Parse "/name rest" -> command + argument. Only the exact ./clear shorthand is also a command. */
export function parseSlash(text: string): { cmd: SlashCommand; arg: string } | null {
	const input = text.trim();
	const m = /^\/([a-z][a-z0-9-]*)(?:\s+([\s\S]*))?$/i.exec(input === "./clear" ? "/clear" : input);
	if (!m) return null;
	const name = m[1]!.toLowerCase();
	const cmd = allCommands().find((c) => c.name === name) ?? allCommands().find((c) => c.aliases?.includes(name));
	return cmd ? { cmd, arg: m[2] ?? "" } : null;
}
