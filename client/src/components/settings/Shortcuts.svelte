<script lang="ts">
	import ConfirmButton from "../ui/ConfirmButton.svelte";
	import SearchField from "../ui/SearchField.svelte";
	import SettingRow from "../ui/SettingRow.svelte";
	import Switch from "../ui/Switch.svelte";
	import { msg, t } from "../../lib/i18n";
	import { onDestroy } from "svelte";
	import { app } from "../../lib/store.svelte";
	import { extensions } from "../../lib/extensions/host.svelte";
	import { appConflict } from "../../lib/extensions/shortcuts";
	import { errorText } from "../../lib/api";
	import Icon from "../ui/Icon.svelte";
	import { ACTIONS, DEFAULT_BINDINGS, MAX_KEYS, emptyRecording, isBareCombo, isMac, isNativeTextEditCombo, isTerminalNativeTextEditCombo, fixedActionFor, formatCombo, recordKey, recordingCombo, recordingIsEmpty, recordingLabel, undoRecording, type ActionId } from "../../lib/keys";

	/** `filter` narrows the list by name, hint or key; the Settings search hands it over when a shortcut result is opened. */
	let { filter = $bindable("") }: { filter?: string } = $props();

	let recording = $state<ActionId | null>(null);
	/** The extension shortcut being recorded, with its "<owner>:<id>" key. */
	let recordingExt = $state<{ key: string; owner: string; id: string; label: string } | null>(null);
	let note = $state<{ id: ActionId; text: string; bad?: boolean } | null>(null);
	let extNote = $state<{ key: string; text: string; bad?: boolean } | null>(null);
	/** Keys pressed so far. Nothing is saved until the user confirms with the check button. */
	let rec = $state(emptyRecording());
	const live = $derived(recordingLabel(rec));
	const canConfirm = $derived(rec.keys.length > 0);

	const GROUPS = [
		{ id: "general", title: msg("일반") },
		{ id: "nav", title: msg("대화 이동") },
		{ id: "chat", title: msg("대화") },
		{ id: "model", title: msg("모델 · 추론") },
		{ id: "layout", title: msg("화면 분할") },
		{ id: "pane", title: msg("그룹 안의 창") },
	] as const;

	const label = (id: ActionId) => t(ACTIONS.find((a) => a.id === id)?.label ?? id);
	const q = $derived(filter.trim().toLowerCase());
	/** Both the shown language and the Korean source text match, so either can be searched. */
	const shownCombo = (id: ActionId) => id === "steer" && app.prefs.sendKey === "mod-enter" ? "Mod+Enter" : app.prefs.bindings[id];
	const shown = (a: (typeof ACTIONS)[number]) => {
		const combo = shownCombo(a.id);
		return [t(a.label), a.label, a.hint ? t(a.hint) : "", combo, formatCombo(combo)].join("\n").toLowerCase();
	};
	const matches = (a: (typeof ACTIONS)[number]) => !q || q.split(/\s+/).every((w) => shown(a).includes(w));
	const visible = $derived(ACTIONS.filter(matches));
	/** Shortcuts the running extensions registered. Read-only here; an app shortcut on the same keys wins and is called out. */
	const extra = $derived(
		extensions.shortcutList().filter((x) => !q || q.split(/\s+/).every((w) => [x.label, x.ownerName, x.combo ?? "", formatCombo(x.combo ?? "")].join("\n").toLowerCase().includes(w))),
	);
	const changed = $derived(ACTIONS.some((a) => app.prefs.bindings[a.id] !== a.default) || extensions.shortcutOverrideCount > 0);

	const nativeInputHint = $derived(
		isMac
			? t("입력창에 글자가 있거나 터미널에서 작업할 때 ⌘←/→, ⌥←/→, ⌘⌫ 등 기본 커서·삭제 단축키를 유지합니다. 비어 있는 입력창이나 입력창 밖에서는 지정한 단축키가 동작합니다")
			: t("입력창에 글자가 있거나 터미널에서 작업할 때 Ctrl+←/→, Ctrl+Backspace 등 기본 커서·삭제 단축키를 유지합니다. 비어 있는 입력창이나 입력창 밖에서는 지정한 단축키가 동작합니다"),
	);

	function start(id: ActionId) {
		void extensions.releaseShortcut("recording").catch(() => {}); // a held extension shortcut ends: the keys now belong to this editor
		stopExt();
		recording = id;
		note = null;
		rec = emptyRecording();
		app.prefs.recordingKey = true;
	}

	function stop() {
		recording = null;
		rec = emptyRecording();
		app.prefs.recordingKey = false;
	}

	/** Same editor for an extension shortcut: the user picks the combo there (a hold keeps working on the new one). */
	function startExt(x: { owner: string; id: string; label: string }) {
		void extensions.releaseShortcut("recording").catch(() => {});
		stop();
		recordingExt = { key: `${x.owner}:${x.id}`, ...x };
		extNote = null;
		rec = emptyRecording();
		app.prefs.recordingKey = true;
	}

	function stopExt() {
		recordingExt = null;
		rec = emptyRecording();
		app.prefs.recordingKey = false;
	}

	/** Give an extension shortcut a combo ("" = none). The host refuses what an extension shortcut may not use. */
	function setExt(x: { owner: string; id: string }, combo: string) {
		try {
			const taken = extensions.setShortcutCombo(x.owner, x.id, combo, app.prefs.bindings);
			// the combo was taken from another extension shortcut: say which one gave it up
			const takenBy = taken ? extensions.shortcutList().find(y => `${y.owner}:${y.id}` === taken) : undefined;
			extNote = taken && takenBy ? { key: `${x.owner}:${x.id}`, text: t('"{name}"에서 이 단축키를 가져왔습니다', { name: takenBy.label }) } : null;
		} catch (cause) {
			extNote = { key: `${x.owner}:${x.id}`, text: errorText(cause), bad: true };
		}
	}

	function confirmExt() {
		if (!recordingExt || !canConfirm) return;
		setExt(recordingExt, recordingCombo(rec));
		stopExt();
	}


	function bind(id: ActionId, combo: string) {
		const owner = fixedActionFor(combo);
		if (owner) {
			note = { id, text: t('"{name}"에 고정된 단축키입니다', { name: label(owner) }), bad: true };
			return;
		}
		const taken = app.prefs.setBinding(id, combo);
		note = taken ? { id, text: t('"{name}"에서 이 단축키를 가져왔습니다', { name: label(taken) }) } : null;
	}

	function confirm() {
		if (!recording || !canConfirm) return;
		bind(recording, recordingCombo(rec));
		stop();
	}

	/** Capture phase + stopPropagation so neither the app's shortcuts nor the dialog's Esc see the key. */
	function onKey(e: KeyboardEvent) {
		if (!recording && !recordingExt) return;
		e.preventDefault();
		e.stopPropagation();
		if (e.repeat) return;
		const plain = !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey;
		if (e.key === "Escape" && plain) return stop();
		if (e.key === "Backspace" && plain) {
			// removes the last key; with nothing left it clears the shortcut
			if (recordingIsEmpty(rec)) {
				if (recording) { bind(recording, ""); return stop(); }
				if (recordingExt) { setExt(recordingExt, ""); return stopExt(); }
				return;
			}
			rec = undoRecording(rec);
			note = null;
			extNote = null;
			return;
		}
		const { next, rejected } = recordKey(rec, e);
		if (rejected) {
			const text = t("일반 키는 {n}개까지 함께 누를 수 있습니다", { n: MAX_KEYS });
			if (recording) note = { id: recording, text, bad: true };
			if (recordingExt) extNote = { key: recordingExt.key, text, bad: true };
			return;
		}
		note = null;
		extNote = null;
		rec = next;
	}

	/** Releasing keys does nothing: the shortcut only changes when the check button is pressed. */
	function onKeyUp(e: KeyboardEvent) {
		if (!recording && !recordingExt) return;
		e.preventDefault();
		e.stopPropagation();
	}

	onDestroy(() => (app.prefs.recordingKey = false));
</script>

<svelte:window onkeydowncapture={onKey} onkeyupcapture={onKeyUp} onblur={stop} />

<section>
	<span class="hint">
		<span class="how">{t("키 버튼을 누르고 새 조합을 입력한 뒤 ✓로 저장합니다.")}</span>
		<!-- each key with its meaning is one unit, so a narrow window breaks between the units, never inside one or after a lone "·" -->
		<span class="keys">
			<span class="unit"><kbd>Esc</kbd>{t("취소")}</span>
			<span class="unit"><kbd>Backspace</kbd>{t("한 키 지우기")}</span>
		</span>
	</span>

	<section class="set-group">
		<SettingRow label={t("입력창 기본 편집 단축키 우선")} hint={nativeInputHint}>
			<Switch checked={app.prefs.nativeInputKeys} label={t("입력창 기본 편집 단축키 우선")} onchange={(on) => app.prefs.setNativeInputKeys(on)} />
		</SettingRow>
		<SettingRow label={t("입력 중에도 음성 입력 단축키 사용")} hint={t("입력창이나 터미널에 커서가 있어도 음성 입력 단축키가 동작합니다. 음성 입력을 쓸 수 있을 때는 그 키가 글자로 입력되지 않습니다")}>
			<Switch checked={app.prefs.voiceKeyInInputs} label={t("입력 중에도 음성 입력 단축키 사용")} onchange={(on) => app.prefs.setVoiceKeyInInputs(on)} />
		</SettingRow>
	</section>

	<SearchField label={t("단축키 검색")} bind:value={filter} />
	{#if !visible.length}<span class="hint">{t("검색 결과가 없습니다")}</span>{/if}

	{#each GROUPS.filter((g) => visible.some((x) => x.group === g.id)) as g (g.id)}
	<section class="set-group shortcut">
		<div class="group">{t(g.title)}</div>
		<ul>
		{#each visible.filter((x) => x.group === g.id) as a (a.id)}
			{@const combo = shownCombo(a.id)}
			<li>
				<div class="what">
					<span class="name">{t(a.label)}</span>
					{#if a.hint}<span class="sub">{t(a.hint)}</span>{/if}
					{#if a.id === "voiceInput" && combo && app.prefs.voiceKeyInInputs}<span class="sub">{t("입력창·터미널에서도 동작합니다")}</span>{:else if combo && !a.fixed && isBareCombo(combo)}<span class="sub">{t("입력창에서 글자를 쓰는 중에는 실행되지 않습니다")}</span>{:else if combo && !a.fixed && app.prefs.nativeInputKeys && isTerminalNativeTextEditCombo(combo, isMac)}<span class="sub">{t("입력창에 글자가 있거나 터미널에서 작업할 때는 기본 커서·삭제 단축키가 우선합니다")}</span>{:else if combo && !a.fixed && app.prefs.nativeInputKeys && isNativeTextEditCombo(combo, isMac)}<span class="sub">{t("입력창에 글자가 있을 때는 기본 커서·삭제 단축키가 우선합니다")}</span>{/if}
					{#if note?.id === a.id}<span class="note" class:bad={note.bad}>{note.text}</span>{/if}
				</div>
				{#if a.fixed}
					<span class="key fixed" title={t("고정된 단축키입니다")}>{formatCombo(combo)}</span>
					<span class="slot" aria-hidden="true"></span>
				{:else}
					{#if recording === a.id}
						<span class="key rec" aria-live="polite">{live || t("키를 누르세요…")}</span>
						<button class="step ok tap" disabled={!canConfirm} onclick={confirm} title={t("이 단축키로 저장")} aria-label={t("이 단축키로 저장")}><Icon name="check" /></button>
						<button class="step tap" onclick={stop} title={t("취소")} aria-label={t("취소")}><Icon name="x" /></button>
					{:else}
						<button class="key" class:none={!combo} onclick={() => start(a.id)}>
							{#if combo}{formatCombo(combo)}{:else}{t("없음")}{/if}
						</button>
						<button class="reset tap" disabled={!combo} onclick={() => bind(a.id, "")} title={t("단축키 없애기")} aria-label={t("{name} 단축키 없애기", { name: t(a.label) })}><Icon name="x" /></button>
						<button class="reset tap" disabled={combo === DEFAULT_BINDINGS[a.id]} onclick={() => app.prefs.resetBindings(a.id)} title={t("기본값으로")} aria-label={t("{name} 기본값으로", { name: t(a.label) })}><Icon name="undo" /></button>
					{/if}
				{/if}
			</li>
		{/each}
	</ul>
	</section>
	{/each}

	{#if extra.length}
	<section class="set-group shortcut">
		<div class="group">{t("확장")}</div>
		<ul>
		{#each extra as x (x.owner + ":" + x.id)}
			{@const taken = x.combo ? appConflict(x.combo, app.prefs.bindings) : undefined}
			<li>
				<div class="what">
					<span class="name">{x.label}</span>
					<span class="sub">{x.ownerName}{#if x.hold} · {t("누르고 있는 동안 동작")}{/if}</span>
					{#if x.combo && app.prefs.nativeInputKeys && isNativeTextEditCombo(x.combo, isMac)}<span class="sub">{t("입력창에 글자가 있을 때는 기본 커서·삭제 단축키가 우선합니다")}</span>{/if}
					{#if taken}<span class="note bad">{t('앱 단축키 "{name}"이(가) 우선이라 이 확장 단축키는 동작하지 않습니다', { name: label(taken) })}</span>{/if}
					{#if extNote?.key === x.owner + ":" + x.id}<span class="note" class:bad={extNote.bad}>{extNote.text}</span>{/if}
				</div>
				{#if recordingExt?.key === x.owner + ":" + x.id}
					<span class="key rec" aria-live="polite">{live || t("키를 누르세요…")}</span>
					<button class="step ok tap" disabled={!canConfirm} onclick={confirmExt} title={t("이 단축키로 저장")} aria-label={t("이 단축키로 저장")}><Icon name="check" /></button>
					<button class="step tap" onclick={stopExt} title={t("취소")} aria-label={t("취소")}><Icon name="x" /></button>
				{:else}
					<button class="key" class:none={!x.combo} onclick={() => startExt(x)}>
						{#if x.combo}{formatCombo(x.combo)}{:else}{t("없음")}{/if}
					</button>
					<button class="reset tap" disabled={!x.combo} onclick={() => setExt(x, "")} title={t("단축키 없애기")} aria-label={t("{name} 단축키 없애기", { name: x.label })}><Icon name="x" /></button>
					<button class="reset tap" disabled={!x.override} onclick={() => extensions.resetShortcutCombo(x.owner, x.id)} title={t("기본값으로")} aria-label={t("{name} 기본값으로", { name: x.label })}><Icon name="undo" /></button>
				{/if}
			</li>
		{/each}
		</ul>
	</section>
	{/if}

	<div class="foot">
		<ConfirmButton size="sm" confirmLabel={t("정말 초기화")} disabled={!changed} onconfirm={() => { app.prefs.resetBindings(); extensions.resetShortcutCombos(); }}>{t("모두 기본값으로")}</ConfirmButton>
	</div>
</section>

<style>
	section {
		display: flex;
		flex-direction: column;
		gap: 12px;
	}
	.shortcut {
		gap: 8px;
	}
	.group {
		font-size: var(--fs-sm);
		font-weight: 600;
		line-height: 20px;
	}
	.hint {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 4px 12px;
		line-height: 20px; /* an even line box: the key caps no longer stretch a line taller than the text next to it */
	}
	.keys {
		display: flex;
		flex-wrap: wrap;
		gap: 4px 12px;
	}
	.unit {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		white-space: nowrap;
	}
	ul {
		list-style: none;
		margin: 4px 0 0;
		padding: 0;
		display: flex;
		flex-direction: column;
	}
	li {
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 8px 0;
		border-top: 1px solid var(--border);
	}
	li:first-child {
		border-top: 0;
	}
	.what {
		flex: 1;
		min-width: 0;
		display: flex;
		flex-direction: column;
		gap: 4px;
	}
	/* whole-pixel lines: the body's 1.55 left every shortcut row on a fractional height */
	.name {
		font-size: var(--fs-md);
		line-height: 20px;
	}
	.sub {
		font-size: var(--fs-xs);
		line-height: 16px;
		color: var(--text-faint);
	}
	.note {
		font-size: var(--fs-xs);
		line-height: 16px;
		color: var(--text-dim);
	}
	.note.bad {
		color: var(--danger);
	}
	.key {
		min-width: 120px; /* fits "Ctrl+Shift+N" (110px at 108 pushed its left edge 2px off the other keys) */
		height: var(--control-h-sm);
		padding: 0 12px;
		border: 1px solid var(--border-strong);
		border-radius: var(--radius-control);
		font-family: var(--mono);
		font-size: var(--fs-xs);
		color: var(--text);
		background: var(--bg-elev, transparent);
		white-space: nowrap;
	}
	@media (hover: hover) {
		.key:hover {
			background: var(--bg-hover);
		}
	}
	.key.fixed {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		color: var(--text-dim);
		background: transparent;
		border-style: dashed;
		cursor: default;
	}
	/* stands in for the two 32px reset buttons and the 8px gap between them, so a fixed key (F2) lines up with the others */
	.slot {
		flex: none;
		width: 72px; /* 32 + 8 + 32 */
	}
	.key.none {
		color: var(--text-faint);
	}
	.key.rec {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		border-color: var(--text);
		background: var(--bg-active);
		color: var(--text);
	}
	/* confirm / cancel while recording; together they take the width of the ↺ button plus a little */
	.step {
		flex: none;
		display: grid;
		place-items: center;
		width: 32px;
		height: 32px;
		border-radius: 50%;
		color: var(--text-dim);
	}
	@media (hover: hover) {
		.step:hover:not(:disabled) {
			background: var(--bg-hover);
			color: var(--text);
		}
	}
	.step.ok:not(:disabled) {
		color: var(--ok);
	}
	.step:disabled {
		color: var(--disabled-fg);
	}
	.step :global(svg) {
		width: 16px;
		height: 16px;
		stroke-width: 2.2;
	}
	.reset {
		display: grid;
		place-items: center;
		width: 32px;
		height: 32px;
		flex: none;
		border-radius: 50%;
		color: var(--text-dim);
	}
	.reset :global(svg) {
		width: 16px;
		height: 16px;
		stroke-width: 2.2;
	}
	@media (hover: hover) {
		.reset:hover:not(:disabled) {
			background: var(--bg-hover);
			color: var(--text);
		}
	}
	.reset:disabled {
		color: var(--disabled-fg);
	}
	.foot {
		display: flex;
		justify-content: flex-end;
		margin-top: 4px;
	}
	/* phones: the description gets the full width and the key controls sit on their own line under it */
	@media (max-width: 640px) {
		li {
			flex-wrap: wrap;
			row-gap: 8px;
		}
		.what {
			flex-basis: 100%;
		}
		.key {
			flex: 1;
		}
	}
	/* touch: the 44px hit box fills the 8px gap edge to edge (height stays 44px) without covering a neighbour */
	@media (pointer: coarse) {
		.step.tap::after,
		.reset.tap::after {
			width: calc(100% + 8px);
		}
	}
</style>
