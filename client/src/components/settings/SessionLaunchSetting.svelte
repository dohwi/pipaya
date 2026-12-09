<script lang="ts">
	import { t } from "../../lib/i18n";
	import { launchKey } from "../../lib/session-launch";
	import { app } from "../../lib/store.svelte";
	import FormField from "../ui/FormField.svelte";
	import Select from "../ui/Select.svelte";

	let { serverId }: { serverId: string } = $props();
	const id = $props.id();
	const choices = $derived(app.links[serverId]?.launchChoices ?? []);
	const prefs = $derived(app.launchPrefsOf(serverId));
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
		<small class="hint" {id}>{t("이 기기에서 이 서버의 새 대화 메뉴와 단축키에 적용됩니다. 연결을 사용할 수 없으면 서버 기본값을 사용합니다.")}</small>
	</FormField>
</section>
