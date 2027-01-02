<script lang="ts">
	import Button from "../ui/Button.svelte";
	import Segmented from "../ui/Segmented.svelte";
	import { download } from "../../lib/download";
	import { profile, usage } from "../../lib/shortcut-tools";
	import { read, write } from "../../lib/persist";
	import { canonCombo } from "../../lib/keys";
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
	import { ACTIONS, shownBinding, DEFAULT_BINDINGS, MAX_KEYS, emptyRecording, isBareCombo, isMac, isNativeTextEditCombo, isTerminalNativeTextEditCombo, fixedActionFor, formatCombo, recordKey, recordingCombo, recordingIsEmpty, recordingLabel, undoRecording, type ActionId } from "../../lib/keys";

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
	const shownCombo = (id: ActionId) => shownBinding(id, app.prefs.bindings, app.prefs.sendKey);
	const shown = (a: (typeof ACTIONS)[number]) => {
		const combo = shownCombo(a.id);
		return [t(a.label), a.label, a.hint ? t(a.hint) : "", combo, formatCombo(combo)].join("\n").toLowerCase();
	};
	let view = $state<"all" | "changed" | "empty" | "used">("all");
	let searching = $state(false);
	let conflict = $state<HTMLDivElement>();
	$effect(() => {
		if (pending) conflict?.scrollIntoView({block:"nearest"});
	});
	let undo = $state.raw<Record<string,string> | null>(null);
	let pending = $state.raw<{description:string; apply: () => void; swap?: () => void} | null>(null);
	const stats = usage();
	const scope = (id: ActionId) => {
		if (id === "queueMessage" || id === "stop") return t("작업 중");
		if (["steer", "scheduleMessage", "editLastPrompt"].includes(id)) return t("입력창");
		if (ACTIONS.find(a => a.id === id)?.group === "pane") return t("분할 화면");
		if (ACTIONS.find(a => a.id === id)?.group === "chat") return t("대화");
		return t("전역");
	};
	function change(fn: () => void) {
		undo = app.prefs.changedBindings();
		pending = null;
		fn();
	}
	function resetGroup(group: string) {
		const next = {...app.prefs.bindings};
		const outside = new Set(ACTIONS.filter(a => a.group !== group).map(a => canonCombo(next[a.id])));
		for (const a of ACTIONS) if (a.group === group && !a.fixed) next[a.id] = outside.has(canonCombo(a.default)) ? "" : a.default;
		change(() => app.prefs.replaceBindings(next));
	}
	const snapshot = () => Object.fromEntries(ACTIONS.filter(a => !a.fixed).map(a => [a.id, app.prefs.bindings[a.id]]));
	const presetKey = "pipaya.shortcutPresets";
	let presets = $state.raw(read<{name:string; keys:Record<string,string>}[]>(presetKey, []));
	let presetName = $state("");
	let picker: HTMLInputElement;
	function savePreset() {
		const name = presetName.trim();
		if (!name || presets.some(p => p.name === name)) return;
		presets = [...presets, {name, keys:snapshot()}];
		write(presetKey, presets);
		presetName = "";
	}
	function load(value:unknown) {
		const keys = profile(value, app.prefs.sendKey === "mod-enter");
		if (!keys) return void app.toast(t("유효하지 않거나 충돌하는 단축키입니다"), "error");
		pending = {description:t("앱 단축키를 교체할까요?"), apply: () => change(() => app.prefs.replaceBindings(keys))};
	}
	async function importFile() {
		const file = picker.files?.[0];
		picker.value = "";
		if (!file) return;
		try { load(file.size <= 32768 ? JSON.parse(await file.text()) : null); }
		catch { load(null); }
	}
	function fits(changed: boolean, combo: string, used = false) {
		return view === "all" || (view === "changed" && changed) || (view === "empty" && !combo) || (view === "used" && used);
	}
	const matches = (a: (typeof ACTIONS)[number]) => !q || q.split(/\s+/).every((w) => shown(a).includes(w));
	const visible = $derived(ACTIONS.filter(a => matches(a) && fits(app.prefs.bindings[a.id] !== a.default, shownCombo(a.id), !!stats[a.id])));
	/** Shortcuts the running extensions registered. Read-only here; an app shortcut on the same keys wins and is called out. */
	const extra = $derived(
		extensions.shortcutList().filter(x => fits(!!x.override, x.combo ?? "")).filter((x) => !q || q.split(/\s+/).every((w) => [x.label, x.ownerName, x.combo ?? "", formatCombo(x.combo ?? "")].join("\n").toLowerCase().includes(w))),
	);
	const changed = $derived(ACTIONS.some((a) => app.prefs.bindings[a.id] !== a.default) || extensions.shortcutOverrideCount > 0);

	const nativeInputHint = $derived(
		isMac
			? t("입력창에 글자가 있거나 터미널에서 작업할 때 ⌘←/→, ⌥←/→, ⌘⌫ 등 기본 커서·삭제 단축키를 유지합니다. 비어 있는 입력창이나 입력창 밖에서는 지정한 단축키가 동작합니다")
			: t("입력창에 글자가 있거나 터미널에서 작업할 때 Ctrl+←/→, Ctrl+Backspace 등 기본 커서·삭제 단축키를 유지합니다. 비어 있는 입력창이나 입력창 밖에서는 지정한 단축키가 동작합니다"),
	);

	function start(id: ActionId) {
		void extensions.releaseShortcut("recording").catch(() => {}); // a held extension shortcut ends: the keys now belong to this editor
		stop();
		recording = id;
		note = null;
		rec = emptyRecording();
		app.prefs.recordingKey = true;
	}

	function stop() {
		searching = false;
		recordingExt = null;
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
	function setExt(x: { owner: string; id: string }, combo: string, confirmed = false) {
		const other = combo && extensions.shortcutList().find(y => y.owner !== x.owner && y.combo === combo);
		if (combo === "Mod+Enter" && app.prefs.sendKey === "mod-enter") return void app.toast(t("전송 키와 충돌합니다"), "error");
		if (other && !confirmed) {
			pending = {description:t('"{name}"에서 이 단축키를 가져올까요?', {name:other.label}), apply: () => { pending = null; setExt(x, combo, true); }};
			return;
		}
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
		const owner = combo === "Mod+Enter" && app.prefs.sendKey === "mod-enter" ? "steer" : fixedActionFor(combo);
		if (owner) {
			note = { id, text: t('"{name}"에 고정된 단축키입니다', { name: label(owner) }), bad: true };
			return;
		}
		const previous = app.prefs.bindings[id];
		const other = ACTIONS.find(a => a.id !== id && combo && canonCombo(shownCombo(a.id)) === canonCombo(combo));
		const ext = combo && extensions.shortcutList().find(x => x.combo === combo);
		const apply = () => change(() => app.prefs.setBinding(id, combo));
		if (other || ext) {
			pending = {
				description:t('"{name}"에서 이 단축키를 가져올까요?', {name:other ? label(other.id) : ext ? ext.label : ""}), apply,
				swap: other && previous ? () => change(() => app.prefs.replaceBindings({...app.prefs.bindings, [other.id]:previous, [id]:combo})) : undefined,
			};
		} else apply();
	}

	function confirm() {
		if (!recording || !canConfirm) return;
		bind(recording, recordingCombo(rec));
		stop();
	}

	/** Capture phase + stopPropagation so neither the app's shortcuts nor the dialog's Esc see the key. */
	function onKey(e: KeyboardEvent) {
		if (!searching && !recording && !recordingExt) return;
		e.preventDefault();
		e.stopPropagation();
		if (e.repeat) return;
		const plain = !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey;
		if (e.key === "Escape" && plain) { if (searching) filter = ""; return stop(); }
		if (searching) {
			rec = recordKey(rec, e).next;
			filter = formatCombo(recordingCombo(rec));
			return;
		}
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
		if (!searching && !recording && !recordingExt) return;
		e.preventDefault();
		e.stopPropagation();
		if (searching && rec.keys.length && !ACTIONS.some(a => shownCombo(a.id).startsWith(recordingCombo(rec) + "+"))) stop();
	}

	onDestroy(() => (app.prefs.recordingKey = false));
</script>

<svelte:window onkeydowncapture={onKey} onkeyupcapture={onKeyUp} onblur={stop} />

<section class="bindings">
	<div class="tools">
		<SearchField label={t("단축키 검색")} bind:value={filter} />
		<Button size="sm" onclick={() => { stop(); searching = true; view = "all"; app.prefs.recordingKey = true; }}>{searching ? t("키를 누르세요…") : t("키로 찾기")}</Button>
		{#if undo}<Button size="sm" onclick={() => { if (undo) app.prefs.replaceBindings(undo); undo = null; }}>{t("실행 취소")}</Button>{/if}
	</div>
	<Segmented label={t("단축키")} value={view} options={[{id:"all",label:t("전체")},{id:"changed",label:t("변경됨")},{id:"empty",label:t("미지정")},{id:"used",label:t("사용 기록")}]} onchange={id => view = id} />

	<section class="set-group">
		<SettingRow label={t("입력창 기본 편집 단축키 우선")} hint={nativeInputHint}>
			<Switch checked={app.prefs.nativeInputKeys} label={t("입력창 기본 편집 단축키 우선")} onchange={(on) => app.prefs.setNativeInputKeys(on)} />
		</SettingRow>
		<SettingRow label={t("입력 중에도 음성 입력 단축키 사용")} hint={t("입력창이나 터미널에 커서가 있어도 음성 입력 단축키가 동작합니다. 음성 입력을 쓸 수 있을 때는 그 키가 글자로 입력되지 않습니다")}>
			<Switch checked={app.prefs.voiceKeyInInputs} label={t("입력 중에도 음성 입력 단축키 사용")} onchange={(on) => app.prefs.setVoiceKeyInInputs(on)} />
		</SettingRow>
	</section>

	<span class="hint">
		<span class="how">{t("키 버튼을 누르고 새 조합을 입력한 뒤 ✓로 저장합니다.")}</span>
		<!-- each key with its meaning is one unit, so a narrow window breaks between the units, never inside one or after a lone "·" -->
		<span class="keys">
			<span class="unit"><kbd>Esc</kbd>{t("취소")}</span>
			<span class="unit"><kbd>Backspace</kbd>{t("한 키 지우기")}</span>
		</span>
	</span>

	{#if pending}
		<div bind:this={conflict} class="set-group tools conflict" role="alert">
			<span>{pending.description}</span>
			<div class="tools choices"><Button size="sm" onclick={() => pending = null}>{t("취소")}</Button>
			{#if pending.swap}<Button size="sm" onclick={pending.swap}>{t("서로 교환")}</Button>{/if}
			<Button size="sm" variant="primary" onclick={pending.apply}>{t("적용")}</Button></div>
		</div>
	{/if}
	{#if !visible.length && !extra.length}<span class="hint">{t("검색 결과가 없습니다")}</span>{/if}

	{#each GROUPS.filter((g) => visible.some((x) => x.group === g.id)) as g (g.id)}
	<section class="set-group shortcut">
		<div class="tools"><span class="group">{t(g.title)}</span>
		{#if ACTIONS.some(a => a.group === g.id && app.prefs.bindings[a.id] !== a.default)}<ConfirmButton size="sm" confirmLabel={t("정말 초기화")} onconfirm={() => resetGroup(g.id)}>{t("그룹 초기화")}</ConfirmButton>{/if}</div>
		<ul>
		{#each visible.filter((x) => x.group === g.id) as a (a.id)}
			{@const combo = shownCombo(a.id)}
			<li>
				<div class="what">
					<span class="name">{t(a.label)} · <span class="sub">{scope(a.id)}</span></span>
					{#if view === "used" && stats[a.id]}<span class="sub">{stats[a.id]?.count} · {new Date(stats[a.id]!.time).toLocaleString()}</span>{/if}
					{#if /^Mod\+(Shift\+)?(Tab|[0-9]|L|W|T|N|P|Q|R|C|S)$/.test(combo)}<span class="sub">{t("브라우저나 운영체제가 먼저 사용할 수 있습니다")}</span>{/if}
					{#if a.id === "voiceInput" && combo === "Backquote" && app.prefs.voiceKeyInInputs}<Button size="sm" onclick={() => bind(a.id,"Mod+Backquote")}>{formatCombo("Mod+Backquote")}</Button>{/if}
					{#if a.hint}<span class="sub">{t(a.hint)}</span>{/if}
					{#if a.id === "voiceInput" && combo && app.prefs.voiceKeyInInputs}<span class="sub">{t("입력창·터미널에서도 동작합니다")}</span>{:else if combo && !a.fixed && isBareCombo(combo)}<span class="sub">{t("입력창에서 글자를 쓰는 중에는 실행되지 않습니다")}</span>{:else if combo && !a.fixed && app.prefs.nativeInputKeys && isTerminalNativeTextEditCombo(combo, isMac)}<span class="sub">{t("입력창에 글자가 있거나 터미널에서 작업할 때는 기본 커서·삭제 단축키가 우선합니다")}</span>{:else if combo && !a.fixed && app.prefs.nativeInputKeys && isNativeTextEditCombo(combo, isMac)}<span class="sub">{t("입력창에 글자가 있을 때는 기본 커서·삭제 단축키가 우선합니다")}</span>{/if}
					{#if note?.id === a.id}<span class="note" class:bad={note.bad}>{note.text}</span>{/if}
				</div>
				{#if a.fixed}
					<span class="key fixed" data-tip={t("고정된 단축키입니다")}>{formatCombo(combo)}</span>
					<span class="slot" aria-hidden="true"></span>
				{:else}
					{#if recording === a.id}
						<span class="key rec" aria-live="polite">{live || t("키를 누르세요…")}</span>
						<button class="step ok tap" disabled={!canConfirm} onclick={confirm} data-tip={t("이 단축키로 저장")} aria-label={t("이 단축키로 저장")}><Icon name="check" /></button>
						<button class="step tap" onclick={stop} data-tip={t("취소")} aria-label={t("취소")}><Icon name="x" /></button>
					{:else}
						<button class="key" class:none={!combo} onclick={() => start(a.id)}>
							{#if combo}{formatCombo(combo)}{:else}{t("없음")}{/if}
						</button>
						<button class="reset tap" disabled={!combo} onclick={() => bind(a.id, "")} data-tip={t("단축키 없애기")} aria-label={t("{name} 단축키 없애기", { name: t(a.label) })}><Icon name="x" /></button>
						<button class="reset tap" disabled={combo === DEFAULT_BINDINGS[a.id]} onclick={() => bind(a.id, a.default)} data-tip={t("기본값으로")} aria-label={t("{name} 기본값으로", { name: t(a.label) })}><Icon name="undo" /></button>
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
					<button class="step ok tap" disabled={!canConfirm} onclick={confirmExt} data-tip={t("이 단축키로 저장")} aria-label={t("이 단축키로 저장")}><Icon name="check" /></button>
					<button class="step tap" onclick={stopExt} data-tip={t("취소")} aria-label={t("취소")}><Icon name="x" /></button>
				{:else}
					<button class="key" class:none={!x.combo} onclick={() => startExt(x)}>
						{#if x.combo}{formatCombo(x.combo)}{:else}{t("없음")}{/if}
					</button>
					<button class="reset tap" disabled={!x.combo} onclick={() => setExt(x, "")} data-tip={t("단축키 없애기")} aria-label={t("{name} 단축키 없애기", { name: x.label })}><Icon name="x" /></button>
					<button class="reset tap" disabled={!x.override} onclick={() => extensions.resetShortcutCombo(x.owner, x.id)} data-tip={t("기본값으로")} aria-label={t("{name} 기본값으로", { name: x.label })}><Icon name="undo" /></button>
				{/if}
			</li>
		{/each}
		</ul>
	</section>
	{/if}

	<details class="set-group presets">
		<summary class="group">{t("앱 단축키 프리셋")}<Icon name="chevron-right" /></summary>
		<div class="tools">
			<SearchField label={t("프리셋 이름")} maxlength={48} bind:value={presetName} />
			<Button size="sm" disabled={!presetName.trim() || presets.some(p => p.name === presetName.trim())} onclick={savePreset}>{t("저장")}</Button>
			<div class="tools choices">
				<Button size="sm" onclick={() => download(snapshot(), "pipaya-shortcuts.json", true)}>{t("내보내기")}</Button>
				<input hidden type="file" accept=".json" bind:this={picker} onchange={importFile} />
				<Button size="sm" onclick={() => picker.click()}>{t("가져오기")}</Button>
			</div>
		</div>
		{#each presets as p}<div class="tools"><Button size="sm" onclick={() => load(p.keys)}>{p.name}</Button>
			<ConfirmButton size="sm" confirmLabel={t("정말 삭제")} onconfirm={() => { presets = presets.filter(x => x !== p); write(presetKey,presets); }}>{t("삭제")}</ConfirmButton></div>{/each}
	</details>
	<div class="foot">
		<ConfirmButton size="sm" confirmLabel={t("정말 초기화")} disabled={!changed} onconfirm={() => { change(() => app.prefs.resetBindings()); extensions.resetShortcutCombos(); }}>{t("모두 기본값으로")}</ConfirmButton>
	</div>
</section>

<style>
	.tools { display:flex; align-items:center; flex-wrap:wrap; gap:8px; }
	.tools .group { flex:1; }
	.tools :global(.searchfield) { flex:1 1 120px; }
	.choices { margin-left:auto; }
	.conflict { position:sticky; top:0; z-index:1; scroll-margin-top:8px; }
	.presets {
		padding: 0;
	}
	.presets[open] {
		padding-bottom: var(--dlg-gap);
	}
	summary {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 8px;
		min-height: 44px;
		padding: 8px var(--dlg-gap);
		border-radius: inherit;
		cursor: pointer;
	}
	summary::-webkit-details-marker { display: none; }
	summary :global(svg) {
		width: 14px;
		height: 14px;
		color: var(--text-dim);
	}
	.presets[open] summary :global(svg) { transform: rotate(90deg); }
	@media (hover: hover) {
		summary:hover { background: var(--bg-hover); }
	}
	summary:active { background: var(--bg-press); }
	.presets > .tools {
		margin: 8px var(--dlg-gap) 0;
	}
	.presets > summary + .tools {
		margin-top: 0;
		border-top: 1px solid var(--border);
		padding-top: 12px;
	}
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
	/* Align the last 16px glyph with the divider, keeping both 32px targets and fixed keys on the same grid. */
	li > :is(.reset, .step, .slot):last-child { margin-right: -8px; }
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
	.bindings { container: bindings / inline-size; }
	/* A long translation may borrow space from a short neighbour. At the smallest widths use two rows. */
	.bindings > :global(.seg.full) {
		display: flex;
		flex-wrap: wrap;
	}
	.bindings > :global(.seg.full > button) {
		flex: 1 0 0;
		min-width: min-content;
		padding-inline: 8px;
	}
	@container bindings (max-width: 320px) {
		.bindings > :global(.seg.full > button) { padding-inline: 4px; }
	}
	@container bindings (max-width: 260px) {
		.bindings > :global(.seg.full > button) {
			flex-basis: 50%;
			min-width: 0;
			white-space: normal;
			overflow-wrap: anywhere;
			min-height: var(--control-h-sm);
			height: auto;
			padding-block: 4px;
		}
	}
	@container bindings (max-width: 184px) {
		.bindings > :global(.seg.full > button) { flex-basis: 100%; }
	}
	/* Let the content decide: the settings column may be narrow even on a tablet. */
	@container bindings (max-width: 460px) {
		li {
			flex-wrap: wrap;
			row-gap: 8px;
		}
		.what {
			flex-basis: 100%;
			overflow-wrap: anywhere;
		}
		.key {
			flex: 1;
			min-width: 0;
			height: auto;
			min-height: var(--control-h-sm);
			white-space: normal;
			overflow-wrap: anywhere;
			padding-inline: 4px;
		}
	}
	@container bindings (max-width: 212px) {
		.key { flex-basis: 100%; }
		.slot { display: none; }
		li { justify-content: flex-end; }
	}
	/* touch: the 44px hit box fills the 8px gap edge to edge (height stays 44px) without covering a neighbour */
	@media (pointer: coarse) {
		.key { min-height: 44px; }
		.step.tap::after,
		.reset.tap::after {
			width: calc(100% + 8px);
		}
	}
</style>
