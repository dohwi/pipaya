<script lang="ts">
	import { t } from "../../lib/i18n";
	import { launchPreview } from "./launch-preview";
	import { launchKey, preferredLaunch, resolveLaunch } from "../../lib/session-launch";
	import { app } from "../../lib/store.svelte";
	import FormField from "../ui/FormField.svelte";
	import Select from "../ui/Select.svelte";

	let { serverId }: { serverId: string } = $props();
	const id = $props.id();
	const link = $derived(app.links[serverId]);
	const choices = $derived(link?.launchChoices ?? []);
	const prefs = $derived(app.launchPrefsOf(serverId));
	const preferred = $derived(preferredLaunch(prefs));
	const result = $derived(link && !link.loadingLaunchProfiles ? resolveLaunch(prefs, choices, link.models, link.serverDefault, undefined, link.endpointDefaults) : null);
	const connectionLabel = $derived(preferred && choices.find(c => launchKey(c.ref) === launchKey(preferred)));
	const modelLabel = $derived(link && result ? launchPreview(result, link.models, choices) : null);
	const value = $derived(typeof prefs.default === "string" ? prefs.default : launchKey(prefs.default));
	const unavailable = $derived(typeof prefs.default !== "string" && !choices.some((c) => launchKey(c.ref) === value));
	const options = $derived([
		{ value: "server", label: t("서버 기본값") },
		{ value: "recent", label: t("최근 사용한 연결") },
		...choices.map((c) => ({ value: launchKey(c.ref), label: c.cli ? `${c.group.label} · ${c.label}` : c.label })),
		...(unavailable ? [{ value, label: t("사용할 수 없는 연결 (서버 기본값 사용)"), disabled: true }] : []),
	]);
	function change(key: string) {
		if (key === "server" || key === "recent") app.setLaunchDefault(serverId, key);
		else {
			const choice = choices.find((c) => launchKey(c.ref) === key);
			if (choice) app.setLaunchDefault(serverId, choice.ref);
		}
	}
</script>

<section class="set-group">
	<FormField group label={t("새 대화 기본 연결")}>
		<Select label={t("새 대화 기본 연결")} describedby={id} {value} {options} onchange={change} />
		<small class="result" aria-live="polite">
			{#if link?.loadingLaunchProfiles}{t("불러오는 중…")}
			{:else if modelLabel && connectionLabel}{t("현재 시작 설정: {model}", { model: modelLabel })}
			{:else if modelLabel}{t("서버 설정에 따른 시작 결과: {model}", { model: modelLabel })}
			{:else}{t("현재 새 대화에 사용할 수 있는 모델이 없습니다.")}{/if}
		</small>
		<small class="hint" {id}>{t("이 기기의 이 서버에서 여는 새 대화에만 적용됩니다. 기존 대화와 다른 기기는 바뀌지 않습니다.")}</small>
		<small class="hint">{t("이 기기에서 연결을 고르면 연결별 기본 모델이 우선합니다. 연결을 사용할 수 없으면 서버 기본 모델, 그마저 없으면 사용 가능한 모델로 시작합니다.")}</small>
	</FormField>
</section>

<style>
	.result {
		font-size: var(--fs-sm);
		line-height: 20px;
		overflow-wrap: anywhere;
	}
</style>
