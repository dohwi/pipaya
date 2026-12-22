<script lang="ts">
	import { PORTABLE_KEYS, type PortableKey } from "@shared/portable-prefs";
	import type { DeviceSection } from "../../lib/settings-search";
	import { app, type ThemePref } from "../../lib/store.svelte";
	import { extensions } from "../../lib/extensions/host.svelte";
	import { ownPageUis } from "../../lib/extensions/own-ui.svelte";
	import { formatCombo, isMac } from "../../lib/keys";
	import { getLangPref, languageName, languages, msg, setLangPref, systemLang, t } from "../../lib/i18n";
	import type { ReducedMotionPref, RunningEnterMode, SendKeyMode, SessionOpenMode } from "../../lib/ux-prefs";
	import Icon from "../ui/Icon.svelte";
	import Button from "../ui/Button.svelte";
	import Select from "../ui/Select.svelte";
	import RangeField from "../ui/RangeField.svelte";
	import Segmented from "../ui/Segmented.svelte";
	import SettingRow from "../ui/SettingRow.svelte";
	import Switch from "../ui/Switch.svelte";
	import NotificationSettings from "./NotificationSettings.svelte";
	import FooterSettings from "./FooterSettings.svelte";
	import LimitSettings from "./LimitSettings.svelte";
	import TerminalSettings from "../terminal/TerminalSettings.svelte";
	import UpdateSettings from "./UpdateSettings.svelte";
	import VoiceDuckSettings from "./VoiceDuckSettings.svelte";
	import {
		isTouchOnlyDevice,
		readSettingsDeviceCaps,
		showDesktopSendKeys,
		showMentionHover,
		showTouchHoldToQueue,
		showVoiceDucking,
		type SettingsDeviceCaps,
	} from "../../lib/settings-device";

	/** The app-wide basics on this device: language, theme, zoom, notification sound, then the notification, voice, terminal and update blocks. */
	let { device = readSettingsDeviceCaps(), section }: { device?: SettingsDeviceCaps; section: DeviceSection } = $props();
	const touch = $derived(isTouchOnlyDevice(device));
	const canHover = $derived(showMentionHover(device));
	const desktopSend = $derived(showDesktopSendKeys(device));
	const touchHold = $derived(showTouchHoldToQueue(device));
	const canVoiceDuck = $derived(showVoiceDucking(device));
	const themes: { id: ThemePref; label: string; icon: "monitor" | "sun" | "moon" }[] = [
		{ id: "light", label: msg("라이트"), icon: "sun" },
		{ id: "system", label: msg("시스템"), icon: "monitor" },
		{ id: "dark", label: msg("다크"), icon: "moon" },
	];
	/** Language names stay in their own language so they can be found from any other. */
	const workKey = $derived(formatCombo(app.prefs.bindings.toggleWorkExpand));
	const workHint = $derived(
		!touch && workKey
			? t("답변 속 도구 호출을 한 줄 요약 대신 모두 펼쳐 보여 줍니다. 단축키 {key}", { key: workKey })
			: t("답변 속 도구 호출을 한 줄 요약 대신 모두 펼쳐 보여 줍니다"),
	);
	const langOptions = $derived([{ tag: "system", name: t("시스템") }, ...languages()]);
	const mod = isMac ? "⌘" : "Ctrl";
	const modEnterLabel = formatCombo("Mod+Enter");
	const sessionOpenOptions = $derived<{ id: SessionOpenMode; label: string }[]>([
		{ id: "peek", label: t("미리 보기") },
		{ id: "open", label: t("바로 이동") },
	]);
	const reducedMotionOptions = $derived<{ id: ReducedMotionPref; label: string }[]>([
		{ id: "system", label: t("시스템") },
		{ id: "on", label: t("항상") },
	]);
	const sendKeyOptions = $derived<{ id: SendKeyMode; label: string }[]>([
		{ id: "enter", label: "Enter" },
		{ id: "mod-enter", label: modEnterLabel },
	]);
	const runningEnterOptions = $derived<{ id: RunningEnterMode; label: string }[]>([
		{ id: "steer", label: t("끼워 넣기") },
		{ id: "queue", label: t("대기열") },
	]);
	const queueComboLabel = $derived(formatCombo(app.prefs.bindings.queueMessage ?? ""));
	const runningEnterHint = $derived.by(() => {
		const primary = app.prefs.sendKey === "mod-enter" ? modEnterLabel : "Enter";
		return queueComboLabel
			? t("작업 중 {key}를 눌렀을 때의 기본 동작입니다. 반대 동작은 {alt}(으)로 실행합니다", { key: primary, alt: queueComboLabel })
			: t("작업 중 {key}를 눌렀을 때의 기본 동작입니다", { key: primary });
	});

	const groupLabels: Record<PortableKey, string> = {
		prefShortcuts: msg("단축키 (음성 입력 키 포함)"),
		prefVoice: msg("입력 중 음성 키와 미디어 음량 조절"),
		prefDisplay: msg("화면, 언어 및 푸터"),
		prefSound: msg("알림음 및 한도 알림"),
		prefInput: msg("입력 및 클릭 동작"),
	};

	function setTrustUpdates(on: boolean) {
		extensions.setTrustUpdates(on);
		if (on) void ownPageUis.acceptChanged();
		app.toast(on ? t("화면 확장 업데이트 시 켜 둔 상태를 유지합니다.") : t("화면 확장이 업데이트될 때 다시 승인을 받습니다."), "ok");
	}

	let safeModeBusy = $state(false);
	function setSafeMode(on: boolean) {
		if (safeModeBusy || on === extensions.safeMode) return;
		safeModeBusy = true;
		try {
			extensions.setSafeMode(on);
			if (on) ownPageUis.stopAll();
			app.toast(on ? t("모든 확장의 실행을 중지했습니다.") : t("안전 모드를 해제했습니다. 각 확장을 직접 켜세요."), on ? "warn" : "ok");
		} finally {
			safeModeBusy = false;
		}
	}
</script>

<p class="hint">{t("이 기기에 적용됩니다. 동기화를 켠 항목만 다른 기기와 공유됩니다.")}</p>
{#if section === "display"}
<section class="set-group">
	<div class="section-label">{t("화면")}</div>
	<SettingRow label={t("언어")} for="lang-pref" hint={getLangPref() === "system" ? t("기기 언어를 따릅니다: {name}", { name: languageName(systemLang(navigator.languages)) }) : undefined}>
		<Select id="lang-pref" size="sm" width="160px" value={getLangPref()} onchange={setLangPref} options={langOptions.map((l) => ({ value: l.tag, label: l.name }))} />
	</SettingRow>
	<SettingRow label={t("테마")}>
		<Segmented size="sm" full={false} label={t("테마")} value={app.prefs.theme} onchange={(id) => app.prefs.setTheme(id)} options={themes.map((th) => ({ id: th.id, label: t(th.label) }))}>
			{#snippet option(o)}<span class="topt"><Icon name={themes.find((th) => th.id === o.id)!.icon} />{o.label}</span>{/snippet}
		</Segmented>
	</SettingRow>
	<div class="zoom">
		<div class="ztext"><span>{t("화면 배율")}</span>{#if !touch}<small class="hint">{t("단축키 Ctrl/⌘ + · − · 0")}</small>{/if}</div>
		<RangeField label="" ariaLabel={t("화면 배율")} min={50} max={200} step={10} value={app.prefs.uiScale} oninput={(v) => app.prefs.setUiScale(v)}>
			{#snippet trailing()}<Button size="sm" disabled={app.prefs.uiScale === 100} onclick={() => app.prefs.setUiScale(100)}>{t("100%로")}</Button>{/snippet}
		</RangeField>
	</div>
	<SettingRow label={t("작업 내역 펼쳐 두기")} hint={workHint}>
		<Switch checked={app.prefs.expandWork} label={t("작업 내역 펼쳐 두기")} onchange={(on) => app.prefs.setExpandWork(on)} />
	</SettingRow>
	<SettingRow label={t("새 채팅 효과")} hint={t("새 대화 화면에 배경 효과를 보여 줍니다")}>
		<Switch checked={app.prefs.seasonal} label={t("새 채팅 효과")} onchange={(on) => app.prefs.setSeasonal(on)} />
	</SettingRow>
	<SettingRow label={t("동작 줄이기")} hint={t("그래프 흐름 애니메이션과 화면 전환 효과를 줄입니다")}>
		<Segmented size="sm" full={false} label={t("동작 줄이기")} value={app.prefs.reducedMotion} onchange={(id) => app.prefs.setReducedMotion(id)} options={reducedMotionOptions} />
	</SettingRow>
</section>
<section class="set-group"><FooterSettings /></section>
{:else if section === "input"}
<section class="set-group">
	<div class="section-label">{t("입력")}</div>
	{#if desktopSend}
		<SettingRow label={t("보내기 키")} hint={app.prefs.sendKey === "mod-enter" ? t("데스크톱에서 {key}로 보내고, Enter는 줄바꿈으로 사용합니다", { key: modEnterLabel }) : t("데스크톱에서 Enter로 보내고, Shift+Enter로 줄바꿈합니다")}>
			<Segmented size="sm" full={false} label={t("보내기 키")} value={app.prefs.sendKey} onchange={(id) => app.prefs.setSendKey(id)} options={sendKeyOptions} />
		</SettingRow>
		<SettingRow label={t("실행 중 보내기")} hint={runningEnterHint}>
			<Segmented size="sm" full={false} label={t("실행 중 보내기")} value={app.prefs.runningEnter} onchange={(id) => app.prefs.setRunningEnter(id)} options={runningEnterOptions} />
		</SettingRow>
	{/if}
	<SettingRow label={t("CLI 실행 중 보내기")} hint={t("대기열은 답변이 끝난 뒤 순서대로 보냅니다. 끼워 넣으면 현재 답변이 중단될 수 있습니다.")}>
		<Segmented size="sm" full={false} label={t("CLI 실행 중 보내기")} value={app.prefs.cliRunningEnter} onchange={(id) => app.prefs.setCliRunningEnter(id)} options={runningEnterOptions} />
	</SettingRow>
	{#if touchHold}
		<SettingRow label={t("길게 눌러 바로 대기열에 넣기")} hint={t("끼워 넣기가 기본일 때만 길게 눌러 바로 대기열에 넣습니다. 그 외에는 두 동작 중 하나를 선택합니다")}>
			<Switch checked={app.prefs.holdToQueue} label={t("길게 눌러 바로 대기열에 넣기")} onchange={(on) => app.prefs.setHoldToQueue(on)} />
		</SettingRow>
	{/if}
</section>
<section class="set-group">
	<div class="section-label">{t("대화 열기")}</div>
	<SettingRow label={t("@멘션 클릭")} hint={t("대화 속 @대화 태그를 눌렀을 때 동작입니다. 반대 동작은 {mod}+클릭, 닫힌 대화는 항상 기록 미리 보기로 열립니다", { mod })}>
		<Segmented size="sm" full={false} label={t("@멘션 클릭")} value={app.prefs.mentionClick} onchange={(id) => app.prefs.setMentionClick(id)} options={sessionOpenOptions} />
	</SettingRow>
	<SettingRow label={t("그래프에서 대화 클릭")} hint={t("그래프 뷰 카드나 상세 목록에서 대화를 눌렀을 때 동작입니다. 반대 동작은 {mod}+클릭(키보드는 Shift+Enter)", { mod })}>
		<Segmented size="sm" full={false} label={t("그래프에서 대화 클릭")} value={app.prefs.graphClick} onchange={(id) => app.prefs.setGraphClick(id)} options={sessionOpenOptions} />
	</SettingRow>
	{#if canHover}
		<SettingRow label={t("멘션 미리 보기 카드")} hint={t("@대화 태그에 마우스를 올리면 상태와 최근 내용을 작은 카드로 보여 줍니다")}>
			<Switch checked={app.prefs.mentionHover} label={t("멘션 미리 보기 카드")} onchange={(on) => app.prefs.setMentionHover(on)} />
		</SettingRow>
	{/if}
</section>
{#if canVoiceDuck}<section class="set-group"><VoiceDuckSettings capability={device.voiceDuck} /></section>{/if}
<section class="set-group"><TerminalSettings /></section>
{:else if section === "notifications"}
<section class="set-group"><NotificationSettings /></section>
<section class="set-group">
	<div class="section-label">{t("알림음")}</div>
	<SettingRow label={t("소리 재생")} hint={t("작업 완료 · 확인 필요 · 실패, 음성 녹음 시작·종료 때. 보고 있는 대화는 승인 요청만 울립니다")}>
		<Switch checked={app.prefs.soundOn} label={t("알림음")} onchange={(on) => app.prefs.setSound(on)} />
	</SettingRow>
	<RangeField label={t("크기")} ariaLabel={t("알림음 크기")} min={0} max={200} step={5} value={app.prefs.soundVolume} disabled={!app.prefs.soundOn} oninput={(v) => app.prefs.setSoundVolume(v)} onchange={() => app.prefs.previewSound()} alignAction />
</section>
<section class="set-group">
	<SettingRow label={t("완료 알림 클릭")} hint={t("화면 위 완료·실패·확인 필요 알림을 눌렀을 때 동작입니다. 반대 동작은 {mod}+클릭", { mod })}>
		<Segmented size="sm" full={false} label={t("완료 알림 클릭")} value={app.prefs.noticeClick} onchange={(id) => app.prefs.setNoticeClick(id)} options={sessionOpenOptions} />
	</SettingRow>
</section>
<LimitSettings />
{:else}
<section class="set-group">
	<div class="section-label">{t("확장")}</div>
	<SettingRow label={t("화면 확장 업데이트 자동 유지")} hint={t("이미 켠 화면 확장(ui-components·ui-style·서버 확장 화면)이 새 권한 없이 업데이트되면 다시 묻지 않고 켜 둔 상태를 유지합니다.")}>
		<Switch checked={extensions.trustUpdates} label={t("화면 확장 업데이트 자동 유지")} onchange={setTrustUpdates} />
	</SettingRow>
	<SettingRow label={t("안전 모드")} hint={t("모든 확장의 실행을 멈춥니다. 꺼도 확장이 저절로 다시 켜지지 않습니다.")}>
		<Switch checked={extensions.safeMode} label={t("안전 모드")} disabled={safeModeBusy} onchange={setSafeMode} />
	</SettingRow>
	<p class="hint ext-safe-hint">{t("이 화면까지 오지 못하면 주소 끝에")} <code>?extensions=off</code>{t("를 붙여 여세요.")}</p>
</section>
<section class="set-group"><UpdateSettings /></section>
<section class="set-group">
	<div class="section-label">{t("기기 간 설정 공유")}</div>
	<SettingRow label={t("공유 서버")} for="share-server" hint={t("각 기기에서 같은 서버를 선택하세요. 다른 서버를 열어도 이 서버로 공유합니다.")}>
		<Select id="share-server" size="sm" width="160px" value={app.portable.choice?.id ?? ""}
			options={[{ value: "", label: t("사용 안 함") }, ...app.servers.map((s) => ({ value: s.id, label: app.serverLabel(s) }))]}
			onchange={(id) => app.portable.select(app.servers.find((s) => s.id === id))} />
	</SettingRow>
	{#if app.portable.choice}
		<p class="hint">{t("항목을 켜면 서버에 저장된 설정을 가져옵니다. 저장된 값이 없으면 이 기기의 설정을 올립니다.")}</p>
		{#each PORTABLE_KEYS as key (key)}
			<SettingRow label={t(groupLabels[key])}>
				<Switch checked={app.portable.choice.keys.includes(key)} label={t(groupLabels[key])} onchange={(on) => {
					app.portable.toggle(key, on);
					app.connectPreferences();
				}} />
			</SettingRow>
		{/each}
	{/if}
	{#if app.portable.canRestore}
		<SettingRow label={t("공유를 끄고 항목별로 켜기 전 설정 복원")}>
			<Button size="sm" onclick={() => app.portable.restore()}>{t("복원")}</Button>
		</SettingRow>
	{/if}
</section>
{/if}

<style>
	/* theme option: icon and label as one centred row (an inline svg sat on the text's baseline, its ink 1.5px above the
	   label's); the 4px is the icon-label gap inside a control */
	.topt {
		display: inline-flex;
		align-items: center;
		gap: 4px;
	}
	.zoom {
		display: flex;
		flex-direction: column;
		gap: 4px;
		font-size: var(--fs-md);
		line-height: 20px;
	}
	/* the row's own label sits above, so the slider's empty name column (and its 12px gap) goes away: the track starts on the label's line */
	.zoom :global(.range .name) {
		display: none;
	}
	.ztext {
		display: flex;
		flex-direction: column;
		gap: 4px;
	}
	.ztext .hint {
		line-height: 16px;
	}
	section {
		display: flex;
		flex-direction: column;
		gap: 12px; /* rows with a hint line no longer touch the next row */
	}
	/* a block with nothing to show (app updates on the web) leaves no empty card */
	section:empty {
		display: none;
	}
	/* every block's title line is as tall as the ones that carry a button (34px), so the first row starts at the same distance in every card */
	section > :global(.section-label),
	section > :global(.head) {
		display: flex;
		align-items: center;
		min-height: var(--control-h-sm);
	}
	section > :global(.head) {
		justify-content: space-between;
	}
	.ext-safe-hint {
		margin: 0;
		line-height: 20px;
	}
	/* the recovery query is typed by hand: mono, on one line, never split at "?" */
	.ext-safe-hint code {
		font-family: var(--mono);
		font-size: var(--fs-xs);
		color: var(--text-dim);
		white-space: nowrap;
	}
</style>
