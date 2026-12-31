<script lang="ts" module>
	import type { Outgoing } from "../../lib/chat.svelte";
	import { claimMemoryDraft, deleteMemoryDraft, isDraftForgotten, memoryDrafts as drafts, releaseMemoryDraft, setMemoryDraft } from "../../lib/composer/memory-drafts";
</script>

<script lang="ts">
	import Guard from "../ui/Guard.svelte";
	import Button from "../ui/Button.svelte";
	import { ApiError, errorText } from "../../lib/api";
	import ExtensionMount from "../extensions/ExtensionMount.svelte";
	import ExtensionPart from "../extensions/ExtensionPart.svelte";
	import { flushSync, tick, untrack } from "svelte";
	import type { ViewerImage } from "../../lib/store/ui-overlay.svelte";
	import { matchMentions, peerMentions } from "../../lib/peers";
	import { abortable } from "../../lib/abortable";
	import { DebouncedList } from "../../lib/debounced-list.svelte";
	import { newHistory, stepHistory } from "../../lib/prompt-history";
	import { followUps } from "../../lib/composer/follow-ups.svelte";
	import { composerBinding, enterPlan, followUpOwnsEnter, historyKey, lastPromptOf, menuAria, menuYieldsArrow, recallLastPrompt, sentPrompts as sentPromptsOf, shouldDeferEnter } from "../../lib/composer/input-keys";
	import { Ime } from "../../lib/composer/ime";
	import { typedAfter } from "../../lib/composer/draft-base";
	import { fileDropArea } from "../../lib/composer/file-drop";
	import { acceptsSessionDrop, insertSessionMention, resolveSessionDropName } from "../../lib/composer/session-drop";
	import { drag, dropTarget, type DropOpts } from "../../lib/dnd.svelte";
	import { fileRows, folderRows, isCliCommandMessage, preserveCliIndentation, matchCliCommands, mentionRows, menuKey, menuKindOf, menuOpen, optionRows, orderSlashEntries, PROMPT_PREFIX, slashRows, starredFirst, slashScopeOf, type SlashEntry } from "../../lib/slash-menu";
	import { htmlImages, pastedMessage, shiftImageTokens } from "../../lib/rich-copy";
	import type { ImageBlock, ScheduleInput } from "../../lib/types";
	import { baseName, fileRejection, MAX_IMAGES, previewKind, uploadFileToDraft } from "../../lib/files";
	import { workDir } from "../../lib/nav";
	import { workspaceViewer } from "../../lib/workspace-viewer.svelte";
	import { workspaceDrop, WORKSPACE_FILE_MIME } from "../../lib/workspace-edits";
	import { topLayer } from "../../lib/dialog";
	import { recoverPrefill, applyRestoredMessages, dropAttachmentToken, extractSkillNames, insertToken, mentionAt, promptInputText, replaceMention, slashAt, tokenizeComposer, type Mention } from "../../lib/composer-text";
	import ComposerEditor from "./ComposerEditor.svelte";
	import RowMenu, { type RowMenuItem } from "../ui/RowMenu.svelte";
	import Icon from "../ui/Icon.svelte";
	import IconButton from "../ui/IconButton.svelte";
	import { outsideCode } from "@shared/mention-code";
	import { modelQuery } from "@shared/model-mentions";
	import { accountUsage } from "../../lib/account-limit-view.svelte";
	import { modelRows } from "../../lib/model-mentions";
	import { modelRefName } from "../../lib/model-name";
	import ModelPicker from "../models/ModelPicker.svelte";
	import AcpPlan from "./AcpPlan.svelte";
	import { canScheduleSession, isAcpChat, isAcpProvider } from "../../lib/agent-family";
	import RetryNotice from "./RetryNotice.svelte";
	import QueueRecovery from "./QueueRecovery.svelte";
	import SlotWaitNotice from "./SlotWaitNotice.svelte";
	import { sendLocked, toggleSendLock } from "../../lib/composer/send-lock.svelte";
	import SendControls from "./SendControls.svelte";
	import ScheduleSheet from "./ScheduleSheet.svelte";
	import { createScheduledTask, type ScheduleAttempt } from "../../lib/schedule-create";
	import { whenLabel } from "../../lib/schedule-send";
	import { cadence, MAX_PROMPT, MAX_TASKS } from "../../lib/schedules";
	import UploadProgress from "./UploadProgress.svelte";
	import VoiceInput from "./VoiceInput.svelte";
	import VoiceRecording from "./VoiceRecording.svelte";
	import AttachmentStrip from "./AttachmentStrip.svelte";
	import QueuedList from "./QueuedList.svelte";
	import { mcpSummary } from "../../lib/mcp-server";
	import StatusLine from "./StatusLine.svelte";
	import ExtensionPanels from "../extensions/ExtensionPanels.svelte";
	import SlashMenu from "./SlashMenu.svelte";
	import { cdArgOf, cdCompletion, cdHint, cdRowsOf, cdTab } from "../../lib/workdir-path";
	import { allCommands, argumentSuggestions, argumentValuesOf, commandText, isUnavailableInAcpChat, matchCommands, matchFamilyEntries, matchSkills, matchTemplates, parseSlash, SKILL_PREFIX, type SlashCommand } from "../../lib/commands";
	import { composerWarmTimers } from "../../lib/acp-warm";
	import { app } from "../../lib/store.svelte";
	import { getPane } from "../../lib/pane";
	import { extensions } from "../../lib/extensions/host.svelte";
	import { makeQuote } from "../../lib/quote";
	import { Attachments, rejectionText, releaseFiles } from "../../lib/attachments.svelte";
	import DropZone from "./DropZone.svelte";
	import ReplyBadge from "./ReplyBadge.svelte";
	import FileStrip from "./FileStrip.svelte";
	import { keepKeyboard, typingOnTouch } from "../../lib/focus";
	import { isTouch, uid } from "../../lib/format";
	import { fileKeyTarget, shouldTakeFocus } from "../../lib/focus-guard";
	import { isNavShortcutEvent, navChain } from "../../lib/nav-focus";
	import { buildCombo, formatCombo, keyName, shortcutTitle, shownBinding } from "../../lib/keys";
	import { msg, t } from "../../lib/i18n";
	import { uniqueBy } from "../../lib/unique";
	import { voice } from "../../lib/voice.svelte";
	import { AVAILABILITY_TEXT, FAILURE_TEXT, micFailure } from "../../lib/voice";
	import { AudioCapture, recordingFormat } from "../../lib/composer/audio-capture";
	import { mediaAttachments } from "../../lib/composer/media-attachments";
	import { keyboardImages } from "../../lib/composer/keyboard-images";
	import { K } from "../../lib/persist";
	import { claimLegacyDraft, consumeDraft, draftStorageKey, freshDraft, loadDraft, saveDraft } from "../../lib/composer/saved-drafts";
	import { verifyDraftWrite, registerDraftWriter } from "../../lib/composer/draft-flush";
	import { clearLiveDraft, setLiveDraft } from "../../lib/composer/draft-state.svelte";
	import { attachmentsSignature, loadAttachments, saveAttachments } from "../../lib/composer/saved-attachments";

	const domId = $props.id();
	const menuListId = `${domId}-menu`;
	const menuOptionId = (i: number) => `${domId}-menu-opt-${i}`;
	let { centered = false }: { centered?: boolean } = $props();
	const pane = getPane();
	const chat = $derived(app.chatOf(pane.id));
	/** This conversation's scheduled tasks (the open server's list, kept current by App), enabled only. */
	const scheduled = $derived(app.schedules.listOf(app.serverId, pane.id));
	const goal = $derived(app.goals.of(app.serverId, pane.id));
	const hasQueue = $derived(!!(chat?.waiting.length || ((scheduled.length || goal) && app.serverId && pane.id)));

	// Unsent input survives switching to another session and back (kept per session; "" = new chat), and a restart.
	let text = $state("");
	let caret = $state(0);
	let editor: ComposerEditor | undefined = $state();
	let fileInput: HTMLInputElement | undefined = $state();
	let cameraInput: HTMLInputElement | undefined = $state();
	let capturePhase = $state<"opening" | "recording" | "finishing" | null>(null);
	const attached = new Attachments({
		vision: () => vision,
		error: (m) => app.toast(m, "error", pane.id),
		notice: (m) => app.toast(m, "info", pane.id),
		imageAdded: (n) => insertAttachmentToken(`#image${n}`),
		fileAdded: (n) => insertAttachmentToken(`#file${n}`),
	});
	/** Message being answered: shown as a badge above the input, quoted into the prompt on send (never pasted into the text). */
	let reply = $state<{ text: string; who?: string } | null>(null);
	const replyPreview = $derived(reply ? reply.text.replace(/\s+/g, " ").trim() : "");
	let dragging = $state<"pane" | "box" | null>(null);
	const ime = new Ime();

	const running = $derived(chat?.running ?? false);
	const acpChat = $derived(isAcpChat(app.session(pane.id)));
	const runningEnter = $derived(acpChat ? app.prefs.cliRunningEnter : app.prefs.runningEnter);
	const acp = $derived(acpChat ? chat?.acp : undefined);
	const compacting = $derived(chat?.compacting ?? false);
	/** Most recent prompt of this conversation: Up brings it back into the empty input. */
	const lastPrompt = $derived(lastPromptOf(chat?.items));
	// A hidden window can miss the initial hint or outlive its standby. Retry on return,
	// only for the focused composer. The store coalesces window focus, typing and menu hints.
	$effect(() => {
		if (!pane.focused || app.net !== "online" || !app.sessionsLoaded) return;
		const id = pane.id;
		const choice = id ? app.session(id) : app.draft;
		if (!choice?.model || !isAcpProvider(choice.provider)) return;
		const sid = app.serverId, cwd = app.workdir;
		const prepare = () => {
			if (document.visibilityState !== "visible" || app.isSending(id)) return;
			if (id) app.warmChat(id);
			else app.prepareChat(sid, cwd, "draft");
		};
		// A short draft may receive no more input after a folder switch or a paste.
		const cancel = composerWarmTimers(prepare, !id && !!text.trim());
		window.addEventListener("focus", prepare);
		document.addEventListener("visibilitychange", prepare);
		return () => {
			cancel();
			window.removeEventListener("focus", prepare);
			document.removeEventListener("visibilitychange", prepare);
		};
	});
	/** The empty input names the key instead of printing the last prompt, which read as an unsent draft. Touch has no Up key. */
	const idleHint = $derived(lastPrompt && !isTouch() ? t("메시지 보내기 · / 명령 · @ 파일 · ↑ 지난 메시지") : t("메시지 보내기 · / 명령 · @ 파일"));
	const model = $derived(app.effectiveModelOf(pane.id));
	const vision = $derived(model?.vision ?? false);
	const media = $derived(mediaAttachments(attached.files, model));
	let submitBusy = $state(false);
	let duringBusy = $state(false); // a second Enter while the first is still in flight would send the same text twice
	const sendingState = $derived(app.sendingOf(pane.id));
	const paneSending = $derived(Boolean(sendingState) || submitBusy || duringBusy);
	const uploadActive = $derived(Boolean(sendingState?.hasAttachments && sendingState.visible));
	// A send that arrives before the link says "online" is not lost: the first sync is still in flight (the composer is usable
	// a moment before the stream opens, and a message typed and sent in that window used to do nothing at all). The link is
	// late, not away: offline and unauthorized stay blocked below.
	let sending = $state(false); // a send went out and has not come back yet (its request has not registered as `sendingState`)
	const linkReady = $derived(app.net === "online" || app.net === "connecting" || app.net === "idle");
	let attachLoading = $state(false);
	let attachFailed = false;
	let afterLoad: (() => void)[] = [];
	function finishLoading() {
		attachLoading = false;
		attachFailed = false;
		for (const add of afterLoad.splice(0)) add();
		saveNow();
		reportLive();
	}
	function missingAttachments() {
		const seq = loadSeq;
		app.toast(t("초안의 첨부 파일을 불러오지 못했습니다. 대화를 다시 열어 주세요."), "error", pane.id, {
			label: t("기존 첨부 없이 계속"),
			run: () => {
				if (seq !== loadSeq || !attachFailed || freshDraft(storageKey)?.revision !== revision) return;
				// Drop only the reference after acknowledgement; never delete an unread or mismatched row.
				attachSaved = "|";
				lastSaved = "";
				finishLoading();
			},
		});
	}
	const locked = $derived(sendLocked(pane.server, pane.id, app.workdir));
	const lockLabel = $derived(locked ? t("잠금 해제") : t("입력창 잠금"));
	const nativeDraft = $derived(app.prefs.nativeInputKeys && text.length > 0);
	const lockKey = $derived(locked ? app.prefs.bindings.toggleSendLock : composerBinding(app.prefs.bindings.toggleSendLock, nativeDraft));
	function toggleLock() {
		if (voiceActive || capturePhase || scheduling) return;
		toggleSendLock(pane.server, pane.id, app.workdir);
		if (!locked) void tick().then(() => editor?.focus());
	}
	let lastLockTick = app.ui.toggleSendLockTick;
	$effect(() => {
		const tick = app.ui.toggleSendLockTick;
		if (tick === lastLockTick) return;
		lastLockTick = tick;
		if (pane.focused) untrack(toggleLock);
	});
	const canSend = $derived(!locked && !attachLoading && (text.trim().length > 0 || attached.any) && (linkReady || parseSlash(text) !== null) && !Boolean(sendingState) && !submitBusy && !sending && !capturePhase);

	export function focus() {
		editor?.focus();
	}
	export function setText(t: string) {
		if (locked) return;
		text = t;
		caret = t.length;
		editor?.focus();
		queueMicrotask(() => editor?.setSelection(t.length, t.length));
	}

	// CSS sizes the editor within the pane without measuring the draft on every keystroke.
	// Collapsing the textarea to `auto` on every keystroke shrank the composer for a moment, which made the message list
	// grow, clamp its scrollTop and jump (the flicker while typing long input).

	// The composer's top edge used to be published as `--composer-top` on <html> so floating UI could sit above the input.
	// Nothing reads it (toasts are anchored to the top of the screen), yet writing it on every resize re-resolved a custom
	// property for the whole document: the empty conversation's hero giving way to the message list moved the input, and the
	// page (~3,900 elements) was restyled right in the frames after a send.

	// The session window owns editing while detached. Keep a revision even across
	// unmounts: a delayed save or send acknowledgement can outlive its pane.
	let draftKey: string | null | undefined;
	let storageKey = "";
	type DraftScope = { revision?: string; stashedText?: string };
	let draftScope: DraftScope | null = null;
	let revision: string | undefined;
	let lastSaved = "";
	let attachSaved = attachmentsSignature([], []);
	let loadSeq = 0;
	let fileWrite = Promise.resolve(true);
	const signature = () => JSON.stringify([text, reply?.text, reply?.who]);
	const SAVE_DELAY_MS = 300;
	let saveTimer: ReturnType<typeof setTimeout> | undefined;
	function saveNow(movedRevision?: string) {
		clearTimeout(saveTimer);
		saveTimer = undefined;
		if (draftKey === undefined || isDraftForgotten(storageKey)) return false;
		const current = signature();
		const sig = attachLoading ? attachSaved : attachmentsSignature(attached.images, attached.files);
		if (current === lastSaved && sig === attachSaved) return true;
		const changeFiles = sig !== attachSaved;
		if (!saveDraft(storageKey, text, reply, sig === "|" ? "" : sig, movedRevision)) return false;
		lastSaved = current;
		attachSaved = sig;
		revision = loadDraft(storageKey)?.revision;
		if (draftScope) draftScope.revision = revision;
		if (changeFiles) fileWrite = saveAttachments(storageKey, attached.images, attached.files);
		return true;
	}
	$effect(() => {
		void text;
		void reply;
		clearTimeout(saveTimer);
		saveTimer = setTimeout(() => saveNow(), SAVE_DELAY_MS);
		return () => clearTimeout(saveTimer);
	});
	async function flushDraft() {
		const busy = () => attachLoading || paneSending || capturePhase || voiceActive || ime.composing;
		if (busy() || !saveNow()) return false;
		const scope = draftScope, snapshot = lastSaved, sig = attachSaved, files = fileWrite;
		const unchanged = () => scope === draftScope && fileWrite === files && signature() === snapshot &&
			attachmentsSignature(attached.images, attached.files) === sig && !busy();
		return verifyDraftWrite({ key: storageKey, revision, text, reply, signature: sig, files }, unchanged);
	}
	$effect(() => {
		const hidden = () => { if (document.visibilityState === "hidden") saveNow(); };
		const unregister = registerDraftWriter(() => storageKey, flushDraft);
		const leaving = () => void saveNow();
		window.addEventListener("pagehide", leaving);
		document.addEventListener("visibilitychange", hidden);
		return () => {
			unregister();
			window.removeEventListener("pagehide", leaving);
			document.removeEventListener("visibilitychange", hidden);
		};
	});
	$effect(() => {
		const sig = attachmentsSignature(attached.images, attached.files);
		if (!attachLoading && sig !== attachSaved) untrack(() => saveNow());
	});
	function reportLive() {
		if (!draftKey) return;
		setLiveDraft(storageKey, text.trim() !== "" || reply !== null, attachLoading ? null : attached.any, domId);
	}
	$effect(() => {
		void text;
		void reply;
		void attached.any;
		untrack(reportLive);
	});
	function stash() {
		if (draftKey === undefined || isDraftForgotten(storageKey)) return;
		if (draftScope) draftScope.stashedText = text;
		saveNow();
		if (attachLoading || freshDraft(storageKey)?.revision !== revision) return;
		if (text || attached.any || reply) setMemoryDraft(storageKey, { text, attachments: attached.images, files: attached.files, reply, revision });
		else deleteMemoryDraft(storageKey);
	}
	function restoreDraft(key: string, legacy?: { server: string; session: string }) {
		const seq = ++loadSeq;
		attachFailed = false;
		const saved = freshDraft(key);
		if (drafts.get(key)?.revision !== saved?.revision) releaseMemoryDraft(key);
		const kept = drafts.get(key);
		const d = kept ?? saved;
		revision = d?.revision;
		if (draftScope) draftScope.revision = revision;
		fileWrite = Promise.resolve(true);
		text = d?.text ?? "";
		caret = text.length;
		reply = d?.reply ?? null;
		lastSaved = JSON.stringify([saved?.text ?? "", saved?.reply?.text, saved?.reply?.who]);
		retryKey = null;
		attached.load(kept?.attachments ?? [], kept?.files ?? []);
		attachSaved = saved?.attachments ?? "|";
		attachLoading = !kept && !!(saved?.attachments || legacy);
		if (attachLoading) void (async () => {
			if (legacy && await claimLegacyDraft(legacy.server, legacy.session, () =>
				seq === loadSeq && !text && !attached.any && !reply && !ime.composing)) {
				if (seq === loadSeq) {
					restoreDraft(key);
					if (!attachLoading) finishLoading();
				}
				return;
			}
			if (seq !== loadSeq) return;
			// A leftover IDB row (failed delete or interrupted reload) is not a draft.
			const back = saved?.attachments ? await loadAttachments(saved.legacyFiles ?? key, saved.attachments) : null;
			if (seq !== loadSeq) {
				if (back) releaseFiles(back.files);
				return;
			}
			if (saved?.attachments && !back) {
				// Don't let the empty strip overwrite a failed read or send text without its files.
				attachFailed = true;
				missingAttachments();
				return;
			}
			if (back) attached.load(back.images, back.files);
			finishLoading();
		})();
		reportLive();
	}
	// Pane context also reads its focused flag. A focus-only change must not replace
	// this scope while an ACK is pending, or stash/restore the already sent input.
	const sessionId = $derived(pane.id);
	const serverId = $derived(pane.server);
	$effect(() => {
		const id = sessionId, server = serverId;
		const workdir = id ? "." : app.workdir;
		const key = draftStorageKey(server, id, workdir);
		const unclaim = claimMemoryDraft(key);
		untrack(() => {
			draftKey = id;
			storageKey = key;
			draftScope = {};
			restoreDraft(key, server && workdir === "." ? { server, session: id ?? "" } : undefined);
		});
		const sync = (e: StorageEvent) => {
			if (e.key !== K.drafts && e.key !== null) return;
			if (paneSending || ime.composing || signature() !== lastSaved || freshDraft(key)?.revision === revision) return;
			restoreDraft(key);
		};
		window.addEventListener("storage", sync);
		if (untrack(() => pane.focused) && !isTouch()) queueMicrotask(() => { if (shouldTakeFocus(document.activeElement)) editor?.focus(); });
		return () => {
			window.removeEventListener("storage", sync);
			loadSeq++;
			afterLoad = [];
			untrack(stash);
			draftKey = undefined;
			draftScope = null;
			clearLiveDraft(key, domId);
			unclaim();
		};
	});

	// Edit-and-branch hands over text once; declared after the effect above so it wins when both fire together.
	$effect(() => {
		const p = app.prefill;
		if (p === null || !pane.focused) return;
		app.prefill = null;
		// Keep what is already typed: append instead of overwriting.
		const recovered = untrack(() => recoverPrefill(text, p, locked));
		if (recovered.focus) setText(recovered.text);
		else {
			text = recovered.text;
			caret = recovered.caret;
		}
	});

	// A message that was not sent (its run was stopped, or it was taken back out of the queue) comes back here once,
	// with its pictures and files, ahead of whatever is typed now. Declared after the draft restore so it adds to it.
	$effect(() => {
		const back = chat?.restored;
		if (attachLoading || !back?.length || !chat || chat.id !== pane.id) return;
		const list = back.splice(0).sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
		untrack(() => {
			// In the order they were sent, as one block ahead of what is typed; each one's #imageN / #fileN follows the attachments before it.
			const merged = applyRestoredMessages(
				text,
				attached.images.length,
				reply,
				list.map((m) => ({ text: placeholderless(m), images: m.images.length, files: m.files.length, reply: m.reply, replyBody: m.replyBody })),
				attached.files.length,
			);
			if (merged.text !== text) {
				text = merged.text;
				caret = text.length;
			}
			reply = merged.reply;
			attached.load(
				[...attached.images, ...list.flatMap((m) => m.images).map((b) => ({ id: uid(), name: "image", preview: `data:${b.mimeType};base64,${b.data}`, data: b.data, mimeType: b.mimeType }))],
				[...attached.files, ...list.flatMap((m) => m.files).map((f) => uploadFileToDraft(f))],
			);
			if (list.some((m) => !m.byHand)) app.toast(t("중지해서 보내지 않은 메시지를 입력창에 돌려놓았습니다"), "info", pane.id);
		});
	});

	/** The stand-in text sent with attachments only goes back as an empty line: the attachments come back on their own. */
	const placeholderless = (m: Outgoing) =>
		(m.images.length || m.files.length) && (m.text === t("(첨부한 이미지를 봐 주세요)") || m.text === t("(첨부한 파일을 봐 주세요)")) ? "" : m.text;

	// Voice input hands its transcript over once: inserted at the caret, so it continues the sentence being typed.
	// Focus stays where it was: a focused field keeps a bare voice shortcut (` ) as typing, so taking focus here would make
	// the next press type the key instead of recording. An unfocused input appends, its stale caret is not where the user is.
	$effect(() => {
		const incoming = app.insertText;
		// "" is the new-chat composer (no session yet): it takes the text, as the microphone there did.
		if (!incoming || incoming.paneId !== (pane.id ?? "")) return;
		app.insertText = null;
		const current = untrack(() => text);
		const focused = !!editor?.isFocused();
		const at = focused ? (editor?.getSelection().start ?? current.length) : current.length;
		const next = insertToken(current, at, incoming.text);
		text = next.text;
		caret = next.caret;
		if (focused) queueMicrotask(() => { editor?.setSelection(next.caret, next.caret); syncCaret(); });
		else void tick().then(() => editor?.scrollToOffset(next.caret));
		voiceEnter = !focused;
	});

	// Live dictation: the words heard so far replace the tail after the text the recording started from, so each word
	// appears as it is spoken and a corrected word changes in place. When it ends the text simply stays.
	let liveBase: { before: string; after: string } | null = null;
	$effect(() => {
		const live = app.liveText;
		const mine = !!live && live.paneId === (pane.id ?? "");
		if (!mine) {
			liveBase = null;
			return;
		}
		if (!liveBase) {
			const current = untrack(() => text);
			const at = untrack(() => (editor?.isFocused() ? editor.getSelection().start : current.length));
			liveBase = { before: current.slice(0, at), after: current.slice(at) };
		}
		const said = live!.text;
		const pre = liveBase.before && said && !/\s$/.test(liveBase.before) ? " " : "";
		const head = liveBase.before + pre + said;
		text = head + liveBase.after;
		caret = head.length;
		// An input locked with the keyboard up keeps its caret after the words, so typing goes on from there.
		void tick().then(() => (editor?.isHeld() ? editor.setSelection(head.length) : editor?.scrollToOffset(head.length)));
		voiceEnter = true;
	});

	// A transcript landed in an input that has no focus: pressing the configured send key anywhere (nothing else focused)
	// sends it, as if the input were focused. Any other key, typing or focusing the input ends this.
	let voiceEnter = false;
	function onWindowKey(e: KeyboardEvent) {
		if (!capturePhase && !voiceEnter) return;
		if (fileKeyTarget(e.target)) {
			voiceEnter = false;
			return;
		}
		if (capturePhase && pane.focused && e.key === "Escape" && !e.defaultPrevented) {
			e.preventDefault();
			stopCapture(true);
			return;
		}
		if (!voiceEnter) return;
		const wantMod = app.prefs.sendKey === "mod-enter";
		const match =
			e.key === "Enter" &&
			(wantMod ? e.ctrlKey || e.metaKey : !e.ctrlKey && !e.metaKey) &&
			!e.altKey &&
			!e.shiftKey &&
			!e.isComposing &&
			!e.repeat;
		const t = e.target as HTMLElement | null;
		const free = !t || t === document.body || !t.closest("input,textarea,select,button,a,summary,[contenteditable],[role=dialog],[role=menu],[role=tab],dialog");
		if (!match || e.defaultPrevented || !pane.focused || !free || isTouch() || !hasInput) {
			const bareEnterInModMode = wantMod && e.key === "Enter" && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey;
			if (!bareEnterInModMode && !["Shift", "Control", "Alt", "Meta"].includes(e.key)) voiceEnter = false;
			return;
		}
		voiceEnter = false;
		enterAction(e, buildCombo({ mod: wantMod, alt: false, shift: false }, [keyName(e.code)]));
	}

	// The Reply button on a message hands it over once.
	$effect(() => {
		const r = app.replyTo;
		if (r === null || !pane.focused) return;
		app.replyTo = null;
		reply = r;
		editor?.focus();
	});

	// ── commands, skills, /cd paths and finite arguments share the recommendation menu above the input ──
	let slashIndex = $state(0);
	let slashDismissed = $state(false);
	// `/cd <path>` owns the menu while the caret is in its path argument (so `/cd /home` stays a folder lookup, not a slash token).
	const cdArg = $derived(/^\/cd[ \t]/i.test(text.slice(0, caret)) ? cdArgOf(text) : null);
	// Finite-choice command arguments (`/model <name>`, `/goal <action>`) own the menu while the caret is past the command name.
	const argSuggestions = $derived(cdArg === null && /^\/[a-z][a-z0-9-]*[ \t]/i.test(text.slice(0, caret)) ? argumentSuggestions(text) : null);
	const slashToken = $derived(cdArg === null && !argSuggestions ? slashAt(text, caret) : null);
	const slashQuery = $derived(slashToken?.query ?? null);
	const slashScope = $derived(slashToken ? slashScopeOf({ atStart: slashToken.atStart, hasTrailing: slashToken.hasTrailing, attachments: attached.images.length, query: slashToken.query }) : null);
	const commandNames = $derived(allCommands().flatMap((c) => [c.name, ...(c.aliases ?? [])]));
	const commandList = $derived(slashQuery !== null && slashScope?.commands
		? matchCommands(slashQuery).map((c) => acpChat && isUnavailableInAcpChat(c, acp?.commands) ? { ...c, disabledReason: msg("CLI 채팅에서는 사용할 수 없습니다") } : c)
		: []);
	// Skills sit in the same menu after the commands, as `/skill:name`, tagged so they are not mistaken for commands.
	let skillList = $state<{ name: string; description: string }[]>([]);
	const inlineSkills = $derived(new Set(extractSkillNames(text)));
	const skillMatches = $derived.by(() => {
		if (slashQuery === null || !slashScope?.skills) return [];
		return matchSkills(starredFirst(skillList, app.favSkills), slashQuery);
	});
	// Built-in prompt templates (`/prompt:name`) follow the skills.
	let templateList = $state<{ name: string; description: string }[]>([]);
	const templateMatches = $derived(slashQuery !== null && slashScope?.templates ? matchTemplates(templateList, slashQuery) : []);
	// Share one snapshot with the footer; never offer another connection's servers during a switch.
	let mcp = $state.raw<{ key: string; summary: ReturnType<typeof mcpSummary> } | null>(null);
	$effect(() => {
		const key = app.serverId;
		const api = app.api;
		app.mcpTick;
		if (!key || !api || app.net !== "online") return;
		return abortable((signal) => api.mcp(signal), {
			ok: (info) => (mcp = { key, summary: mcpSummary(info) }),
			fail: () => (mcp = null),
		});
	});
	const mcpHere = $derived(mcp && mcp.key === app.serverId && app.net === "online" ? mcp.summary : null);
	// An installed extension owning /mcp: keeps its existing command semantics.
	let extensionOwnsMcp = $state(false);
	const mcpServers = $derived(extensionOwnsMcp ? [] : mcpHere?.servers ?? []);
	const mcpEntries = $derived(mcpServers.map(s => ({
		prefix: "mcp", name: s.name, description: s.label === s.name ? t("도구 {n}개", { n: s.count }) : s.label,
	})));
	const mcpMatches = $derived(slashToken && app.prefs.mcpAutocomplete && mcpEntries.length && outsideCode(text.slice(0, caret), [slashToken.start]).has(slashToken.start)
		? matchFamilyEntries(mcpEntries, slashToken.query)
		: []);
	// Commands server extensions find at run time (`/prefix:name`) follow the templates.
	type FamilyEntry = { prefix: string; label: string; name: string; description: string; args?: string };
	let familyList = $state<FamilyEntry[]>([]);
	const familyMatches = $derived(slashQuery !== null && slashScope?.startMacros ? matchFamilyEntries(familyList, slashQuery) : []);
	type SlashItem = SlashCommand | Exclude<SlashEntry, { command: unknown }>;
	// Same order as the menu rows (starred entries on top in saved order, picked skills last): row i is always slashList[i].
	const slashList = $derived.by<SlashItem[]>(() => {
		const entries = [
			...commandList.map((command) => ({ command })),
			...skillMatches.map((skill) => ({ skill })),
			...mcpMatches.map((mcp) => ({ mcp })),
			...templateMatches.map((template) => ({ template })),
			...familyMatches.map((family) => ({ family })),
			...(acp && slashToken?.start === 0 ? matchCliCommands(acp.commands, slashToken.query, commandNames) : []),
		];
		return orderSlashEntries(entries, app.favSkills, inlineSkills, slashQuery ?? "").map((e) => ("command" in e ? e.command : e) as SlashItem);
	});
	const skillsWanted = $derived((slashQuery !== null && !!slashScope?.skills) || text.includes(`/${SKILL_PREFIX}`));
	const templatesWanted = $derived((slashQuery !== null && !!slashScope?.templates) || /(^|\s)\/prompt:/.test(text));
	const familiesWanted = $derived((slashQuery !== null && !!slashScope?.startMacros) || /(^|\s)\/[a-z][a-z0-9-]*:/.test(text));
	const commandsCwd = $derived((pane.id ? app.memberDir(pane.id) : null) || app.workdirAbs);
	const skillsCwd = $derived((pane.id ? app.session(pane.id)?.cwd : null) || app.workdirAbs);
	$effect(() => {
		const api = app.api;
		const cwd = commandsCwd;
		app.skillsTick;
		if (!templatesWanted || !api || app.net !== "online") return;
		return abortable((signal) => api.templates(cwd, signal), {
			ok: (r) => (templateList = r.templates.filter((x) => !x.overridden).map((x) => ({ name: x.name, description: x.description }))),
			fail: () => (templateList = []),
		});
	});
	$effect(() => {
		const api = app.api;
		const cwd = commandsCwd;
		app.skillsTick;
		app.serverExtensionsTick;
		if (!familiesWanted || !api || app.net !== "online") return;
		return abortable((signal) => api.commandFamilies(cwd, signal), {
			ok: (r) => {
				extensionOwnsMcp = r.families.some(f => f.prefix === "mcp");
				familyList = r.families.flatMap((f) => f.entries.map((e) => ({ prefix: f.prefix, label: f.label ?? f.prefix, name: e.name, description: e.description ?? "", ...(e.args ? { args: e.args } : {}) })));
			},
			fail: () => { familyList = []; extensionOwnsMcp = false; },
		});
	});
	$effect(() => {
		const api = app.api;
		const cwd = skillsCwd;
		app.skillsTick;
		if (!skillsWanted || !api || app.net !== "online") return;
		return abortable((signal) => api.skills(cwd, signal, pane.id), {
			ok: (r) => (skillList = r.skills.filter((k) => k.enabled).map((k) => ({ name: k.name, description: k.description }))),
			fail: () => (skillList = []),
		});
	});

	// ── #file mentions (and #imageN): the token right before the caret, e.g. "look at #src/comp" ──
	/** Files under the folder for the `#` token being typed, listed after a short pause */
	const fileList = new DebouncedList<{ cwd: string; q: string }, { path: string; dir: boolean }>();
	const mentionFiles = $derived(fileList.rows);
	const mentionLoaded = $derived(fileList.loaded);
	// ── /cd <path>: folders of the typed path are suggested above the input (`~`, absolute and workspace-relative) ──
	const cdTarget = $derived(cdArg === null ? null : cdHint(cdArg, { root: app.workspace?.root, home: app.workspace?.home }));
	/** Folders of the typed `/cd` path, listed after a short pause; `for` is the folder they belong to. */
	const cdList = new DebouncedList<{ dir: string; hidden: boolean }, { name: string; path: string }>();
	/** The arrow keys moved the highlight: Enter then goes to that folder instead of the typed path */
	let cdNav = $state(false);
	// Only the folder and whether dot-folders are wanted start a new listing: typing a name just filters the rows.
	const cdDir = $derived(cdTarget?.dir ?? null);
	const cdHidden = $derived(!!cdTarget?.filter.startsWith("."));
	$effect(() => {
		const dir = cdDir;
		const hidden = cdHidden;
		const api = app.api;
		return cdList.follow(dir === null ? null : { dir, hidden }, api && app.net === "online" ? async (q, signal) => (await api.listDirs(q.dir, q.hidden, signal)).entries : null);
	});
	const cdRows = $derived(cdRowsOf(cdTarget, cdList.rows, cdList.for?.dir ?? null));
	const cdValue = (name: string) => cdCompletion(cdTarget, name);
	const mention = $derived(slashQuery !== null || argSuggestions || cdArg !== null ? null : mentionAt("file", text, caret));
	// Attached images and files share the `#` menu, above the workspace paths: "compare #image1 and #file1". A fully typed token is done, so Enter stays free to send.
	const numberedMatches = (list: readonly { name: string }[], kind: "image" | "file") =>
		mention
			? list.map((a, i) => ({ n: i + 1, name: a.name })).filter((a) => `${kind}${a.n}`.startsWith(mention.query.toLowerCase()) && `${kind}${a.n}` !== mention.query)
			: [];
	const imageMatches = $derived(numberedMatches(attached.images, "image"));
	const attachmentMatches = $derived(numberedMatches(attached.files, "file"));

	// ── @mentions: the other sessions and groups, then whatever extensions add (`sdk.mentions.set`) ──
	const mentionItems = $derived([...peerMentions(app.sessions, app.groups, pane.id), ...extensions.mentions().filter((m) => !m.except || m.except !== pane.id)]);
	const atMention = $derived(cdArg !== null || slashQuery !== null || argSuggestions || mention ? null : mentionAt("at", text, caret));
	const dollar = $derived(cdArg !== null || slashQuery !== null || argSuggestions || mention || atMention ? null : modelQuery(text, caret));
	const modelUsage = accountUsage(() => dollar && !locked && !slashDismissed && app.models.some(m => m.api === "acp") ? app.api : null);
	let expandedModel = $state<string | null>(null);
	const modelMatches = $derived(dollar ? modelRows(
		dollar.query, app.models, app.providers, app.favModels, app.toolsInfo?.delegate,
		app.session(pane.id)?.toolOverrides?.delegate ?? !app.toolsInfo?.disabled.includes("delegate"), modelUsage.readings,
	) : []);
	const visibleModels = $derived(expandedModel ? modelMatches.flatMap(row => row.id === expandedModel && row.accounts ? [row, ...row.accounts] : [row]) : modelMatches);
	const atMatches = $derived(atMention ? matchMentions(mentionItems, atMention.query) : []);

	const mentionCwd = $derived((pane.id ? app.memberDir(pane.id) : null) || app.workdirAbs); // the agent reads relative paths against where it works now
	$effect(() => {
		const q = mention?.query;
		const cwd = mentionCwd;
		const api = app.api;
		return fileList.follow(q === undefined ? null : { cwd, q }, api && app.net === "online" ? async (k, signal) => (await api.listFiles(k.cwd, k.q, signal)).entries : null);
	});

	/** Which of the four kinds of typing owns the menu, and whether it shows (see lib/slash-menu). */
	const menuKind = $derived(menuKindOf({ slashQuery, hasArgSuggestions: argSuggestions !== null, cdArg, fileMention: mention !== null, atMention: atMention !== null || dollar !== null }));
	const slashOpen = $derived(
		!locked && menuOpen(menuKind, {
			dismissed: slashDismissed,
			cdRows: cdRows.length,
			fileLoaded: mentionLoaded,
			files: mentionFiles.length,
			images: imageMatches.length + attachmentMatches.length,
			mentions: atMatches.length + modelMatches.length,
			attachments: attached.images.length,
			slashRows: argSuggestions ? argSuggestions.options.length : slashList.length,
			slashRequireMatch: !argSuggestions && !!slashScope?.onlyWhenMatched,
		}),
	);

	/**
	 * Menu rows carry a `group` so the menu can draw a divider and a heading wherever it changes. Rows are keyed by id: two
	 * sources naming one row (a session and an extension both offering `@name`) show it once.
	 */
	const menuItems = $derived(uniqueBy(
		menuKind === "cd"
			? folderRows(cdRows, cdValue)
			: menuKind === "file"
				? fileRows(imageMatches, mentionFiles, attachmentMatches)
				: menuKind === "mention"
					? (dollar ? visibleModels : mentionRows(atMatches))
					: argSuggestions
						? optionRows(argSuggestions.options)
						: slashRows(slashList.map((it) => ("skill" in it || "template" in it || "mcp" in it || "family" in it || "cli" in it ? it : { command: it })), inlineSkills, app.favSkills, slashQuery ?? ""),
		(r) => r.id,
	));

	// Disabled model mentions form a suffix. Keep them visible but out of arrow navigation.
	const navigableCount = $derived.by(() => {
		const end = dollar ? menuItems.findIndex(row => row.disabledReason) : -1;
		return end < 0 ? menuItems.length : end;
	});

	function syncCaret() {
		caret = editor?.getSelection().start ?? text.length;
	}

	/** Put `insert` in place of the mention at the caret, and keep typing after it. */
	function applyMention(m: Mention, insert: string, keepSpace = false) {
		const next = replaceMention(text, caret, m, insert, keepSpace);
		text = next.text;
		caret = next.caret;
		queueMicrotask(() => {
			editor?.focus();
			editor?.setSelection(next.caret, next.caret);
		});
	}
	/** Tab finishes even a folder chip; Enter and clicks drill into the folder. */
	function pickMention(index: number, completeOnly: boolean) {
		if (!mention) return;
		if (index < imageMatches.length) return applyMention(mention, `#image${imageMatches[index]!.n} `);
		const numbered = imageMatches.length + attachmentMatches.length;
		if (index < numbered) return applyMention(mention, `#file${attachmentMatches[index - imageMatches.length]!.n} `);
		const file = mentionFiles[index - numbered];
		if (!file) return;
		if (!pickedPaths.includes(file.path)) pickedPaths.push(file.path);
		const drillDown = file.dir && !completeOnly;
		applyMention(mention, `#${file.path}${drillDown ? "" : " "}`, drillDown);
	}
	// Esc hides the menu only for the text it was pressed on; any further typing brings it back.
	$effect(() => {
		text;
		app.effectiveModel?.id;
		dollar?.start;
		expandedModel = null;
		slashIndex = 0;
		cdNav = false;
		slashDismissed = false;
	});
	// Moving the caret to a different `/token` (or leaving and returning) clears a prior Esc dismissal.
	$effect(() => {
		slashToken?.start;
		slashDismissed = false;
	});
	// Moving the caret between tokens without changing text can shrink the menu: keep the highlight in bounds.
	$effect(() => {
		if (slashIndex >= navigableCount) slashIndex = 0;
	});

	async function runSlash(cmd: SlashCommand, arg: string) {
		const disabled = cmd.disabledReason;
		if (disabled) {
			app.toast(t(disabled), "info", pane.id);
			return;
		}
		if (acpChat && isUnavailableInAcpChat(cmd, acp?.commands)) {
			app.toast(t("CLI 채팅에서는 사용할 수 없습니다"), "info", pane.id);
			return;
		}
		if (cmd.needsChat && !pane.id) {
			app.toast(t("열려 있는 대화가 없습니다"), "error", pane.id);
			return;
		}
		if (cmd.argumentOptions && !arg.trim()) {
			setText(`${commandText(cmd)} `);
			return;
		}
		const typed = text, key = storageKey;
		// A command that failed gives its argument back, unless something else is in the input by now.
		const giveBack = () => {
			if (!arg.trim()) return;
			if (draftKey === undefined || storageKey !== key) {
				// Another chat is open here by now: it waits in the draft of the one it was typed in.
				if (!isDraftForgotten(key) && !freshDraft(key)) saveDraft(key, typed, null);
				return;
			}
			if (text || ime.composing) return;
			text = typed;
			caret = typed.length;
		};
		text = "";
		caret = 0;
		slashDismissed = false;
		try {
			if (await cmd.run(arg) === false) giveBack();
		} catch (e) {
			giveBack();
			app.toast(t("{cmd} 실패: {error}", { cmd: commandText(cmd), error: errorText(e) }), "error", pane.id);
		}
	}

	/** Menu pick: commands that take an argument are completed into the input; the rest run immediately. */
	function pickSlash(cmd: SlashCommand) {
		if (acpChat && isUnavailableInAcpChat(cmd, acp?.commands)) return void runSlash(cmd, "");
		if (cmd.argumentOptions || (cmd.args && !cmd.args.startsWith("["))) {
			setText(`${commandText(cmd)} `);
			return;
		}
		void runSlash(cmd, "");
	}

	/** Put a folder into the `/cd` argument. The menu stays open on it, so the next level is one keystroke away. */
	function completeCd(index: number) {
		const d = cdRows[index];
		if (d) setText(`/cd ${cdValue(d.name)}`);
	}

	/** Tab: the highlighted folder, else like a shell: the only match, or the longest common start of them. */
	function tabCd() {
		const step = cdTab(cdTarget, cdRows.map((d) => d.name), cdNav);
		if (step.do === "text") setText(`/cd ${step.text}`);
		else if (step.do === "row") completeCd(slashIndex);
	}

	/** Enter: go to the folder picked with the arrows. Otherwise the typed path is used as written (it may be a new folder). */
	function enterCd(): boolean {
		const d = cdNav ? cdRows[slashIndex] : undefined;
		if (!cdTarget || !d) return false;
		void runSlash(allCommands().find((c) => c.name === "cd")!, `${cdTarget.prefix}${d.name}`);
		return true;
	}

	/** Star or unstar a `/` entry from the menu: the menu stays open, the highlight follows the row to its new place. */
	function pinSlash(key: string) {
		app.toggleFavSkill(key);
		const at = menuItems.findIndex((r) => r.pinKey === key);
		if (at >= 0) slashIndex = at;
		editor?.focus();
	}

	/** Reorder a starred `/` entry up or down within the visible "즐겨찾기" group. */
	function moveFav(key: string, dir: -1 | 1) {
		const visible = menuItems
			.filter((r) => r.pinKey && (r.canMoveUp !== undefined || r.canMoveDown !== undefined))
			.map((r) => r.pinKey!);
		app.moveFavSkill(key, dir, visible);
		const at = menuItems.findIndex((r) => r.pinKey === key);
		if (at >= 0) slashIndex = at;
		editor?.focus();
	}

	function toggleAccounts(id: string) {
		expandedModel = expandedModel === id ? null : id;
		slashIndex = Math.max(0, menuItems.findIndex(row => row.id === id));
	}

	function pickRecommendation(index: number, completeOnly = false) {
		if (locked) return;
		// A tap on a row leaves the keyboard composing the last syllable ("@잔"): commit it first, or the editor skips
		// redrawing the picked text and the late compositionend puts the typed text back.
		editor?.commitComposition();
		if (cdArg !== null) return completeCd(index);
		if (mention) return pickMention(index, completeOnly);
		const target = atMention ?? dollar;
		if (target) {
			// Use the displayed, deduplicated row. Its id is the canonical insertion for either trigger.
			const row = menuItems[index];
			if (row && !row.disabledReason) applyMention(target, `${row.id} `);
			return;
		}
		if (argSuggestions) {
			const option = argSuggestions.options[index];
			if (!option) return;
			if (completeOnly) {
				setText(`${commandText(argSuggestions.cmd)} ${option.value}`);
				// Completion must not cause the next Enter to select a different option.
				queueMicrotask(() => { slashDismissed = true; });
			} else void runSlash(argSuggestions.cmd, option.value);
			return;
		}
		const cmd = slashList[index];
		if (!cmd || !slashToken) return;
		if ("skill" in cmd) return void applyMention(slashToken, `/${SKILL_PREFIX}${cmd.skill.name} `);
		if ("mcp" in cmd) return void applyMention(slashToken, `/mcp:${cmd.mcp.name} `);
		if ("template" in cmd) return void applyMention(slashToken, `/${PROMPT_PREFIX}${cmd.template.name} `);
		if ("cli" in cmd) return void applyMention(slashToken, `/${cmd.cli.name} `);
		if ("family" in cmd) return void applyMention(slashToken, `/${cmd.family.prefix}:${cmd.family.name} `);
		if (cmd.disabledReason) return void runSlash(cmd, "");
		if (slashToken.hasTrailing) return void applyMention(slashToken, `${commandText(cmd)} `);
		if (completeOnly) applyMention(slashToken, `${commandText(cmd)}${cmd.args || cmd.argumentOptions ? " " : ""}`);
		else pickSlash(cmd);
	}

	/** Resolve against the final editor value, not an accumulated suffix or the 300 ms
	 * autosave snapshot. A new chat stashes the source input before switching panes. */
	function clearSent(out: { server: typeof pane.server; key: string | null; storage: string; attachmentIds: string; revision?: string; domAtSend: string; scope: DraftScope; replyAtSend: typeof reply }, created?: string) {
		const same = draftScope === out.scope && pane.id === out.key && storageKey === out.storage;
		const moved = created && pane.id === created && out.key === null && out.server === pane.server;
		const current = freshDraft(out.storage);
		if (current?.revision !== out.scope.revision) {
			if (same && signature() === lastSaved) restoreDraft(out.storage);
			return;
		}
		if (same) {
			// Don't consume new files or a different reply added while the request was pending.
			if (attachmentsSignature(attached.images, attached.files) !== out.attachmentIds ||
				reply?.text !== out.replyAtSend?.text || reply?.who !== out.replyAtSend?.who) return;
			const next = typedAfter(editor?.currentText() ?? text, out.domAtSend);
			deleteMemoryDraft(out.storage);
			attached.clear();
			reply = null;
			setAfterSend(next);
			saveNow();
			return;
		}
		const stashed = out.scope.stashedText ?? out.domAtSend;
		const next = typedAfter(stashed, out.domAtSend);
		if (next && (!moved || text || attached.any || reply || attachLoading)) return;
		if (current?.revision !== out.revision && (current?.text !== stashed || (current?.attachments ?? "|") !== out.attachmentIds)) return;
		if (next) {
			setAfterSend(next);
			if (!saveNow()) return;
		}
		if (!consumeDraft(out.storage, current?.revision)) return;
		releaseMemoryDraft(out.storage);
		if (out.attachmentIds !== "|") void saveAttachments(out.storage, [], []);
	}

	/** The first message of a new chat failed after its session was made: the input moves along, so a retry goes to that session. */
	function moveUnsent(out: Parameters<typeof requestSig>[0], created: string, requestId: string) {
		if (!editor || pane.id !== created || draftKey !== created || text || attached.any || reply || attachFailed) return;
		// The new session's own draft is still being looked up: move in once that is done.
		if (attachLoading) return void afterLoad.push(() => moveUnsent(out, created, requestId));
		const kept = drafts.get(out.storage);
		if (!kept || kept.revision !== freshDraft(out.storage)?.revision) return;
		text = kept.text;
		caret = text.length;
		reply = kept.reply;
		attached.load(kept.attachments, kept.files);
		// The same request id, also after a reload (it is made from the revision): the server may have taken the message
		// although its answer was lost.
		const saved = saveNow(kept.revision === out.revision ? kept.revision : undefined);
		retryKey = { sig: requestSig({ ...out, storage: storageKey, revision: saved ? revision : undefined }), id: requestId };
		deleteMemoryDraft(out.storage); // its previews are shown here now
		// The old copy goes only once this one is stored, files included.
		if (saved) void fileWrite.then((ok) => {
			if (!ok || !consumeDraft(out.storage, kept.revision)) return;
			if (kept.attachments.length || kept.files.length) void saveAttachments(out.storage, [], []);
		});
	}

	/** Put `next` in the input and leave the caret at its end. */
	function setAfterSend(next: string) {
		text = next;
		caret = next.length;
		queueMicrotask(() => {
			// Selection.addRange focuses a contenteditable in Chromium. A late ACK must not
			// steal focus from another pane or undo a successful model handoff.
			if (!editor?.isFocused() || !pane.focused) return;
			editor.setSelection(caret, caret);
			syncCaret();
		});
	}

	/**
	 * Turn the input into what goes to the server, or handle it here: a known slash command runs, unrecognized `/...`
	 * inputs stay message text, and an extension may veto or rewrite the text. Returns null when there is nothing to send.
	 */
	async function prepare() {
		if (locked) return null;
		if (attachFailed) return void missingAttachments(), null;
		if (attachLoading || !draftScope) return null;
		const saved = saveNow();
		const sentRevision = saved ? revision : undefined;
		// The DOM is the input's truth: a key typed between the last `input` event and this call is already in it.
		const scope = draftScope;
		const dom = editor?.currentText() ?? text;
		const raw = dom;
		const parsed = parseSlash(raw);
		if (parsed) return void runSlash(parsed.cmd, parsed.arg), null;
		const cliCommand = !!acp && isCliCommandMessage(acp.commands, raw);
		// Freeze the visible attachment choices before an asynchronous extension can change the destination.
		const attachmentIds = attachmentsSignature(attached.images, attached.files);
		const replyAtSend = reply ? { ...reply } : null;
		const fileIds = attached.files.map(file => file.id);
		const plans = media;
		const mediaTarget = model?.mediaTarget;
		const filtered = cliCommand ? { text: raw } : await extensions.filterComposer(raw);
		if (locked || scope !== draftScope || pane.id !== draftKey) return null;
		if ("cancel" in filtered) return void app.toast(filtered.cancel, "error", pane.id), null;
		if (attachmentIds !== attachmentsSignature(attached.images, attached.files) ||
			replyAtSend?.text !== reply?.text || replyAtSend?.who !== reply?.who ||
			(plans.some(Boolean) && (mediaTarget !== model?.mediaTarget || JSON.stringify(plans) !== JSON.stringify(media)))) {
			app.toast(t("미디어 전달 조건이 바뀌었습니다. 첨부 표시를 확인하고 다시 보내세요."), "info", pane.id);
			return null;
		}
		const replyCopy = cliCommand ? null : replyAtSend;
		return {
			server: pane.server, key: pane.id, storage: storageKey, revision: sentRevision, scope, attachmentIds,
			// What the input held when this message left: what is typed while it is in flight is kept, the rest is dropped.
			domAtSend: dom,
			// Do not turn indented plain text into a CLI command through ordinary send trimming.
			verbatim: cliCommand || (!!acp && !replyCopy && preserveCliIndentation(acp.commands, filtered.text)),
			body: (replyCopy ? makeQuote(replyCopy.text, replyCopy.who) : "") + filtered.text,
			reply: replyCopy,
			// A CLI command goes out without the quote, which is still what the input held.
			replyAtSend,
			replyBody: replyCopy ? filtered.text : undefined,
			images: attached.images.map((a) => ({ type: "image" as const, data: a.data, mimeType: a.mimeType })),
			fileIds,
			files: attached.files.map(({ name, data, size, mimeType }, i) => {
				const plan = plans[i];
				return { name, data, size, mimeType, ...(plan && "kind" in plan ? { media: plan.kind, mediaTarget } : {}) };
			}),
		};
	}

	/**
	 * Stable idempotency key per unsent message payload: if a send fails on a timeout/lost ACK and the user clicks Send
	 * again without changing the text/attachments, the server recognizes the retry and returns 202 without re-running.
	 */
	let retryKey: { sig: string; id: string } | null = null;
	function requestSig(out: { storage: string; revision?: string; body: string; images: { data: string }[]; fileIds: string[]; files: { media?: "audio" | "video"; mediaTarget?: string }[] }): string {
		return `${out.storage}\0${out.revision ?? ""}\0${out.body}\0${out.images.map((i) => i.data.length).join(",")}\0${out.files.map((f, i) => `${out.fileIds[i]}:${f.media ?? ""}:${f.mediaTarget ?? ""}`).join(",")}`;
	}
	function requestIdFor(out: Parameters<typeof requestSig>[0]): string {
		const sig = requestSig(out);
		if (retryKey?.sig === sig) return retryKey.id;
		const id = out.revision && !retryKey ? `draft-${out.revision}` : typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
			? crypto.randomUUID()
			: `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
		retryKey = { sig, id };
		return id;
	}

	async function submit(interactive = true) {
		// A second Enter while the first is in flight would send the same text twice. The short window before the request is
		// registered stays silent (the input empties itself when that send returns); a slow upload stays registered for
		// seconds, and there the Enter is answered instead of doing nothing while the input seems stuck.
		if (sending || submitBusy || Boolean(sendingState)) {
			if (hasInput && Boolean(sendingState)) app.toast(t("이전 메시지를 보내는 중입니다. 잠시 후 다시 시도하세요"), "error", pane.id);
			return;
		}
		if (attachFailed) return missingAttachments();
		if (!canSend) return;
		submitBusy = true;
		sending = true;
		try {
			const out = await prepare();
			if (!out) return;
			const reqId = requestIdFor(out);
			let recalled = false;
			let created: string | undefined;
			if (await app.send(out.body, out.images, out.key, out.files, reqId, out.reply, out.replyBody, () => { recalled = true; }, out.verbatim, id => { created = id; }, interactive)) {
				retryKey = null;
				clearSent(out, created);
			} else if (recalled) {
				retryKey = null;
			} else if (created) {
				moveUnsent(out, created, reqId);
			}
		} finally {
			submitBusy = false;
			sending = false;
		}
	}

	const hasInput = $derived(text.trim().length > 0 || attached.any);
	const micOnly = $derived(voice.ready && !hasInput && !running && !compacting && !locked);

	/** While a run is active: deliver the input as `steer` (between tool calls) or `follow_up` (after the run). */
	async function during(kind: "steer" | "queue") {
		if (locked || !hasInput || capturePhase) return;
		if (duringBusy || Boolean(sendingState)) {
			app.toast(t("이전 메시지를 보내는 중입니다. 잠시 후 다시 시도하세요"), "error", pane.id);
			return;
		}
		// Late, not away: the first sync after a connect may still be opening the stream, so this one is tried like an online one.
		if (app.net === "offline" || app.net === "unauthorized" || app.net === "incompatible") return void app.toast(t("서버에 연결되어 있지 않아 보내지 못했습니다"), "error", pane.id);
		duringBusy = true;
		try {
			const out = await prepare();
			if (!out) return;
			const reqId = requestIdFor(out);
			let recalled = false;
			const onRecalled = () => { recalled = true; };
			const ok = await (kind === "steer"
				? app.steer(out.body, out.images, out.key, out.files, reqId, out.reply, out.replyBody, onRecalled, out.verbatim, true)
				: app.queue(out.body, out.images, out.key, out.files, reqId, out.reply, out.replyBody, onRecalled, out.verbatim, true));
			if (ok) {
				retryKey = null;
				clearSent(out);
			} else if (recalled) {
				retryKey = null;
			}
		} finally {
			duringBusy = false;
		}
	}

	let lastQueueTick = app.queueSendTick;
	$effect(() => {
		const tick = app.queueSendTick;
		if (tick === lastQueueTick) return;
		lastQueueTick = tick;
		if (pane.focused && running) {
			const kind = runningEnter === "queue" ? "steer" : "queue";
			void untrack(() => during(kind));
		}
	});

	// ── Send later: the sheet picks the time, a task is made from the draft (the same tasks as in settings) ──
	/** Open sheet: whether the message is typed in it, and what the conversation already had scheduled. */
	let scheduling = $state<{ ask: boolean; key: string | null; known: ReadonlySet<string>; attempt: ScheduleAttempt } | null>(null);
	const canSchedule = $derived(app.schedules.supported(app.serverId) && app.net === "online" && !pane.readonly && (!pane.id || canScheduleSession(app.session(pane.id))));
	const scheduleBlocked = $derived(
		attached.any ? t("첨부 파일은 예약할 수 없습니다. 첨부를 빼거나 지금 보내세요.")
		: parseSlash(text) ? t("명령은 예약할 수 없습니다. 메시지를 입력하세요.") : null);
	function openSchedule() {
		if (scheduling || attachLoading || paneSending || sending || composerReadonly) return;
		if (attachFailed) return missingAttachments();
		if (!canSchedule) return void app.toast(app.net !== "online" ? t("서버에 연결되어 있지 않습니다") : t("이 대화에서는 예약할 수 없습니다. 서버를 업데이트하세요."), "info", pane.id);
		scheduling = { ask: !hasInput, key: pane.id, known: new Set(scheduled.map((s) => s.id)), attempt: {} };
	}
	function closeSchedule(message = "") {
		if (scheduling?.ask && message.trim() && !text.trim() && scheduling.key === pane.id) setAfterSend(message);
		scheduling = null;
	}
	let lastScheduleTick = app.scheduleSendTick;
	$effect(() => {
		const tick = app.scheduleSendTick;
		if (tick === lastScheduleTick) return;
		lastScheduleTick = tick;
		if (pane.focused) untrack(openSchedule);
	});
	$effect(() => {
		if (scheduling && scheduling.key !== pane.id) scheduling = null;
	});

	function scheduleError(e: unknown): string {
		if (e instanceof ApiError && e.status === 400) {
			if (e.message.includes("must be in the future")) return t("서버 시각으로는 이미 지난 때입니다. 더 뒤로 정하세요.");
			if (e.message.startsWith("at most ")) return t("예약 작업은 {n}개까지 만들 수 있습니다. 예약 작업 목록에서 정리하세요.", { n: MAX_TASKS });
		}
		return errorText(e);
	}
	/** Makes the task. Returns why it could not; the draft is cleared only once the server has it. */
	async function scheduleDraft(time: Pick<ScheduleInput, "kind" | "runAt" | "everyMs">, message: string): Promise<string | null> {
		const open = scheduling;
		const api = app.api;
		const serverId = app.serverId;
		if (!open || !api || !serverId || submitBusy) return null;
		if (app.net !== "online") return t("서버에 연결되어 있지 않습니다");
		if (open.ask && parseSlash(message)) return t("명령은 예약할 수 없습니다. 메시지를 입력하세요.");
		if (!open.key && !app.draft.model) return t("사용할 수 있는 모델이 없습니다. 모델 선택창에서 연결을 추가하세요.");
		submitBusy = true;
		try {
			if (open.ask) {
				text = message;
				await tick();
			}
			const newChat = open.key ? null : app.newChatInput();
			const out = await prepare();
			if (!out) return t("보내지 못했습니다. 메시지를 확인하세요.");
			const prompt = promptInputText(out.body, out.verbatim);
			if (prompt.length > MAX_PROMPT) return t("프롬프트는 {n}자까지 쓸 수 있습니다.", { n: MAX_PROMPT });
			const typed = out.replyBody ?? out.body;
			const chatTitle = typed.trim().split(/\r?\n/, 1)[0]!.slice(0, 60);
			const task = await createScheduledTask(
				api,
				newChat ? { newChat: { ...newChat, title: chatTitle, ...(app.scheduledSupported(serverId) ? { scheduled: true } : {}) } } : { sessionId: open.key! },
				{ prompt, ...time },
				{ attempt: open.attempt, known: open.known, onchat: (chat) => app.addScheduledChat(serverId, chat) },
			);
			clearSent(out);
			if (scheduling === open) scheduling = null;
			app.schedulesTick++;
			app.toast(time.kind === "once" ? t("{when}에 보내도록 예약했습니다", { when: whenLabel(time.runAt!, Date.now()) }) : t("{every} 보내도록 예약했습니다", { every: cadence(task) }), "ok", open.key, {
				label: t("되돌리기"),
				run: () => void (async () => {
					// A task that already ran is history: its chat stays.
					const ran = (await api.schedules(task.sessionId)).schedules.some((s) => s.id === task.id && s.lastRunAt !== null);
					if (ran) return;
					await api.deleteSchedule(task.id);
					if (newChat) await api.deleteSession(task.sessionId);
					if (pane.id === open.key && !text.trim() && !attached.any) {
						setAfterSend(out.domAtSend);
						reply = out.replyAtSend;
					}
				})().catch((e) => app.toast(errorText(e), "error", open.key)),
			});
			return null;
		} catch (e) {
			return scheduleError(e);
		} finally {
			submitBusy = false;
		}
	}
	const sendKeyLabel = $derived(isTouch() ? "" : formatCombo(shownBinding("steer", app.prefs.bindings, app.prefs.sendKey)));
	const altRunKey = $derived(isTouch() ? "" : formatCombo(composerBinding(app.prefs.bindings.queueMessage, nativeDraft, true)));
	const steerKey = $derived(runningEnter === "queue" ? altRunKey : sendKeyLabel);
	const queueKey = $derived(runningEnter === "queue" ? sendKeyLabel : altRunKey);
	const runningHint = $derived.by(() => {
		if (!sendKeyLabel) return t("작업 중 · / 명령");
		if (runningEnter === "queue") {
			return altRunKey
				? t("작업 중 · {sendKey} 대기열 / {altKey} 끼워 넣기 · / 명령", { sendKey: sendKeyLabel, altKey: altRunKey })
				: t("작업 중 · {sendKey} 대기열 · / 명령", { sendKey: sendKeyLabel });
		}
		return altRunKey
			? t("작업 중 · {sendKey} 끼워 넣기 / {altKey} 대기열 · / 명령", { sendKey: sendKeyLabel, altKey: altRunKey })
			: t("작업 중 · {sendKey} 끼워 넣기 · / 명령", { sendKey: sendKeyLabel });
	});

	// ── Up/Down in the input walks back through the prompts already sent in this conversation ──
	const sentPrompts = $derived(sentPromptsOf(chat?.items));
	const history = newHistory();
	/** Returns true when the key was used to move through the history. */
	function browseHistory(e: KeyboardEvent): boolean {
		if (!editor) return false;
		const sel = editor.getSelection();
		if (!historyKey(e, ime.composing, sel.start === sel.end)) return false;
		// soft-wrapped text: the caret may be below/above the first/last visual line even without a "\n"
		if (e.key === "ArrowUp" ? !editor.isOnFirstVisualLine() : !editor.isOnLastVisualLine()) return false;
		const step = stepHistory(history, e.key, text, text.slice(0, sel.start), text.slice(sel.end), sentPrompts);
		if (step.used && step.text !== undefined) {
			const value = step.text;
			text = value;
			queueMicrotask(() => { editor?.setSelection(value.length, value.length); syncCaret(); });
		}
		return step.used;
	}

	function onKey(e: KeyboardEvent) {
		if (locked) return;
		if (slashOpen && !ime.composing && !e.isComposing) {
			// An Arrow with Ctrl/⌘/Alt that a shortcut is bound to (e.g. a rebindable Alt+ArrowUp focus move) belongs to the
			// app, not to the menu: the key is left alone so the shortcut fires even on a draft that starts with "/".
			const appArrow = menuYieldsArrow(e, followUps.globalBindings);
			// Alt+ArrowUp / Alt+ArrowDown reorders the highlighted row inside the "즐겨찾기" group,
			// unless the user is chaining a bound navigation shortcut onto a draft or bound the arrow to an action.
			if (
				!appArrow &&
				e.altKey &&
				!e.ctrlKey &&
				!e.metaKey &&
				!e.shiftKey &&
				(e.key === "ArrowUp" || e.key === "ArrowDown") &&
				menuKind === "slash" &&
				!argSuggestions &&
				!(navChain.active && isNavShortcutEvent(e, followUps.globalBindings, { typing: true }))
			) {
				const row = menuItems[slashIndex];
				if (row?.pinKey && (row.canMoveUp !== undefined || row.canMoveDown !== undefined)) {
					e.preventDefault();
					const dir = e.key === "ArrowUp" ? -1 : 1;
					if (dir < 0 ? row.canMoveUp : row.canMoveDown) moveFav(row.pinKey, dir);
					return;
				}
			}
			if (dollar && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
				const row = menuItems[slashIndex];
				if (e.key === "ArrowRight" && row?.accounts && caret === text.length) {
					e.preventDefault();
					if (expandedModel !== row.id) toggleAccounts(row.id);
					slashIndex++;
					return;
				}
				if (expandedModel && (e.key === "Escape" || (e.key === "ArrowLeft" && (row?.accountOf || row?.id === expandedModel)))) {
					e.preventDefault();
					toggleAccounts(expandedModel);
					return;
				}
			}
			// Enter/Tab still belong to the open menu when every match is disabled.
			const count = e.key === "ArrowDown" || e.key === "ArrowUp" ? navigableCount : menuItems.length;
			const act = menuKey(e.key, { index: slashIndex, count, kind: menuKind, shift: e.shiftKey, touch: isTouch() });
			// A bound app shortcut wins over moving the menu highlight (nothing is prevented: the app handles it).
			if (act?.do === "move" && appArrow) return;
			if (act?.do === "move") {
				e.preventDefault();
				slashIndex = act.to;
				if (menuKind === "cd") cdNav = true;
				return;
			}
			if (act?.do === "dismiss") {
				e.preventDefault();
				slashDismissed = true;
				return;
			}
			if (act?.do === "complete") {
				e.preventDefault();
				if (menuKind === "cd") tabCd();
				else pickRecommendation(slashIndex, true);
				return;
			}
			if (act?.do === "enter-folder") {
				// Only a folder chosen with the arrows is entered; otherwise the typed path is used as written, so fall through.
				if (enterCd()) e.preventDefault();
			} else if (act?.do === "pick") {
				e.preventDefault();
				pickRecommendation(slashIndex);
				return;
			}
			// An arrow key with no rows to move through is not the menu's: it falls through to the input.
			if (!act && (e.key === "ArrowDown" || e.key === "ArrowUp")) return;
		}
		if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !slashOpen && browseHistory(e)) {
			e.preventDefault();
			return;
		}
		if (e.key !== "Enter") return;
		const combo = buildCombo({ mod: e.ctrlKey || e.metaKey, alt: e.altKey, shift: e.shiftKey }, [keyName(e.code)]);
		// Let the window dispatch an assigned follow-up, without sending the draft or inserting a newline.
		if (!ime.composing && followUpOwnsEnter(combo, followUps.forEvent(e))) return "shortcut";
		// Phones: Enter inserts a newline, the buttons send (a keyboard on a tablet still has the schedule shortcut). Desktop: Enter sends.
		if (isTouch() && (combo === "Enter" || combo !== app.prefs.bindings.scheduleMessage)) return;
		if (ime.composing || e.isComposing || e.keyCode === 229) {
			// IME (Korean etc.): this Enter only commits the last syllable. Remember it and send once that syllable is in the
			// input, so the user does not have to press Enter twice (skipping combinations that only insert a newline).
			if (shouldDeferEnter({ running, combo, queueCombo: app.prefs.bindings.queueMessage, scheduleCombo: app.prefs.bindings.scheduleMessage, shift: e.shiftKey, sendKey: app.prefs.sendKey })) {
				ime.deferEnter(combo);
				// With no real input method (a synthetic key, some remote-desktop and virtual-keyboard paths) this Enter is what
				// ends the composition: release it right away rather than waiting for a `compositionend` that will never come.
				if (e.key === "Enter") setTimeout(releaseDeferredEnter, 0);
			}
			return;
		}
		enterAction(e, combo);
	}

	/**
	 * Act on a deferred Enter once the committed text is in the input. Called from `compositionend`, from the `input` event
	 * right after it, and from a timer for the paths that send no such event; `Ime` hands the combo out exactly once.
	 */
	function releaseDeferredEnter() {
		const combo = ime.release();
		if (combo !== null) enterAction(null, combo);
	}

	function onCompositionEnd(e: CompositionEvent) {
		const combo = ime.end(e.data);
		if (combo !== null) return void enterAction(null, combo);
		if (ime.waiting) {
			// A Hangul syllable is inserted by the `input` event right after this one; the timer covers an IME that does not send it.
			setTimeout(releaseDeferredEnter, 0);
		}
	}

	/** A key was typed, or an IME insertion landed: a deferred Enter (Hangul) acts once its syllable is in the input. */
	function onEditorInput() {
		voiceEnter = false;
		syncCaret();
		if (acpChat) app.warmChat(pane.id);
		else if (!pane.id && text.trim()) app.prepareChat(app.serverId, app.workdir, "draft");
		const combo = ime.inserted();
		if (combo !== null) enterAction(null, combo);
	}

	function enterAction(e: KeyboardEvent | null, combo: string) {
		if (locked) return;
		if (!e) {
			// A deferred Enter may insert a newline or fire before compositionend. Reconcile the DOM now,
			// or clearSent() will mistake the cleaned text for a new draft typed after prepare() took its snapshot.
			flushSync(() => {
				if (editor?.isFocused()) editor.settleComposition();
				else editor?.commitComposition();
				editor?.dropLastNewline();
			});
			// The menu was open under the composition ("@한글"): this Enter picks its row, as it does for Latin text.
			if (slashOpen) {
				const index = Math.min(slashIndex, menuItems.length - 1);
				const act = menuKey("Enter", { index, count: menuItems.length, kind: menuKind, shift: combo.split("+").includes("Shift"), touch: isTouch() });
				if (act?.do === "pick") return void pickRecommendation(index);
				if (act?.do === "enter-folder" && enterCd()) return;
			}
		}
		const parsed = parseSlash(text);
		const plan = enterPlan({
			running,
			combo,
			queueCombo: app.prefs.bindings.queueMessage,
			scheduleCombo: app.prefs.bindings.scheduleMessage,
			shift: e ? e.shiftKey : combo.split("+").includes("Shift"),
			isCommand: !!parsed,
			sendKey: app.prefs.sendKey,
			runningEnter,
		});
		if (plan === "newline") return;
		e?.preventDefault();
		if (plan === "schedule") openSchedule();
		else if (plan === "queue") void during("queue");
		else if (plan === "command") void runSlash(parsed!.cmd, parsed!.arg);
		else if (plan === "steer") void during("steer");
		else void submit();
	}

	/** Paths picked from the # menu; extensionless root names like `#LICENSE` are marked when picked or dropped. */
	let pickedPaths = $state<string[]>([]);
	const slashCommandNames = $derived(allCommands().filter((c) => !c.needsChat || Boolean(pane.id)).flatMap((c) => [c.name, ...(c.aliases ?? [])]));
	const isSlashCommand = $derived.by(() => {
		const p = parseSlash(text);
		return !!p && (!p.cmd.needsChat || Boolean(pane.id));
	});
	const slashArgValues = $derived(argumentValuesOf(text));
	const parts = $derived(tokenizeComposer(text, { modelLabel: ref => modelRefName(app.models, ref), slashCommands: slashCommandNames, slashArgs: slashArgValues, commands: [...templateList.map((x) => `${PROMPT_PREFIX}${x.name}`), ...familyList.map((f) => `${f.prefix}:${f.name}`)], skills: skillList, mcpServers, mentions: mentionItems.map((m) => m.insert.slice(1)), images: attached.images.length, files: attached.files.length, paths: pickedPaths }));

	function insertAttachmentToken(token: string) {
		const pos = editor?.isFocused() ? editor.getSelection().start : caret;
		const next = insertToken(text, Math.min(pos, text.length), token);
		text = next.text;
		caret = next.caret;
		void tick().then(() => {
			if (editor) {
				editor.setSelection(next.caret, next.caret);
				syncCaret();
			}
		});
	}

	function editImage(id: string): NonNullable<ViewerImage["onEdit"]> {
		const scope = draftScope;
		return (source, image, annotation) => {
			// Never update a different draft or an attachment already being sent from this one.
			if (!scope || scope !== draftScope || pane.id !== draftKey || paneSending) return false;
			if (!attached.replaceImage(id, source, image, annotation)) return false;
			// Even an edit with the same byte count is no longer a retry of the old payload.
			retryKey = null;
			return true;
		};
	}

	function removeAttachment(id: string) {
		const gone = attached.removeImage(id);
		if (gone !== null) {
			text = dropAttachmentToken(text, "image", gone);
			caret = Math.min(caret, text.length);
		}
	}

	function removeFile(id: string) {
		const gone = attached.removeFile(id);
		if (gone !== null) {
			text = dropAttachmentToken(text, "file", gone);
			caret = Math.min(caret, text.length);
		}
	}

	// Android keyboards deliver images via commitContent, not necessarily a DOM paste event.
	$effect(() => {
		const field = editor?.getElement();
		if (!field || !pane.focused || composerReadonly || app.viewer) return;
		const id = pane.id, server = pane.server, dir = id ? null : app.workdir;
		return keyboardImages(field, file => {
			if (id !== pane.id || server !== pane.server || (!id && dir !== app.workdir) || !pane.focused || composerReadonly || app.viewer) return;
			if (file) addPicked([file]);
			else app.toast(t("{name}을(를) 읽지 못했습니다", { name: t("이미지") }), "error", id);
		});
	});

	function onPaste(e: ClipboardEvent) {
		const html = e.clipboardData?.getData("text/html") ?? "";
		// A message copied in pipaya: its text at the caret, its pictures attached with `#imageN` after the ones already here.
		const own = html ? pastedMessage(html) : null;
		if (own?.images.length) {
			e.preventDefault();
			pasteWithImages(own.text, own.images);
			return;
		}
		const pasted = [...(e.clipboardData?.files ?? [])];
		if (pasted.length) {
			e.preventDefault();
			addPicked(pasted);
			return;
		}
		// HTML from elsewhere with inline pictures: the text pastes as usual, the pictures come along like picked files
		// (downscaled, a file for a model that cannot see, a `#imageN` token each).
		const pics = html ? htmlImages(html) : [];
		if (pics.length) addPicked(pics.map((b, i) => blockFile(b, i)));
	}

	const blockFile = (b: ImageBlock, i: number) => {
		const bin = atob(b.data);
		const bytes = new Uint8Array(bin.length);
		for (let k = 0; k < bin.length; k++) bytes[k] = bin.charCodeAt(k);
		return new File([bytes], `pasted-${i + 1}.${b.mimeType.split("/")[1]?.replace(/\+.*$/, "") || "png"}`, { type: b.mimeType });
	};

	function pasteWithImages(body: string, images: ImageBlock[]) {
		if (attachLoading) return deferAttachment(() => pasteWithImages(body, images));
		// A model that cannot see takes them as files (attached the usual way), and the text as it is.
		if (!vision) {
			addPicked(images.map((b, i) => blockFile(b, i)));
			images = [];
		}
		const before = attached.images.length;
		const room = Math.max(0, MAX_IMAGES - before);
		if (images.length > room) app.toast(t("이미지는 최대 {n}장까지 첨부할 수 있습니다", { n: MAX_IMAGES }), "error", pane.id);
		const taken = images.slice(0, room);
		attached.load(
			[...attached.images, ...taken.map((b) => ({ id: uid(), name: "image", preview: `data:${b.mimeType};base64,${b.data}`, data: b.data, mimeType: b.mimeType }))],
			attached.files,
		);
		const sel = editor?.getSelection() ?? { start: text.length, end: text.length };
		const at = sel.start;
		const end = sel.end;
		const piece = shiftImageTokens(body, before, taken.length);
		text = text.slice(0, at) + piece + text.slice(end);
		const caretAt = at + piece.length;
		queueMicrotask(() => { editor?.setSelection(caretAt, caretAt); syncCaret(); });
	}

	/** This pane's input is the recording surface (recording or transcribing). */
	// No other pane can stop this recording. End it when its composer disappears,
	// not when focus merely moves to another visible split.
	const voiceOwner = $derived(pane.id ?? "");
	$effect(() => {
		const owner = voiceOwner;
		return () => untrack(() => {
			if (voice.busy && voice.paneId === owner) voice.stop();
		});
	});
	const voiceActive = $derived((voice.recording || voice.transcribing) && voice.paneId === voiceOwner);
	const composerDisabled = $derived(app.net !== "online");
	// ReadonlyPane does not mount Composer today; keeping `pane.readonly` here guards future readonly hosts.
	const composerReadonly = $derived(locked || Boolean(pane.readonly) || voiceActive || uploadActive || !!capturePhase);
	// A recovered submission is never merged into an unrelated draft or sent automatically.
	const recoveryBlocked = $derived(composerReadonly || attachLoading || paneSending || !!text || !!reply || attached.any || !!scheduling);
	async function recoverQueueDraft(item: Outgoing) {
		if (recoveryBlocked || !draftScope || pane.id !== draftKey || ime.composing || editor?.currentText() || freshDraft(storageKey)) return false;
		text = placeholderless(item);
		caret = text.length;
		attached.load(
			item.images.map((b) => ({ id: uid(), name: "image", preview: `data:${b.mimeType};base64,${b.data}`, data: b.data, mimeType: b.mimeType })),
			item.files.map((f) => uploadFileToDraft(f)),
		);
		const scope = draftScope, restored = signature(), files = attachmentsSignature(attached.images, attached.files);
		if (await flushDraft()) return true;
		// Keep the copy on the server. Retract only our own unchanged insertion, never a new edit.
		if (scope === draftScope && signature() === restored && attachmentsSignature(attached.images, attached.files) === files) {
			text = "";
			caret = 0;
			attached.clear();
			if (revision && freshDraft(storageKey)?.revision === revision) saveNow();
		}
		return false;
	}

	let capture: AudioCapture | undefined;
	const captureFormat = typeof MediaRecorder !== "undefined" && typeof MediaRecorder.isTypeSupported === "function"
		? recordingFormat((type) => MediaRecorder.isTypeSupported(type))
		: undefined;
	const captureUnavailable = $derived(
		voice.availability ? t(AVAILABILITY_TEXT[voice.availability]) : !captureFormat || !navigator.mediaDevices?.getUserMedia
			? t("이 환경에서는 오디오 녹음을 지원하지 않습니다.") : undefined,
	);
	const captureAllowed = $derived(!attachLoading && !!model?.audioInput && pane.focused && !pane.readonly && !composerDisabled && !paneSending && !voice.busy && !voice.transcribing);

	let composerWidth = $state(0);
	const compactTools = $derived(composerWidth > 0 && composerWidth <= 480);
	let attachmentMenu = $state<RowMenu>();
	let attachmentOpen = $state<string | null>(null);
	const fileTitle = $derived(vision ? t("파일 첨부") : t("파일 첨부 (이 모델은 이미지를 직접 보지 못해 파일로 전달됩니다)"));
	const canTakePhoto = isTouch();
	const showAudio = $derived(!!model?.audioInput && !attachLoading && !paneSending && !voice.busy && !voice.transcribing);
	const useAttachmentMenu = $derived(compactTools || canTakePhoto || showAudio);
	$effect(() => {
		if (!useAttachmentMenu) attachmentOpen = null;
		else if (locked) attachmentMenu?.close();
	});
	function attachmentItems(): RowMenuItem[] {
		const items: RowMenuItem[] = [
			{ icon: "attach", label: t("파일 첨부"), title: fileTitle, run: () => fileInput?.click() },
		];
		if (canTakePhoto) items.push({ icon: "camera", label: t("사진 찍기"), title: "", run: () => cameraInput?.click() });
		if (showAudio) items.push({
			icon: "waveform", label: t("오디오 녹음 첨부"),
			title: captureUnavailable ?? t("녹음한 오디오를 그대로 첨부합니다. 텍스트로 변환하지 않습니다."),
			run: () => captureUnavailable ? app.toast(captureUnavailable, "info", pane.id) : beginCapture(),
		});
		if (compactTools) items.push({
			icon: "lock", label: t("입력창 잠금"), title: shortcutTitle(t("입력창 잠금"), lockKey), footer: true,
			run: () => { if (!locked) toggleLock(); },
		});
		return items;
	}
	function pickFiles(input: HTMLInputElement) {
		const picked = [...(input.files ?? [])];
		input.value = "";
		if (picked.length) addPicked(picked);
	}

	function stopCapture(refocus = false) {
		capture?.cancel();
		capture = undefined;
		capturePhase = null;
		if (refocus && !typingOnTouch()) void tick().then(() => document.getElementById(`${domId}-attach`)?.focus());
	}
	function beginCapture() {
		if (capture || !captureAllowed || !captureFormat || captureUnavailable) return;
		const rejected = fileRejection({ name: "", size: 0 }, attached.files);
		if (rejected) return app.toast(rejectionText(rejected.reason, ""), "error", pane.id);
		const scope = draftScope, id = pane.id, api = app.api;
		const current = () => !!scope && scope === draftScope && pane.id === id && api === app.api && captureAllowed;
		const rec: AudioCapture = new AudioCapture({
			mimeType: captureFormat,
			open: () => navigator.mediaDevices.getUserMedia({ audio: true }),
			create: (stream, mimeType) => new MediaRecorder(stream, { mimeType }),
			current: () => rec === capture && current(),
			onstart: () => { capturePhase = "recording"; },
			onfile: (file) => {
				void attached.add([file], () => rec === capture && current()).finally(() => {
					if (rec === capture) stopCapture(current());
				});
			},
			onfailure: (reason, error) => {
				stopCapture(true);
				const failure = reason === "device" ? micFailure(error) : reason;
				app.toast(t(FAILURE_TEXT[failure]), failure === "micDenied" ? "info" : "error", id, failure === "micDenied"
					? { label: t("마이크 권한"), run: () => app.openSettings("input") } : undefined);
			},
		});
		capture = rec;
		capturePhase = "opening";
		void rec.start();
		if (!typingOnTouch()) void tick().then(() => document.getElementById(`${domId}-cancel-audio`)?.focus());
	}
	function finishCapture() {
		if (capturePhase !== "recording") return;
		capturePhase = "finishing";
		capture?.finish();
	}
	$effect(() => {
		// Any pane/session/server change, lost capability, or STT start releases the mic; STT always takes priority.
		void pane.id;
		void app.api;
		void captureAllowed;
		return () => { if (capture) stopCapture(); };
	});

	function deferAttachment(add: () => void): void {
		afterLoad.push(add);
		if (attachFailed) missingAttachments();
	}
	function addPicked(picked: Iterable<File>) {
		if (locked) return;
		if (attachLoading) {
			const files = [...picked];
			return deferAttachment(() => addPicked(files));
		}
		const scope = draftScope, id = pane.id, api = app.api;
		void attached.add(picked, () => !!scope && scope === draftScope && pane.id === id && api === app.api);
	}
	const sessionDropCtx = {
		get paneId() { return pane.id; },
		get origin() { return drag.origin; },
		get disabled() { return composerDisabled; },
		get readonly() { return composerReadonly; },
		getSession: (id: string) => app.session(id),
	};
	const draggedSessionName = $derived(resolveSessionDropName(drag.id, sessionDropCtx));
	const canDropDraggedSession = $derived(draggedSessionName !== null);
	let sessionDropOver = $state(false);
	$effect(() => {
		if (!canDropDraggedSession) sessionDropOver = false;
	});

	function dropSessionMention(id: string, origin?: string | null) {
		const name = resolveSessionDropName(id, { ...sessionDropCtx, origin });
		if (!name) return;
		const focused = !!editor?.isFocused();
		const selectionCaret = focused ? editor?.getSelection().start : undefined;
		const next = insertSessionMention(text, name, { focused, selectionCaret, caret });
		if (!next) return;
		voiceEnter = false;
		text = next.text;
		caret = next.caret;
		if (!isTouch()) {
			queueMicrotask(() => {
				editor?.focus();
				editor?.setSelection(next.caret, next.caret);
				syncCaret();
			});
		} else {
			void tick().then(() => editor?.scrollToOffset(next.caret));
		}
	}

	const sessionDrop: DropOpts = {
		accepts: (id) => acceptsSessionDrop(id, sessionDropCtx),
		hover: (pt) => {
			sessionDropOver = pt !== null && acceptsSessionDrop(drag.id, sessionDropCtx);
		},
		drop: (id, _pt, origin) => {
			sessionDropOver = false;
			dropSessionMention(id, origin);
		},
	};

	function attachWorkspacePath(path: string, dir: boolean) {
		const tokenPath = dir ? `${path.replace(/\/+$/, "")}/` : path;
		if (!pickedPaths.includes(tokenPath)) pickedPaths.push(tokenPath);
		const pos = editor?.isFocused() ? editor.getSelection().start : text.length;
		const next = insertToken(text, Math.min(pos, text.length), `#${tokenPath}`);
		text = next.text;
		caret = next.caret;
		queueMicrotask(() => {
			editor?.focus();
			editor?.setSelection(next.caret, next.caret);
			syncCaret();
		});
	}

	async function onDropWorkspaceFile(path: string, dir: boolean, fromLink = false) {
		const scope = draftScope, api = app.api, id = pane.id, root = app.memberDir(id);
		const current = () => !!scope && scope === draftScope && id === pane.id && api === app.api
			&& (!fromLink || (root === app.memberDir(id) && pane.focused && !composerReadonly && !composerDisabled && !ime.composing));
		// Images dropped onto a vision-capable model attach as real inline image thumbnails so the model can see them directly.
		if (!attachLoading && !dir && vision && attached.images.length < MAX_IMAGES && api && id && previewKind(baseName(path)) === "image") {
			try {
				const blob = await api.fetchFile(id, path);
				if (!current()) return;
				const file = new File([blob], baseName(path), { type: blob.type || "image/png" });
				if (await attached.tryWorkspaceImage(file, current)) {
					queueMicrotask(() => editor?.focus());
					return;
				}
			} catch {
				// Fall back to `#path` mention if the file could not be fetched as an image.
			}
		}
		if (current()) attachWorkspacePath(path, dir);
	}

	$effect(() => {
		if (!pane.focused || !pane.id || composerReadonly || composerDisabled || attachLoading) return;
		const scope = draftScope;
		pane.insertPath = (path, dir) => {
			if (!scope || scope !== draftScope || !pane.focused || composerReadonly || composerDisabled || ime.composing) return;
			void onDropWorkspaceFile(path, dir, true);
		};
		return () => { pane.insertPath = undefined; };
	});

	let inputBox = $state<HTMLDivElement>();
	/** A drag that began in this page: a transcript image reports `Files` too, but only the input box takes it. */
	let innerDrag = false;
	/** Set when a dragover reaches the window; a place with its own drop (the file tree) stops it before that. */
	let dragReached = false;
	let dragLeft: ReturnType<typeof setTimeout> | undefined;
	function fileTarget(e: DragEvent): "pane" | "box" | null {
		const types = e.dataTransfer?.types;
		const workspace = !!types?.includes(WORKSPACE_FILE_MIME);
		if (!workspace && !types?.includes("Files")) return null;
		if (composerReadonly || composerDisabled || !inputBox) return null;
		const at = e.target instanceof Element ? e.target : e.target instanceof Node ? e.target.parentElement : null; // Firefox may target a text node
		if (!at) return null;
		const session = app.session(pane.id);
		if (workspace && session && workDir(session) !== workspaceViewer.workDir) return null;
		// Suggestion menus live inside the box in the DOM but float outside its visible bounds.
		const r = inputBox.getBoundingClientRect();
		const inBox = inputBox.contains(at) && e.clientX >= r.left && e.clientX < r.right && e.clientY >= r.top && e.clientY < r.bottom;
		const over = at.closest('[data-part="pane"]');
		const layer = topLayer();
		return fileDropArea({
			workspace,
			internal: innerDrag,
			inBox,
			over: !over ? "none" : over.contains(inputBox) ? "own" : "other",
			focused: pane.focused,
			covered: !!layer && !layer.contains(inputBox) && !inputBox.contains(layer),
		});
	}
	function onDrop(e: DragEvent) {
		const target = fileTarget(e);
		dragging = null;
		if (!target) return;
		e.preventDefault();
		const data = e.dataTransfer!;
		if (data.types.includes(WORKSPACE_FILE_MIME)) {
			const item = workspaceDrop(data.getData(WORKSPACE_FILE_MIME));
			if (item) void onDropWorkspaceFile(item.path, item.dir);
		} else if (data.files.length) addPicked(data.files);
	}

	// Hooks for commands and extensions: focus this pane's input, or bring the last prompt back into an empty draft.
	$effect(() => {
		const focus = () => {
			if (!pane.focused) return;
			editor?.focus();
		};
		// Only an empty draft takes the prompt: what is typed now is never replaced. The history is stepped (as one
		// ArrowUp does), so ArrowUp then walks on from that prompt and ArrowDown returns to the empty draft.
		const recall = () => {
			if (!pane.focused || composerReadonly || ime.composing) return;
			const current = editor?.currentText() ?? untrack(() => text);
			if (recallLastPrompt(sentPrompts, current) === null) return;
			const step = stepHistory(history, "ArrowUp", current, current, current, sentPrompts);
			if (!step.used || step.text === undefined) return;
			const prompt = step.text;
			text = prompt;
			caret = prompt.length;
			editor?.focus();
			queueMicrotask(() => { editor?.setSelection(prompt.length, prompt.length); syncCaret(); });
		};
		window.addEventListener("pipaya:focus-composer", focus);
		window.addEventListener("pipaya:edit-last-prompt", recall);
		return () => {
			window.removeEventListener("pipaya:focus-composer", focus);
			window.removeEventListener("pipaya:edit-last-prompt", recall);
		};
	});
</script>

<svelte:window
	onkeydown={onWindowKey}
	onpointerdowncapture={() => (innerDrag = false)}
	ondragstart={(e) => (innerDrag = !e.defaultPrevented)}
	ondragovercapture={() => {
		clearTimeout(dragLeft);
		if (!dragging) return;
		dragReached = false;
		setTimeout(() => { if (!dragReached) dragging = null; });
	}}
	ondropcapture={() => {
		dragging = null;
		// After the drop's own handlers: a source removed by the drop never gets its dragend.
		setTimeout(() => (innerDrag = false));
	}}
	ondragover={(e) => {
		dragReached = true;
		dragging = fileTarget(e);
		if (dragging) {
			e.preventDefault();
			e.dataTransfer!.dropEffect = "copy";
		}
	}}
	ondragleave={(e) => {
		// Left the window. Moves inside it are settled by the next dragover, so the zone does not blink.
		// WebKit may report no relatedTarget on those moves too, so the next dragover cancels this.
		if (e.relatedTarget) return;
		clearTimeout(dragLeft);
		dragLeft = setTimeout(() => (dragging = null), 100);
	}}
	onblur={() => (dragging = null)}
	ondragend={() => {
		dragging = null;
		innerDrag = false;
	}}
	ondrop={onDrop}
/>

{#if dragging === "pane"}<DropZone pane />{/if}

<div class="wrap" bind:clientWidth={composerWidth} class:centered class:has-attachments={attached.images.length > 0 || attached.files.length > 0} data-part="composer" data-pane-space use:keepKeyboard={() => editor?.settleComposition()}>
	<ExtensionMount slot="composer.top" props={{ paneId: pane.id }} />
	<div class="extension-widgets"><ExtensionPanels placement="composer" /></div>
	{#if chat?.retrying}<RetryNotice retrying={chat.retrying} />{:else if chat?.waitingSlot}<SlotWaitNotice waiting={chat.waitingSlot} />{/if}
	{#if chat?.queueRecovery && app.api && !pane.readonly}
		{#key chat}<QueueRecovery {chat} api={app.api} head={chat.queueRecovery} blocked={recoveryBlocked} onrestore={recoverQueueDraft} />{/key}
	{/if}
	{#if acp?.plan.length}<AcpPlan plan={acp.plan} />{/if}
	<div bind:this={inputBox} class="box" data-part="composer.box" class:glow-working={running || compacting} class:glow-compacting={compacting} class:disabled={composerDisabled} class:session-drop-ready={canDropDraggedSession} class:session-drop-over={sessionDropOver} data-level={running && !compacting && model?.reasoning ? app.effectiveOf(pane.id).thinkingLevel : undefined} use:dropTarget={sessionDrop}>
		{#if dragging === "box"}<DropZone />{/if}
		{#if canDropDraggedSession}
			<div class="session-drop-layer" class:over={sessionDropOver} role="presentation" aria-hidden="true">
				{#if sessionDropOver && draggedSessionName}
					<span class="session-drop-pill">{t("@{name} 멘션 넣기", { name: draggedSessionName })}</span>
				{/if}
			</div>
		{/if}
		{#if scheduling}
			<ScheduleSheet ask={scheduling.ask} newChat={!pane.id} blocked={submitBusy ? null : scheduleBlocked} onsubmit={scheduleDraft} onclose={closeSchedule} />
		{:else if slashOpen}
			<SlashMenu items={menuItems} {expandedModel} ontoggleaccounts={toggleAccounts} index={slashIndex} label={menuKind === "cd" ? msg("폴더") : menuKind === "file" ? msg("파일") : dollar ? msg("모델") : menuKind === "mention" ? msg("멘션") : argSuggestions ? t("{cmd} 값 선택", { cmd: commandText(argSuggestions.cmd) }) : slashScope && !slashScope.commands && !slashScope.startMacros ? mcpMatches.length ? msg("스킬, MCP 서버, 프롬프트 템플릿") : msg("스킬과 프롬프트 템플릿") : msg("명령")} empty={menuKind === "cd" ? msg("일치하는 폴더가 없습니다") : menuKind === "file" ? msg("일치하는 파일이 없습니다") : argSuggestions?.empty} listId={menuListId} optionId={menuOptionId} onpick={pickRecommendation} onhover={(i) => (slashIndex = i)} onpin={menuKind === "slash" && !argSuggestions ? pinSlash : undefined} onmove={menuKind === "slash" && !argSuggestions ? moveFav : undefined} />
		{/if}
		{#if hasQueue}
			<!-- keyed by session: a height pulled in one conversation does not carry over when the pane switches to another.
			     The conversation's scheduled tasks are the last rows of the same list (after what waits for the next turn). -->
			{#key pane.id}<QueuedList queued={chat?.waiting ?? []} oncancel={(q) => app.cancelQueued(q, pane.id)} onopen={(q) => app.openQueue(pane.id, q)} schedules={scheduled} {goal} scheduleOf={app.serverId && pane.id ? { serverId: app.serverId, sessionId: pane.id } : null} />{/key}
		{/if}
		<div class="input-surface" class:locked class:queued={hasQueue} class:stoppable={running} class:stacked={compacting || uploadActive}>
		<div class="draft-content" inert={locked}>
			<div class="draft-extras">
				{#if reply}
					<ReplyBadge who={reply.who} text={replyPreview} oncancel={() => (reply = null)} />
				{/if}
				<div class="draft-media">
					{#if attached.images.length}
						<AttachmentStrip attachments={attached.images} onremove={removeAttachment} {editImage} />
					{/if}
					{#if attached.files.length}
						<FileStrip files={attached.files} {media} onremove={removeFile} />
					{/if}
				</div>
			</div>
			<!-- WebKit can restore the contenteditable selection behind the viewer. Keep the opener focusable. -->
			<div class="field-wrap" inert={!!app.viewer} class:calm={voiceActive && !!text && !voice.realtime}>
			<ComposerEditor
				bind:this={editor}
				bind:text
				{parts}
				readonly={composerReadonly}
				placeholder={voice.recording && voiceActive ? (voice.realtime ? t("말씀하세요… 말하는 대로 글이 들어갑니다") : t("말씀하세요… 끝나면 ✓를 누르세요")) : voiceActive ? t("글로 바꾸는 중…") : running ? runningHint : idleHint}
				ariaLabel={running ? runningHint : t("메시지 보내기 · / 명령 · @ 파일")}
				ariaAttrs={menuAria(slashOpen, menuListId, menuOptionId, slashIndex, navigableCount)}
				onkeydown={onKey}
				oninput={onEditorInput}
				onkeyup={(e) => { if (!["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"].includes(e.key)) syncCaret(); }}
				onclick={syncCaret}
				onfocus={() => { voiceEnter = false; syncCaret(); if (acpChat) app.warmChat(pane.id); }}
				onpaste={onPaste}
				oncompositionstart={() => ime.start()}
				oncompositionupdate={(e) => ime.update(e.data)}
				oncompositionend={onCompositionEnd}
			/>
			</div>
		</div>

		{#if voiceActive}
			<!-- Recording or transcribing: only the toolbar's row is swapped, so the box keeps the height it has when idle
			     (the draft above stays where it is, read-only). Other panes keep their own toolbars and idle microphones. -->
			<VoiceRecording />
		{:else if capturePhase}
			<div class="bar" data-part="composer.audio-recording" role="group" aria-label={t("오디오 녹음 첨부")}>
				<IconButton id={`${domId}-cancel-audio`} icon="x" label={t("녹음 취소")} tip onclick={() => stopCapture(true)} />
				<span class="capture-status" role="status">{capturePhase === "opening" ? t("마이크 여는 중…") : capturePhase === "recording" ? t("오디오 녹음 중") : t("오디오 첨부 중…")}</span>
				<span class="grow"></span>
				<IconButton icon="check" class="primary" data-part="composer.audio-finish" label={t("녹음을 마치고 오디오 첨부")} tip disabled={capturePhase !== "recording"} onclick={finishCapture} />
			</div>
		{:else if uploadActive && sendingState}
			<UploadProgress state={sendingState} oncancel={() => app.cancelSend(pane.id)} />
		{:else}
		<div class="bar" data-part="composer.bar">
			<div class="tools" class:compact-tools={compactTools} class:busy-tools={running} inert={locked}>
			{#if useAttachmentMenu}
				<IconButton id={`${domId}-attach`} disabled={locked} icon="attach" label={compactTools ? t("첨부 및 입력창 잠금") : t("첨부")} tip aria-haspopup="menu" aria-expanded={attachmentOpen === domId}
					onclick={(e) => attachmentMenu?.click(e, domId, attachmentItems)} />
				<RowMenu above={inputBox} bind:this={attachmentMenu} bind:open={attachmentOpen} />
			{:else}
				<IconButton id={`${domId}-attach`} disabled={locked} icon="attach" label={t("파일 첨부")} title={fileTitle} onclick={() => fileInput?.click()} />
			{/if}
			<input bind:this={fileInput} type="file" multiple hidden onchange={(e) => pickFiles(e.currentTarget)} />
			{#if canTakePhoto}
				{#key pane.id}
					<input bind:this={cameraInput} type="file" accept="image/*" capture="environment" hidden onchange={(e) => pickFiles(e.currentTarget)} />
				{/key}
			{/if}

			{#if !compactTools}
				<IconButton icon="unlock" label={t("입력창 잠금")} title={shortcutTitle(t("입력창 잠금"), lockKey)} onclick={toggleLock} />
			{/if}
			{#key app.link}
				{#key pane.id}<ModelPicker {locked} />{/key}
			{/key}
			<ExtensionMount slot="composer.toolbar" props={{ paneId: pane.id }} />
			</div>
			<div class="end-actions">
				{#if !locked}
					<VoiceInput paneId={voiceOwner} {nativeDraft} />
				{/if}
				<div class="send-slot" inert={locked && !running && !compacting}>
					<ExtensionPart part="composer.send" props={{ canSend, hasInput, running, compacting, send: () => submit(false), stop: () => app.abort(pane.id) }}>
						<SendControls
							isCommand={!locked && isSlashCommand}
							{compacting}
							{running}
							stopping={chat?.stopping ?? false}
							{canSend}
							hasInput={!locked && hasInput}
							sending={paneSending}
							online={app.net === "online"}
							onsend={() => void submit()}
							onqueue={() => during("queue")}
							{queueKey}
							merged={composerWidth > 0 && composerWidth <= 420}
							queueFirst={runningEnter === "queue"}
							{acpChat}
							{steerKey}
							sendKey={sendKeyLabel}
							onsteer={() => during("steer")}
							onstop={() => app.abort(pane.id)}
							folded={micOnly}
							holdToQueue={app.prefs.holdToQueue}
							onschedule={!locked && canSchedule ? openSchedule : undefined}
						/>
					</ExtensionPart>
				</div>
			</div>
		</div>
		{/if}
		<div class="unlock" inert={!locked}>
			<Button variant="ghost" class="wide" aria-label={t("잠금 해제")} title={shortcutTitle(lockLabel, lockKey)} onclick={toggleLock}>
				<span class="lock-status">
					<Icon name="lock" />
					<span class="lock-label">{t("입력창 잠김")}</span>
				</span>
			</Button>
		</div>
		</div>
	</div>
	{#if extensions.actions.length}
		<div class="extension-actions" aria-label={t("확장 액션")}>
			{#each extensions.actions as action (`${action.owner}:${action.id}`)}
				<Button size="sm" title={action.owner} onclick={() => action.run().catch(e => app.toast(t("확장 실패: {error}", { error: errorText(e) }), "error", pane.id))}>{action.label}</Button>
			{/each}
		</div>
	{/if}
	<ExtensionPart part="statusline"><Guard name="statusline" shape="line"><StatusLine {mcpHere} /></Guard></ExtensionPart>
	<ExtensionMount slot="composer.bottom" props={{ paneId: pane.id }} />
</div>

<style>
	/* Floats in the gap above the box (4px clear of it) so showing or hiding it never moves the chat or the input */
	.extension-widgets { max-height: min(calc(var(--dvh) * 0.40), 320px); overflow-x: hidden; overflow-y: auto; overscroll-behavior: contain; }
	.extension-widgets:not(:empty) { margin-bottom: 8px; }
	.extension-actions { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 8px; }
	.wrap {
		padding: 0 16px calc(12px + var(--sab));
		max-width: calc(var(--content-w) + 32px);
		width: 100%;
		margin: 0 auto;
	}
	.box {
		position: relative;
		border: 1px solid var(--border-strong);
		/* what opens from the box (slash, send and attach menus) shares its edges, corners and text line */
		--composer-line: 16px;
		--composer-radius: calc(var(--radius-panel) * 1.375);
		border-radius: var(--composer-radius); /* 22 at the default 16: a step rounder than a panel; a theme's --radius-panel scales it (0 = square) */
		background: color-mix(in srgb, var(--bg-elev) 92%, transparent);
		transition:
			border-color var(--motion-fast) var(--ease-std),
			opacity var(--motion-fast) var(--ease-std);
	}
	.wrap.centered { max-width: 672px; /* 640px editor plus the two 16px gutters */ }
	.centered .box { --composer-radius: var(--radius-panel); }
	.centered .field-wrap :global(.editor) { min-height: 68px; }
	@media (max-height: 480px) {
		.centered .field-wrap :global(.editor) { min-height: 40px; }
	}
	/* Focus uses the caret and a stronger hairline. Keep the working border even during input. */
	.box:focus-within:not(.glow-working) {
		border-color: var(--text-faint);
	}
	.box.disabled {
		background: var(--disabled-bg);
		border-color: var(--disabled-border);
		color: var(--disabled-fg);
	}
	/* Sit above DropLayer's hit plane (z-droplayer) while dragging a valid session so pointer drops over the composer
	   insert @mention instead of splitting the pane; DropLayer's visual .zone sits one layer higher when hovering outside. */
	.box.session-drop-ready {
		z-index: calc(var(--z-droplayer) + 1);
	}
	.box.session-drop-over {
		border-color: var(--primary);
		outline: 2px dashed var(--primary);
		outline-offset: -1px;
	}
	.session-drop-layer {
		position: absolute;
		inset: 0;
		z-index: 2;
		display: grid;
		place-items: center;
		padding: 8px 12px;
		border-radius: inherit;
		pointer-events: auto;
		transition: background var(--motion-fast) var(--ease-std);
	}
	.session-drop-layer.over {
		background: color-mix(in srgb, var(--primary-soft) 72%, color-mix(in srgb, var(--bg-elev) 68%, transparent));
	}
	.session-drop-pill {
		display: inline-block;
		max-width: 100%;
		padding: 4px 12px;
		border-radius: var(--radius-pill);
		background: var(--bg);
		border: 1px solid var(--primary);
		color: var(--primary);
		font-size: var(--fs-xs);
		line-height: 16px;
		font-weight: 600;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
		pointer-events: none;
	}
	/* recording or transcribing: a draft above is only context, so it steps back; an empty line says what is happening instead */
	.field-wrap {
		position: relative;
		transition: opacity var(--motion-fast) var(--ease-std);
	}
	/* Hide the draft without collapsing text, replies or attachments and moving the queue. */
	.input-surface.locked {
		position: relative;
		isolation: isolate;
	}
	.draft-content { display: flow-root; }
	.draft-extras { display: flow-root; }
	/* Shrink the draft inside a short pane, not the toolbar. Popups stay outside the scroll areas. */
	@media (max-width: 640px), (max-height: 480px) {
		.wrap, .box, .input-surface, .draft-content, .field-wrap {
			display: flex;
			flex-direction: column;
		}
		.wrap { min-height: 0; max-height: 100%; }
		.box, .input-surface, .draft-content { min-height: 0; }
		.draft-extras { overflow-y: auto; overscroll-behavior: contain; }
		.field-wrap { min-height: 40px; }
		@container (max-width: 420px) {
			.field-wrap { min-height: 36px; }
			@media (pointer: fine) { .field-wrap { min-height: 32px; } }
		}
	}
	/* On short screens let each attachment type scroll sideways rather than stacking two clipped rows. */
	@media (max-height: 480px) {
		.wrap.has-attachments { padding-bottom: calc(4px + var(--sab)); }
		.draft-media { display: flex; }
		.draft-media > :global(.strip) { min-width: 0; }
		.draft-media > :global(.strip:only-child) { width: 100%; }
		.has-attachments .draft-content { overflow-y: auto; overscroll-behavior: contain; }
		.has-attachments .draft-extras { flex: none; }
		.has-attachments .field-wrap { min-height: 56px; }
		@media (max-height: 319px) {
			.has-attachments .field-wrap, .has-attachments .field-wrap :global(.editor) { min-height: 32px; }
		}
		.has-attachments .field-wrap :global(.editor) { padding-block: 4px; scroll-padding-block: 4px; }
		.has-attachments .field-wrap :global(.editor[data-empty])::before { top: 4px; }
		.has-attachments .bar { flex: none; padding-block: 4px; }
		.has-attachments :global(.statusline) { min-height: 28px; padding-top: 4px; }
	}
	/* Preserve two full lines with a phone tab row and a 34px home indicator. */
	@media (max-height: 360px) {
		.draft-media :global(.thumb img), .draft-media :global(.filechip .open) { height: 36px; }
		.draft-media > :global(.strip) { padding-block: 8px 4px; }
		.draft-media :global(.filechip :is(img, .ext)) { width: 28px; height: 28px; }
		.draft-media :global(.filechip .meta) { line-height: 16px; }
		.has-attachments .field-wrap :global(.editor) { max-height: 80px; }
		:global(main:has(> [data-part="tabbar"]:not(.empty))) .centered.has-attachments .field-wrap :global(.editor) { max-height: 56px; }
		.has-attachments .bar { padding-block: 0; }
		.has-attachments :global(.statusline) { padding-top: 0; min-height: 24px; }
		.wrap.has-attachments { padding-bottom: var(--sab); }
	}
	.locked .draft-content {
		visibility: hidden;
	}
	/* Exclude stop from the hit area, then balance its inset to center the label. */
	.locked.stoppable:not(.stacked) .unlock {
		--stop-space: calc(var(--stop-inset, 8px) + 38px + 8px);
		right: var(--stop-space);
	}
	.locked.stoppable:not(.stacked) .unlock :global(.btn.ghost) {
		padding-left: calc(8px + var(--stop-space));
	}
	/* Upload and compaction controls occupy their own row below the draft. */
	.locked.stacked {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
	}
	.locked.stacked .draft-content, .locked.stacked .unlock {
		grid-area: 1 / 1 / 2 / 2;
	}
	.tools, .send-slot {
		display: flex;
		align-items: center;
		gap: 4px;
		min-width: 0;
		transition: opacity var(--motion-normal) var(--ease-std);
	}
	/* Keep Mic and the filled action together without changing the gaps inside the send stack. */
	.end-actions {
		--composer-mic-gap: max(8px, var(--composer-action-gap));
		display: flex;
		align-items: center;
		gap: var(--composer-mic-gap);
		flex: none;
	}
	/* Only the built-in folded Send lends its place to the mic. Both keep their layout width. */
	.end-actions > :global(.voice) {
		transition: translate var(--motion-fast) var(--ease-std);
	}
	.end-actions:has(> .send-slot :global(.slot.folded)) > :global(.voice) {
		translate: calc(100% + var(--composer-mic-gap));
		z-index: 1; /* keep the mic clickable above the inert send slot */
	}
	@media (prefers-reduced-motion: reduce) {
		.tools, .send-slot, .end-actions > :global(.voice) { transition: none; }
	}
	.tools {
		flex: 1;
	}
	.locked .tools[inert], .locked .send-slot[inert] {
		opacity: 0;
	}
	/* Stop and cancel remain real controls even with the composer covered. */
	.locked .send-slot:not([inert]), .locked :global(.up-row) {
		display: flex;
		position: relative;
		z-index: 2;
	}
	.unlock {
		position: absolute;
		inset: 0;
		z-index: 1;
		border-radius: calc(var(--composer-radius) - 1px);
		visibility: hidden;
		opacity: 0;
		pointer-events: none;
		transition: opacity var(--motion-normal) var(--ease-std), visibility var(--motion-normal);
	}
	.locked .unlock {
		visibility: visible;
		opacity: 1;
		pointer-events: auto;
	}
	/* Draw inside the existing editor padding; the queue stays put. */
	.locked.queued::before {
		content: "";
		position: absolute;
		inset: 8px var(--composer-line) auto;
		border-top: 1px solid var(--border);
	}
	.lock-status {
		display: inline-flex;
		min-width: 0;
		align-items: center;
		gap: 8px;
		font-size: var(--fs-base);
		font-weight: 500;
		line-height: 20px;
	}
	.lock-label {
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.lock-status :global(svg) {
		flex: none;
		width: 16px;
		height: 16px;
	}
	.unlock :global(.btn.ghost) {
		width: 100%;
		border: 0;
		padding-inline: 8px;
		height: 100%;
		color: var(--text-dim);
		border-radius: inherit;
	}
	.unlock :global(.btn.ghost:focus-visible) {
		outline-offset: -4px;
	}
	.unlock :global(.ripple) {
		display: none;
	}
	.unlock :global(.btn.ghost:is(:active, [data-touch-press]):not(:disabled)) {
		background: transparent;
		color: var(--text);
	}
	@media (hover: hover) {
		.unlock :global(.btn.ghost:hover:not(:disabled)) {
			background: transparent;
			color: var(--text);
		}
	}
	.field-wrap.calm {
		opacity: 0.5;
	}
	/* working: the hint stays plain grey; the box takes the shared .glow-working outline (app.css) */
	.box.glow-working {
		--glow-base: var(--border-strong);
	}
	.bar {
		--composer-action-gap: 4px;
		display: flex;
		align-items: center;
		gap: var(--composer-action-gap);
		padding: 4px 8px 8px;
	}
	/* Separate adjacent 44px touch targets, including the running stack and its 32px variant. */
	@media (pointer: coarse) {
		.bar { --composer-action-gap: 8px; }
		@container (max-width: 340px) {
			.bar { --composer-action-gap: 12px; }
		}
	}
	.capture-status {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-size: var(--fs-sm);
		line-height: 20px;
		color: var(--text-dim);
	}
	.grow {
		flex: 1;
		min-width: 0;
	}
	@container (max-width: 260px) {
		.locked.stoppable .lock-label {
			display: none;
		}
	}
	/* narrow pane (split group, small window): tighter paddings and smaller type instead of wrapping or overlapping */
	@container (max-width: 480px) {
		.input-surface {
			--stop-inset: 4px;
		}
		.wrap {
			padding: 0 16px max(16px, calc(10px + var(--sab))); /* safe bottom spacing on mobile so statusline never clips */
		}
		.bar {
			padding: 4px;
			min-width: 0;
		}
	}
	@container (max-width: 420px) {
		.box {
			--composer-line: 12px;
			--composer-radius: calc(var(--radius-panel) * 1.125); /* 18 at the default 16, a narrow pane's smaller box */
		}
	}
	@container (max-width: 340px) {
		/* Match the 32px end control's center while preserving the 38px attach target. */
		.bar:has(> .tools) { padding-inline-start: 1px; }
		.tools > :global(.iconbtn:first-child) { outline-offset: -2px; }
	}

	/* persistent side panel: the scrollbar thumb shows only while hovered or focused (no layout shift) */
	@media (hover: hover) and (pointer: fine) {
		.extension-widgets {
			scrollbar-color: transparent transparent;
		}
		.extension-widgets:hover,
		.extension-widgets:focus-within {
			scrollbar-color: var(--border-strong) transparent;
		}
		.extension-widgets::-webkit-scrollbar-thumb {
			background: transparent;
		}
		.extension-widgets:hover::-webkit-scrollbar-thumb,
		.extension-widgets:focus-within::-webkit-scrollbar-thumb {
			background: var(--border-strong);
		}
	}
</style>
