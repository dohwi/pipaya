<script lang="ts">
	import SettingGroup from "../settings/SettingGroup.svelte";
	import ConfirmButton from "../ui/ConfirmButton.svelte";
	import { t } from "../../lib/i18n";
	import { app } from "../../lib/store.svelte";
	import { DEFAULT_TERMINAL, DEFAULT_TERMINAL_FONT, TERMINAL_LIMITS } from "../../lib/terminal-prefs";
	import Switch from "../ui/Switch.svelte";
	import Select from "../ui/Select.svelte";
	import SettingRow from "../ui/SettingRow.svelte";
	import NumberField from "../ui/NumberField.svelte";

	const p = $derived(app.prefs.terminal);
	const changed = $derived(JSON.stringify(p) !== JSON.stringify(DEFAULT_TERMINAL));
	const L = TERMINAL_LIMITS;
	const quote = (name: string) => (/^[\w-]+$/.test(name) ? name : `"${name}"`);
	/** The value is a whole font-family list; each preset is one such list, the first being the default. */
	const presets = [
		{ value: DEFAULT_TERMINAL_FONT, label: "Maple Mono NGS NF" },
		...["Maple Mono", "JetBrains Mono", "Fira Code", "D2Coding", "Cascadia Code", "Menlo", "Consolas", "monospace"].map((f) => ({ value: quote(f), label: f })),
	];
	const numeric = (key: "fontSize" | "lineHeight" | "scrollback") => (e: Event) =>
		app.prefs.setTerminal({ [key]: +(e.currentTarget as HTMLInputElement).value });
</script>

<SettingGroup label={t("터미널")} value={changed ? t("변경됨") : undefined}>
<div class="fields">
<SettingRow label={t("글꼴")} for="terminal-font">
	<Select
		id="terminal-font"
		editable
		mono
		size="sm"
		width="min(320px, calc(100% - 6em))"
		label={t("터미널 글꼴")}
		placeholder={t("설치된 글꼴 이름")}
		value={p.fontFamily}
		onchange={(fontFamily) => app.prefs.setTerminal({ fontFamily })}
		options={presets}
	/>
</SettingRow>
<SettingRow label={t("글자 크기")} for="terminal-size">
	<NumberField id="terminal-size" min={L.fontSize.min} max={L.fontSize.max} step={1} value={p.fontSize} ariaLabel={t("터미널 글자 크기")} onchange={numeric("fontSize")} />
</SettingRow>
<SettingRow label={t("줄 높이")} for="terminal-line">
	<NumberField id="terminal-line" min={L.lineHeight.min} max={L.lineHeight.max} step={0.05} value={p.lineHeight} ariaLabel={t("터미널 줄 높이")} onchange={numeric("lineHeight")} />
</SettingRow>
<SettingRow label={t("스크롤백 줄 수")} for="terminal-scroll">
	<NumberField id="terminal-scroll" min={L.scrollback.min} max={L.scrollback.max} step={500} value={p.scrollback} ariaLabel={t("터미널 스크롤백 줄 수")} onchange={numeric("scrollback")} />
</SettingRow>
<SettingRow label={t("커서 깜빡임")}>
	<Switch checked={p.cursorBlink} label={t("커서 깜빡임")} onchange={(on) => app.prefs.setTerminal({ cursorBlink: on })} />
</SettingRow>
<SettingRow label={t("앱 단축키 우선")} hint={t("터미널 안에서도 앱 단축키가 셸보다 먼저 동작합니다. 입력창 기본 편집 단축키 우선이 켜져 있으면 커서·삭제 키는 셸로 전달됩니다")}>
	<Switch checked={p.appKeysFirst} label={t("앱 단축키 우선")} onchange={(on) => app.prefs.setTerminal({ appKeysFirst: on })} />
</SettingRow>

{#if changed}
	<ConfirmButton size="sm" confirmLabel={t("정말 초기화")} onconfirm={() => app.prefs.resetTerminal()}>{t("기본값으로")}</ConfirmButton>
{/if}
</div>
</SettingGroup>

<style>
	.fields { display: flex; flex-direction: column; gap: 12px; }
	.fields > :global(.btn) { align-self: flex-end; }
	/* The three scalar values share a column. Keep the native numeric semantics and arrow keys. */
	.fields :global(.numfield) {
		text-align: center;
		appearance: textfield;
	}
	.fields :global(.numfield::-webkit-inner-spin-button),
	.fields :global(.numfield::-webkit-outer-spin-button) { appearance: none; margin: 0; }
	@media (max-width: 640px), (pointer: coarse) {
		.fields :global(.edit input) { font-size: var(--fs-lg); }
	}
</style>
