<script lang="ts">
	import RangeField from "../ui/RangeField.svelte";
	import SettingRow from "../ui/SettingRow.svelte";
	import Switch from "../ui/Switch.svelte";
	import { t } from "../../lib/i18n";
	import { MAX_VOICE_DUCK_LEVEL, MIN_VOICE_DUCK_LEVEL, mediaDuckCapability, type MediaDuckCapability } from "../../lib/media-duck";
	import { showVoiceDuckLevel, showVoiceDucking } from "../../lib/settings-device";
	import { app } from "../../lib/store.svelte";

	/** Device-local voice recording audio ducking. Hidden on platforms where media volume cannot be lowered (iOS). */
	let { capability = mediaDuckCapability() }: { capability?: MediaDuckCapability } = $props();

	const supported = $derived(showVoiceDucking({ voiceDuck: capability }));
	const hasLevel = $derived(showVoiceDuckLevel({ voiceDuck: capability }));
	const duckHint = $derived(
		capability === "windows"
			? t("음성 입력 중에는 다른 앱의 미디어 소리를 줄이고, 녹음이 끝나면 원래 크기로 되돌립니다")
			: capability === "android"
				? t("음성 입력 중에는 다른 앱의 미디어 소리를 시스템이 정한 크기로 줄이고, 녹음이 끝나면 원래 크기로 되돌립니다")
				: capability === "desktop-page"
					? t("이 운영체제에서는 이 앱 화면에서 재생되는 미디어 소리만 줄일 수 있습니다. 시스템 전체 볼륨은 안전을 위해 변경하지 않습니다")
					: t("브라우저에서는 이 페이지에서 재생되는 미디어 소리만 줄일 수 있습니다. 다른 앱의 미디어 소리도 줄이려면 Windows 또는 Android 앱을 사용하세요"),
	);
</script>

{#if supported}
	<div class="section-label">{t("음성 입력")}</div>
	<SettingRow label={t("녹음 중 미디어 소리 줄이기")} hint={duckHint}>
		<Switch
			checked={app.prefs.voiceDuckMedia}
			label={t("녹음 중 미디어 소리 줄이기")}
			onchange={(on) => app.prefs.setVoiceDuckMedia(on)}
		/>
	</SettingRow>
	{#if hasLevel}
		<RangeField
			label={t("미디어 소리 크기")}
			ariaLabel={t("녹음 중 미디어 소리 크기")}
			min={MIN_VOICE_DUCK_LEVEL}
			max={MAX_VOICE_DUCK_LEVEL}
			step={5}
			value={app.prefs.voiceDuckLevel}
			disabled={!app.prefs.voiceDuckMedia}
			oninput={(v) => app.prefs.setVoiceDuckLevel(v)}
			onchange={() => app.prefs.applyVoiceDuckLevel()}
		/>
		<p class="hint">{t("녹음 전 소리 크기가 100%입니다. 25%로 설정하면 원래 크기의 4분의 1로 재생되고, 0%로 설정하면 소리가 나지 않습니다.")}</p>
	{/if}
{/if}

<style>
	.hint {
		margin: 0;
		line-height: 20px;
	}
</style>
