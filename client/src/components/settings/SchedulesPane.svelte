<script lang="ts">
	import { localizeError } from "../../lib/ko-error";
	import { canScheduleSession } from "../../lib/agent-family";
	import { onDestroy, untrack } from "svelte";
	import Accordion from "../ui/Accordion.svelte";
	import Badge from "../ui/Badge.svelte";
	import InlineFacts from "../ui/InlineFacts.svelte";
	import Button from "../ui/Button.svelte";
	import Icon from "../ui/Icon.svelte";
	import ConfirmButton from "../ui/ConfirmButton.svelte";
	import EmptyState from "../ui/EmptyState.svelte";
	import ExtrasIntro from "../ui/ExtrasIntro.svelte";
	import FormField from "../ui/FormField.svelte";
	import ListBack from "../ui/ListBack.svelte";
	import ListGroup from "../ui/ListGroup.svelte";
	import ListItem from "../ui/ListItem.svelte";
	import Notice from "../ui/Notice.svelte";
	import Segmented from "../ui/Segmented.svelte";
	import Select from "../ui/Select.svelte";
	import SettingRow from "../ui/SettingRow.svelte";
	import Switch from "../ui/Switch.svelte";
	import { abortable } from "../../lib/abortable";
	import { listDetail } from "../../lib/dialog";
	import { backSteps } from "../../lib/back-steps.svelte";
	import { Api, ApiError, errorText } from "../../lib/api";
	import { createScheduledTask, type ScheduleAttempt } from "../../lib/schedule-create";
	import { keepDraft, ParkedForms } from "../../lib/settings-drafts.svelte";
	import { t } from "../../lib/i18n";
	import { fullTime, shortDate, tilde } from "../../lib/format";
	import { reflow, rowIn, rowOut } from "../../lib/motion";
	import {
		DEFAULT_HISTORY_DAYS,
		MAX_PROMPT,
		MAX_TASKS,
		MAX_TITLE,
		cadence,
		canAddSchedule,
		everyMs,
		everyProblem,
		isUsedUp,
		labelOf,
		parseLocal,
		purgeAt,
		resultOf,
		splitEvery,
		splitSchedules,
		toLocalInput,
		type EveryUnit,
	} from "../../lib/schedules";
	import { livePast, liveNext } from "../../lib/minute-clock.svelte";
	import { sessionTitle } from "../../lib/session-title";
	import { app } from "../../lib/store.svelte";
	import type { Schedule, Session } from "../../lib/types";

	/**
	 * Settings > Scheduled tasks. A task sends a prompt to an existing conversation once, or every so often. It never
	 * wakes a closed conversation and never queues behind a running one: that run is skipped and the list says so.
	 * The list and the form are for one server (`serverId`), read from and saved to that server only.
	 */
	let { serverId }: { serverId: string } = $props();

	const api = $derived.by(() => {
		const s = app.servers.find((x) => x.id === serverId);
		return s ? new Api({ baseUrl: s.baseUrl, token: s.token }) : null;
	});
	const link = $derived(app.links[serverId]);
	/** Active conversations of this server (a closed one cannot get a new task; its old tasks show as "닫은 대화"). */
	const sessions = $derived<Session[]>(link?.data.sessions ?? []);
	const eligible = $derived(sessions.filter(canScheduleSession));
	const sessionOf = (id: string) => sessions.find((x) => x.id === id);
	const serverRoot = $derived(link?.workspace?.root);
	const serverHome = $derived(link?.workspace?.home);
	const dedicatedSupported = $derived(app.scheduledSupported(serverId));

	/** Sentinel option in the conversation picker: creates a fresh `scheduled: true` session on save. */
	const NEW_SCHEDULED = "__new_scheduled__";

	let list = $state<Schedule[] | null>(null);
	let historyDays = $state(DEFAULT_HISTORY_DAYS);
	let savingHistory = $state(false);
	let loading = $state(true);
	let error = $state("");
	let busy = $state(false);

	const online = $derived(app.links[serverId]?.online ?? false);

	// Read again when a task changes (schedules_updated), the server reconnects, or the account behind it changes.
	$effect(() => {
		void app.schedulesTick;
		const a = api;
		if (!a || !online) return;
		untrack(() => { if (!list) loading = true; });
		return abortable((signal) => a.schedules(undefined, signal), {
			ok: (r) => {
				list = r.schedules;
				if (typeof r.historyDays === "number") historyDays = r.historyDays;
				error = "";
			},
			fail: (e) => (error = errorText(e)),
			done: () => (loading = false),
		});
	});

	const historyOptions = $derived([
		{ value: "1", label: t("1일 뒤") },
		{ value: "3", label: t("3일 뒤") },
		{ value: "7", label: t("7일 뒤") },
		{ value: "14", label: t("14일 뒤") },
		{ value: "30", label: t("30일 뒤") },
		{ value: "0", label: t("자동 삭제 안 함") },
	]);
	const historyKeepMs = $derived(historyDays * 86_400_000);

	async function changeHistoryDays(raw: string) {
		const next = Number(raw);
		const a = api;
		if (!a || savingHistory || !Number.isInteger(next) || next === historyDays) return;
		const prev = historyDays;
		historyDays = next;
		savingHistory = true;
		error = "";
		try {
			const res = await a.setScheduleSettings({ historyDays: next });
			historyDays = res.historyDays;
			app.schedulesTick++;
		} catch (e) {
			historyDays = prev;
			if (e instanceof ApiError && e.status === 404) {
				app.toast(t("서버를 업데이트하면 자동 삭제 기간을 저장할 수 있습니다"), "info");
			} else {
				error = errorText(e);
			}
		} finally {
			savingHistory = false;
		}
	}

	async function reload() {
		if (!api) return;
		try {
			list = (await api.schedules()).schedules;
		} catch (e) {
			error = errorText(e);
		}
	}

	const split = $derived(splitSchedules((list ?? []).filter((s) => !hidden.includes(s.id))));
	const pending = $derived(split.pending);
	const finished = $derived(split.finished);
	// finished one-time tasks are history: they do not take one of the MAX_TASKS places
	const full = $derived(pending.length >= MAX_TASKS);
	let historyOpen = $state(false);

	/** Runs an action on the server, then re-reads the list. Returns whether it worked. */
	async function act(fn: (a: Api) => Promise<unknown>): Promise<boolean> {
		if (!api || busy) return false;
		busy = true;
		error = "";
		try {
			await fn(api);
			await reload();
			return true;
		} catch (e) {
			error = errorText(e);
			return false;
		} finally {
			busy = false;
		}
	}

	/* ---------- form ---------- */
	type Form = {
		/** The task being edited; null = a new one */
		original: Schedule | null;
		sessionId: string;
		/** Working directory for a newly created dedicated scheduled session ("" = server default) */
		cwd: string;
		title: string;
		prompt: string;
		kind: "once" | "interval";
		/** datetime-local value */
		at: string;
		amount: number | undefined;
		unit: EveryUnit;
		/** Switching a used-up one-time task back on: the new time is required */
		revive: boolean;
	};
	let form = $state<Form | null>(null);
	// a half-filled schedule survives leaving the section or Settings
	keepDraft(() => `schedule:${serverId}`, () => form, (f) => (form = f));
	const parked = new ParkedForms<Form>(() => `schedule:${serverId}`);
	let formId = "add";
	/** What was typed before a Back, on top of the task as it is now (only fields that differ from it are saved). */
	function openForm(id: string, fresh: Form) {
		formId = id;
		form = { ...parked.open(id, fresh), original: fresh.original };
	}
	let formError = $state("");
	/** What earlier tries of this new task left on the server (see createScheduledTask). */
	let attempt: ScheduleAttempt = {};
	/** A neutral line above a form that is not wrong yet (scheduling a past task again). */
	let formNote = $state("");

	function closeForm() {
		// Restoring a reschedule draft rebuilds the pane with the history fold closed.
		if (form?.original && isUsedUp(form.original)) historyOpen = true;
		form = null;
	}
	/** Back keeps what was typed for the next time this form opens; Cancel (`closeForm`) drops it. */
	function backToList() {
		if (form) parked.park(form.original ? `edit:${form.original.id}:${form.revive}` : formId, form);
		closeForm();
	}
	backSteps(() => (form ? 1 : 0), backToList, () => !busy);
	function add(sessionId?: string) {
		const fallback = dedicatedSupported
			? NEW_SCHEDULED
			: (app.activeId && canScheduleSession(sessionOf(app.activeId)) ? app.activeId : (eligible[0]?.id ?? ""));
		const target = sessionId && canScheduleSession(sessionOf(sessionId)) ? sessionId : fallback;
		const defaultCwd = serverId === app.serverId && app.workdir && app.workdir !== "." ? app.workdir : "";
		attempt = {};
		openForm(sessionId ? `add:${sessionId}` : "add", { original: null, sessionId: target, cwd: defaultCwd, title: "", prompt: "", kind: "interval", at: "", amount: 1, unit: "hour", revive: false });
		formError = "";
		formNote = "";
	}
	function edit(s: Schedule, revive = false) {
		const e = splitEvery(s.everyMs ?? 3_600_000);
		openForm(`edit:${s.id}:${revive}`, {
			original: s,
			sessionId: s.sessionId,
			cwd: "",
			title: s.title ?? "",
			prompt: s.prompt,
			kind: s.kind,
			at: revive || !s.runAt ? "" : toLocalInput(s.runAt),
			amount: e.amount,
			unit: e.unit,
			revive,
		});
		// From the past tasks this is a normal step, not a mistake: say what happens instead of warning.
		const again = revive && isUsedUp(s);
		formNote = again ? t("새 시각을 정하면 예정된 작업으로 돌아갑니다.") : "";
		formError = revive && !again ? t("지난 시각입니다. 새 시각을 정해야 다시 켤 수 있습니다.") : "";
	}

	// A conversation's menu ("예약 추가") opens this page with that conversation chosen.
	$effect(() => {
		const id = app.scheduleFor;
		if (!id || !api) return;
		app.scheduleFor = null;
		untrack(() => add(id));
	});

	// The dedicated scheduled section's "+" button opens this page directly on the new-task form (matching server only).
	$effect(() => {
		if (app.scheduleCreate !== serverId || !api) return;
		app.scheduleCreate = null;
		untrack(() => add());
	});

	// A task's row above the input opens this page with that task in the edit form (a used-up or past one-time task
	// asks for a new time, as "다시 예약" does). Waits for the list; a task that is gone by then just shows the list.
	$effect(() => {
		const id = app.scheduleEdit;
		if (!id || !list) return;
		app.scheduleEdit = null;
		const s = list.find((x) => x.id === id);
		if (s) untrack(() => edit(s, s.kind === "once" && (isUsedUp(s) || (!s.enabled && (s.runAt ?? 0) <= Date.now()))));
	});

	async function submit(e: Event) {
		e.preventDefault();
		const f = form;
		if (!f || busy) return;
		const prompt = f.prompt;
		if (!prompt.trim()) return void (formError = t("프롬프트를 입력하세요."));
		if (prompt.length > MAX_PROMPT) return void (formError = t("프롬프트는 {n}자까지 쓸 수 있습니다.", { n: MAX_PROMPT }));
		const creatingDedicated = !f.original && f.sessionId === NEW_SCHEDULED;
		if (!f.original && !creatingDedicated && !canScheduleSession(sessionOf(f.sessionId))) return void (formError = t("대화를 고르세요."));
		const title = f.title.trim() || null;
		let runAt: number | null = null;
		let every: number | null = null;
		if (f.kind === "once") {
			runAt = parseLocal(f.at);
			if (runAt === null) return void (formError = t("날짜와 시각을 입력하세요."));
			if (runAt <= Date.now()) return void (formError = t("지난 시각은 고를 수 없습니다."));
		} else {
			const amount = f.amount ?? Number.NaN;
			const problem = everyProblem({ amount, unit: f.unit });
			if (problem) return void (formError = problem);
			every = everyMs({ amount, unit: f.unit });
		}
		const o = f.original;
		const ok = await act(async (a) => {
			if (o) {
				return a.patchSchedule(o.id, {
					title,
					prompt,
					// Only what changed is sent: an interval is re-timed from now when its length is sent, a one-time task must be in the future.
					...(f.kind === "once" && (f.revive || runAt !== o.runAt) ? { runAt } : {}),
					...(f.kind === "interval" && every !== o.everyMs ? { everyMs: every } : {}),
					...(f.revive ? { enabled: true } : {}),
				});
			}
			const cwd = f.cwd.trim();
			const chatTitle = title ?? (prompt.trim().split(/\r?\n/, 1)[0]?.slice(0, 60) || t("예약 전용 대화"));
			return createScheduledTask(
				a,
				creatingDedicated ? { newChat: { title: chatTitle, ...(cwd ? { cwd } : {}), scheduled: true } } : { sessionId: f.sessionId },
				{ title, prompt, kind: f.kind, ...(f.kind === "once" ? { runAt } : { everyMs: every }) },
				{ attempt, known: new Set(list?.map((x) => x.id)), onchat: (chat) => app.addScheduledChat(serverId, chat) },
			);
		});
		if (ok) form = null;
		else {
			formError = error;
			error = "";
		}
	}

	/* ---------- row actions ---------- */
	function toggle(s: Schedule, on: boolean) {
		// A one-time task that already ran (or whose time passed) needs a new time before it can be switched on.
		if (on && s.kind === "once" && (s.runAt ?? 0) <= Date.now()) return edit(s, true);
		void act((a) => a.patchSchedule(s.id, { enabled: on }));
	}
	const runNow = (s: Schedule) => act((a) => a.runSchedule(s.id));

	/* ---------- delete with undo ---------- */
	/**
	 * A delete waits UNDO_MS before it reaches the server; meanwhile the task is hidden and a bar at the bottom of the page offers
	 * "되돌리기". The bar lives in the pane, not in a global toast: the settings dialog covers the toast strip.
	 */
	const UNDO_MS = 5000;
	type Pending = { key: number; ids: string[]; text: string; timer: ReturnType<typeof setTimeout>; sent?: boolean };
	let pendingDeletes = $state<Pending[]>([]);
	const hidden = $derived(pendingDeletes.flatMap((d) => d.ids));
	const lastDelete = $derived(pendingDeletes.filter((d) => !d.sent).at(-1) ?? null);
	let seq = 0;

	async function commit(d: Pending) {
		if (d.sent) return;
		clearTimeout(d.timer);
		// Past this point it cannot be undone: the bar goes, the rows stay hidden.
		d.sent = true;
		pendingDeletes = pendingDeletes.map((x) => (x.key === d.key ? { ...x, sent: true } : x));
		const failed: string[] = [];
		const a = api;
		if (a) for (const id of d.ids) await a.deleteSchedule(id).catch(() => failed.push(id));
		await reload();
		pendingDeletes = pendingDeletes.filter((x) => x.key !== d.key);
		if (failed.length) error = t("예약 작업을 지우지 못했습니다");
	}
	function remove(ids: string[], text: string) {
		if (!api || !ids.length) return;
		const key = ++seq;
		const d: Pending = { key, ids, text, timer: setTimeout(() => { const x = pendingDeletes.find((p) => p.key === key); if (x) void commit(x); }, UNDO_MS) };
		pendingDeletes = [...pendingDeletes, d];
	}
	function undo(d: Pending) {
		clearTimeout(d.timer);
		pendingDeletes = pendingDeletes.filter((x) => x.key !== d.key);
	}
	// Leaving the page does not cancel a delete: what is still waiting goes out now.
	onDestroy(() => {
		for (const d of pendingDeletes) void commit(d);
	});
	const removeOne = (s: Schedule) => remove([s.id], t("‘{name}’ 작업을 지웠습니다", { name: labelOf(s, 30) }));
	const clearHistory = () => remove(finished.map((s) => s.id), t("지난 작업 {n}개를 지웠습니다", { n: finished.length }));

	const sessionLabel = (id: string) => {
		const s = sessionOf(id);
		if (!s) return t("닫은 대화");
		return `${sessionTitle(s.title)}${s.name ? ` · @${s.name}` : ""}${s.scheduled ? ` · ${t("예약 전용")}` : ""}`;
	};
	function openTarget(sessionId: string) {
		app.schedulesDialog = false;
		app.settingsOpen = false;
		void app.openAnyOn(serverId, sessionId);
	}
	/** The time field of a task being scheduled again: it is the one thing to fill in, often below the fold. */
	const focusWhen = (node: HTMLElement, on: boolean) => {
		if (!on) return;
		node.scrollIntoView({ block: "center" });
		node.focus({ preventScroll: true });
	};
	const sessionOptions = $derived([
		...(!form?.original && dedicatedSupported ? [{ value: NEW_SCHEDULED, label: t("새 예약 전용 대화 만들기") }] : []),
		...(form?.original ? sessions : eligible).map((s) => ({ value: s.id, label: sessionLabel(s.id) })),
	]);
	const unitOptions = $derived([
		{ id: "minute" as const, label: t("분") },
		{ id: "hour" as const, label: t("시간") },
		{ id: "day" as const, label: t("일") },
	]);
	const minAt = $derived(toLocalInput(Date.now()));
</script>

<div class="body" class:schedule-editor={!!form} aria-busy={loading} use:listDetail={form ? (form.original ? `edit:${form.original.id}` : "add") : null}>
	{#if error}<Notice tone="warn">{error}</Notice>{/if}
	{#if !form}
		<ExtrasIntro what={t("정해진 때나 일정한 간격으로 대화에 프롬프트를 자동으로 보냅니다. 새 예약 전용 대화로 만들면 일반 작업 폴더 목록과 섞이지 않습니다.")} />
	{/if}

	{#if form}
		<form class="form" onsubmit={submit}>
			<ListBack title={form.original ? t("예약 수정") : t("예약 추가")} onclick={backToList} disabled={busy} />
			{#if formError}<Notice tone="warn">{formError}</Notice>{/if}
			<FormField label={t("대화")} group>
				<Select label={t("대화")} value={form.sessionId} options={sessionOptions} disabled={!!form.original} placeholder={t("대화를 고르세요")} onchange={(id) => { if (form) form.sessionId = id; }} />
			</FormField>
			{#if !form.original && form.sessionId === NEW_SCHEDULED}
				<FormField label={t("작업 폴더 (선택)")} hint={t("비워 두면 서버 기본 폴더에서 시작합니다. 예약 전용 대화는 사이드바의 예약 목록에 따로 표시됩니다.")}>
					<input class="field mono" bind:value={form.cwd} placeholder={serverRoot ? tilde(serverRoot, serverHome) : t("서버 기본 폴더")} autocomplete="off" />
				</FormField>
			{/if}
			<FormField label={t("이름 (선택)")}>
				<input class="field" bind:value={form.title} maxlength={MAX_TITLE} placeholder={t("예: 아침 점검")} autocomplete="off" />
			</FormField>
			<FormField label={t("보낼 프롬프트")}>
				<textarea class="field area" onfocus={(e) => e.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest" })} bind:value={form.prompt} rows="4" maxlength={MAX_PROMPT} placeholder={t("대화에 그대로 보낼 내용")} required></textarea>
			</FormField>
			{#if !form.original}
				<FormField label={t("실행")} group>
					<Segmented label={t("실행")} value={form.kind} options={[{ id: "interval", label: t("반복") }, { id: "once", label: t("한 번") }]} onchange={(id) => { if (form) form.kind = id; }} />
				</FormField>
			{/if}
			{#if form.kind === "once"}
				<!-- the note sits under the one field to fill in, on the form's gutter (a bare info Notice has no box on this page and floated 12px in) -->
				<FormField label={t("날짜와 시각")} hint={formNote || undefined}>
					<input class="field" type="datetime-local" bind:value={form.at} min={minAt} required use:focusWhen={form.revive} />
				</FormField>
			{:else}
				<FormField label={t("반복 간격")} hint={t("5분부터 30일까지. 저장하거나 켠 때부터 셉니다.")} group>
					<div class="every">
						<input class="field" type="number" inputmode="numeric" min="1" step="1" bind:value={form.amount} aria-label={t("간격 숫자")} required />
						<Segmented label={t("간격 단위")} value={form.unit} options={unitOptions} onchange={(id) => { if (form) form.unit = id; }} />
					</div>
				</FormField>
			{/if}
			<div class="actions form-actions">
				<Button onclick={closeForm} disabled={busy}>{t("취소")}</Button>
				<Button variant="primary" type="submit" disabled={busy}>{form.revive ? t("다시 예약") : t("저장")}</Button>
			</div>
		</form>
	{:else if !list && loading}
		<EmptyState loading />
	{:else if list}
		<ListGroup title={t("예약 작업")} count={t("{n}/{max}개", { n: pending.length, max: MAX_TASKS })}>
			<ul class="list">
				{#each pending as s (s.id)}
					{@const result = resultOf(s)}
					<li animate:reflow in:rowIn out:rowOut>
						<ListItem off={!s.enabled}>
							{#snippet title()}
								<span class="name">{labelOf(s)}</span>
								<InlineFacts items={[cadence(s), result?.tone === "ok" && result.label]} />
								{#if result && result.tone !== "ok"}<Badge size="sm" tone={result.tone}>{result.label}</Badge>{/if}
							{/snippet}
							{#snippet actions()}
								<Button size="sm" onclick={() => runNow(s)} disabled={busy}>{t("지금 실행")}</Button>
								<Button size="sm" data-list-key="edit:{s.id}" onclick={() => edit(s)} disabled={busy}>{t("수정")}</Button>
								<Button size="sm" variant="danger" onclick={() => removeOne(s)} disabled={busy}>{t("삭제")}</Button>
							{/snippet}
							{#snippet trail()}<Switch checked={s.enabled} disabled={busy} onchange={(on) => toggle(s, on)} label={labelOf(s)} />{/snippet}
							<p class="desc">{s.prompt}</p>
							<p class="meta">
								{#if sessionOf(s.sessionId)}<button type="button" class="sess-link" onclick={() => openTarget(s.sessionId)} data-tip={t("이 대화 열기")}>{sessionLabel(s.sessionId)}</button>{:else}{t("닫은 대화")}{/if}{" · "}
								{#if s.enabled && s.nextRunAt}<span data-tip={fullTime(s.nextRunAt)}>{t("다음 실행 {when}", { when: liveNext(s.nextRunAt) })}</span>
								{:else}{t("꺼져 있음")}{/if}
								{#if s.lastRunAt}{" · "}<span data-tip={fullTime(s.lastRunAt)}>{t("마지막 {when}", { when: livePast(s.lastRunAt) })}</span>{/if}
							</p>
							{#if s.lastStatus === "error" && s.lastError}<p class="meta err">{localizeError(s.lastError)}</p>{/if}
						</ListItem>
					</li>
				{:else}
					<EmptyState as="li">{finished.length ? t("예정된 작업이 없습니다.") : t("예약된 작업이 없습니다.")}</EmptyState>
				{/each}
			</ul>
		</ListGroup>
		{#if full}
			<p class="hint">{t("예약 작업은 {n}개까지 만들 수 있습니다.", { n: MAX_TASKS })}</p>
		{:else if !canAddSchedule(dedicatedSupported, eligible.length)}
			<p class="hint">{sessions.length ? t("이 CLI 대화를 예약하려면 연결된 서버를 업데이트하세요.") : t("예약할 대화가 없습니다. 먼저 대화를 시작하세요.")}</p>
		{:else}
			<Button variant="dashed" data-list-key="add" onclick={() => add()}><Icon name="plus" /> {t("예약 추가")}</Button>
		{/if}
		<p class="hint">{historyDays > 0
				? t("대화가 그때 실행 중이거나 닫혀 있으면 보내지 않고 건너뜁니다. 서버가 꺼져 있던 동안 놓친 반복은 한 번만 실행하고, 하루 넘게 지난 한 번짜리는 실행하지 않습니다. 연속 5번 실패하면 꺼집니다. 실행을 마친 한 번짜리는 지난 작업으로 옮겨지고 {days}일 뒤 지워집니다.", { days: historyDays })
				: t("대화가 그때 실행 중이거나 닫혀 있으면 보내지 않고 건너뜁니다. 서버가 꺼져 있던 동안 놓친 반복은 한 번만 실행하고, 하루 넘게 지난 한 번짜리는 실행하지 않습니다. 연속 5번 실패하면 꺼집니다. 실행을 마친 한 번짜리는 지난 작업으로 옮겨지며 자동으로 지워지지 않습니다.")}</p>
		<section class="set-group">
			<SettingRow label={t("지난 작업 자동 삭제")} hint={t("실행을 마친 한 번짜리 작업의 보관 기간입니다.")}>
				<div class="keep-select">
					<Select label={t("지난 작업 자동 삭제")} value={String(historyDays)} options={historyOptions} disabled={savingHistory} onchange={changeHistoryDays} />
				</div>
			</SettingRow>
		</section>
		{#if finished.length}
			<!-- "text", not "line": the line variant pads its body 4px and would pull these cards off the gutter of the cards above -->
			<Accordion variant="text" bind:open={historyOpen}>
				{#snippet head()}<span class="hhead">{t("지난 작업")}</span><span class="hhead count">{t("{n}개", { n: finished.length })}</span>{/snippet}
				<div class="history">
					<p class="hint">
						{#if historyDays > 0}
							{t("실행을 마친 한 번짜리 작업입니다. 마지막 실행 {days}일 뒤 자동으로 지워집니다.", { days: historyDays })}
						{:else}
							{t("실행을 마친 한 번짜리 작업입니다. 자동으로 지워지지 않습니다.")}
						{/if}
					</p>
					<ul class="list">
						{#each finished as s (s.id)}
							{@const result = resultOf(s)}
							<li animate:reflow in:rowIn out:rowOut>
								<ListItem off>
									{#snippet title()}
										<span class="name">{labelOf(s)}</span>
										{#if result}<Badge size="sm" tone={result.tone}>{result.label}</Badge>{/if}
									{/snippet}
									{#snippet actions()}
										<Button size="sm" data-list-key="edit:{s.id}" onclick={() => edit(s, true)} disabled={busy || full}>{t("다시 예약")}</Button>
										<Button size="sm" variant="danger" onclick={() => removeOne(s)} disabled={busy}>{t("삭제")}</Button>
									{/snippet}
									<p class="desc">{s.prompt}</p>
									<p class="meta">
										{#if sessionOf(s.sessionId)}<button type="button" class="sess-link" onclick={() => openTarget(s.sessionId)} data-tip={t("이 대화 열기")}>{sessionLabel(s.sessionId)}</button>{:else}{t("닫은 대화")}{/if}{#if historyDays > 0 || s.lastRunAt}{" · "}{/if}
										{#if historyDays > 0}
											{#if s.lastRunAt}<span data-tip={fullTime(s.lastRunAt)}>{s.lastStatus?.startsWith("skipped") ? t("{when} 건너뜀 · {day}에 지워짐", { when: livePast(s.lastRunAt), day: shortDate(purgeAt(s, historyKeepMs)) }) : t("{when} 실행 · {day}에 지워짐", { when: livePast(s.lastRunAt), day: shortDate(purgeAt(s, historyKeepMs)) })}</span>
											{:else}{t("{day}에 지워짐", { day: shortDate(purgeAt(s, historyKeepMs)) })}{/if}
										{:else if s.lastRunAt}
											<span data-tip={fullTime(s.lastRunAt)}>{s.lastStatus?.startsWith("skipped") ? t("{when} 건너뜀", { when: livePast(s.lastRunAt) }) : t("{when} 실행", { when: livePast(s.lastRunAt) })}</span>
										{/if}
									</p>
									{#if s.lastStatus === "error" && s.lastError}<p class="meta err">{localizeError(s.lastError)}</p>{/if}
								</ListItem>
							</li>
						{/each}
					</ul>
					<div class="actions">
						<ConfirmButton size="sm" danger confirmLabel={t("정말 모두 지우기")} onconfirm={clearHistory} disabled={busy}>{t("지난 작업 모두 지우기")}</ConfirmButton>
					</div>
				</div>
			</Accordion>
		{/if}
	{/if}
	{#if lastDelete}
		{@const d = lastDelete}
		<div class="undo">
			<Notice tone="ok" raised animated role="status">
				{d.text}
				{#snippet action()}<Button size="sm" onclick={() => undo(d)}>{t("되돌리기")}</Button>{/snippet}
			</Notice>
		</div>
	{/if}
</div>

<style>
	.body { display: flex; flex-direction: column; gap: var(--dlg-gap); }
	.hint { margin: 0; font-size: var(--fs-xs); line-height: 18px; color: var(--text-dim); }
	.list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
	.err { color: var(--danger); }
	.count { font-weight: 400; color: var(--text-faint); }
	/* whole-pixel line box: the inherited body line-height made the fold's header 18.59px tall */
	.hhead { line-height: 20px; }
	.history { display: flex; flex-direction: column; gap: 8px; }
	.keep-select { width: 152px; }
	/* pinned to the bottom of the scrolling settings page while a delete can still be undone; above the cards (a local layer) */
	.undo { position: sticky; bottom: 16px; z-index: 1; }
	.schedule-editor { flex: 1 0 auto; }
	.form { display: flex; flex: 1 0 auto; flex-direction: column; gap: var(--dlg-gap); }
	.form-actions { margin-top: auto; }
	.area { height: auto; padding: 8px 12px; resize: vertical; font-size: var(--fs-sm); line-height: 1.5; }
	/* touch: 16px, or iOS zooms the page in when the field takes focus */
	@media (pointer: coarse) { .area { font-size: var(--fs-lg); } }
	.every { display: grid; grid-template-columns: 96px minmax(0, 1fr); gap: 8px; align-items: stretch; }
	/* the Segmented beside it is 44px tall: the number field takes the same height instead of floating 2px inside it */
	.every :global(.field) { height: auto; }
	.actions { display: flex; justify-content: flex-end; gap: 8px; }
	/* the prompt can be long: ListItem clamps .desc to three lines, and a prompt keeps its own line breaks */
	.list :global(.desc) { white-space: pre-line; }
	.sess-link {
		padding: 0;
		border: 0;
		background: none;
		color: inherit;
		font: inherit;
		text-align: left;
		cursor: pointer;
		text-decoration: underline;
		text-decoration-color: color-mix(in srgb, currentColor 35%, transparent);
		text-underline-offset: 2px;
	}
	@media (hover: hover) {
		.sess-link:hover {
			color: var(--text);
			text-decoration-color: currentColor;
		}
	}
</style>
