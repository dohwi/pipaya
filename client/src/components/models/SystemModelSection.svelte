<script lang="ts">
	import SettingGroup from "../settings/SettingGroup.svelte";
	import Accordion from "../ui/Accordion.svelte";
	import Badge from "../ui/Badge.svelte";
	import Button from "../ui/Button.svelte";
	import Notice from "../ui/Notice.svelte";
	import Segmented from "../ui/Segmented.svelte";
	import SettingRow from "../ui/SettingRow.svelte";
	import Switch from "../ui/Switch.svelte";
	import { t } from "../../lib/i18n";
	import { app } from "../../lib/store.svelte";
	import { modelSetting } from "../../lib/model-setting.svelte";
	import ServerModelField from "./ServerModelField.svelte";
	import type {
		FollowUpStyle,
		GroupNameStyle,
		ModelInfo,
		PromptLanguage,
		ProviderInfo,
		SessionNameStyle,
		SessionPurposeStyle,
		SessionTitleStyle,
		SystemModelPrompts,
		SystemModelSettings,
		SystemModelSettingsInfo,
		SystemModelTasks,
	} from "../../lib/types";

	const FALLBACK_TASKS: SystemModelTasks = {
		sessionTitle: true,
		sessionPurpose: true,
		sessionName: false,
		groupName: true,
		followUpSuggestions: false,
	};
	const FALLBACK_PROMPTS: SystemModelPrompts = {
		language: "auto",
		describe: { override: null },
		sessionTitle: { style: "default", instructions: "" },
		sessionPurpose: { style: "default", instructions: "" },
		sessionName: { style: "default", instructions: "" },
		groupName: { style: "default", instructions: "", override: null },
		followUpSuggestions: { style: "default", count: 3, instructions: "", override: null },
		refresh: { instructions: "", override: null },
	};
	const REFRESH_PRESETS = [0, 5, 10, 20] as const;
	const FOLLOW_UP_COUNTS = [1, 2, 3, 4, 5] as const;

	/**
	 * The light model the server uses for its own background jobs, plus per-task toggles, periodic refresh, and
	 * safe per-task prompt customization (language, preset styles, extra instructions, and advanced full overrides).
	 * Hidden when the settings cannot be read.
	 */
	let { serverId, models, providers }: { serverId: string; models: ModelInfo[]; providers: ProviderInfo[] } = $props();

	const server = $derived(app.servers.find((s) => s.id === serverId));
	const setting = modelSetting<SystemModelSettings, SystemModelSettingsInfo>(
		() => server, (a) => a.systemModelSettings(), (a, next) => a.setSystemModelSettings(next),
		(error) => t("시스템 모델을 저장하지 못했습니다: {error}", { error }),
	);
	const settings = $derived(setting.settings);
	const def = $derived(setting.defaults);
	const rendered = $derived(setting.snapshot?.renderedPrompts);
	const describeDefault = $derived(rendered?.describe.defaultBody ?? "");
	const describeLocked = $derived(rendered?.describe.lockedFooter ?? "");
	const refreshDefault = $derived(rendered?.refresh.defaultBody ?? "");
	const refreshLocked = $derived(rendered?.refresh.lockedFooter ?? "");
	const groupDefault = $derived(rendered?.groupName.defaultBody ?? "");
	const groupLocked = $derived(rendered?.groupName.lockedFooter ?? "");
	const followUpDefault = $derived(rendered?.followUpSuggestions.defaultBody ?? "");
	const followUpLocked = $derived(rendered?.followUpSuggestions.lockedFooter ?? "");
	const overrideMax = $derived(rendered ? 8000 : 4000);
	const supportsTasks = $derived(settings?.tasks !== undefined);
	const supportsFollowUp = $derived(settings?.tasks !== undefined && "followUpSuggestions" in settings.tasks);
	const supportsRefresh = $derived(settings?.refreshEvery !== undefined);
	const supportsPrompts = $derived(settings?.prompts !== undefined);
	const tasks = $derived<SystemModelTasks>({ ...FALLBACK_TASKS, ...(settings?.tasks ?? {}) });
	const refreshEvery = $derived(settings?.refreshEvery ?? 0);
	const prompts = $derived<SystemModelPrompts>(settings?.prompts ?? FALLBACK_PROMPTS);
	const defPrompts = $derived<SystemModelPrompts>(def?.prompts ?? FALLBACK_PROMPTS);

	const promptsCustomized = $derived(
		supportsPrompts && JSON.stringify(prompts) !== JSON.stringify(defPrompts),
	);

	// Local drafts for text inputs/textareas so typing doesn't fire a PUT on every keystroke.
	// Track last synced server values per field so unrelated saves (switches, segments) never wipe unsaved typing.
	let titleInst = $state("");
	let purposeInst = $state("");
	let nameInst = $state("");
	let groupInst = $state("");
	let followUpInst = $state("");
	let refreshInst = $state("");
	let describeOver = $state("");
	let groupOver = $state("");
	let followUpOver = $state("");
	let refreshOver = $state("");

	let synced = {
		titleInst: "",
		purposeInst: "",
		nameInst: "",
		groupInst: "",
		followUpInst: "",
		refreshInst: "",
		describeOver: "",
		groupOver: "",
		followUpOver: "",
		refreshOver: "",
	};

	const resolveOverride = (draft: string, defaultBody: string): string | null => {
		const trimmed = draft.trim();
		if (!trimmed) return null;
		if (defaultBody && trimmed === defaultBody.trim()) return null;
		return trimmed;
	};

	const syncFromConfirmed = (force = false) => {
		const snap = setting.snapshot;
		const confirmedPrompts = snap?.settings.prompts ?? FALLBACK_PROMPTS;
		const confirmedRendered = snap?.renderedPrompts;
		const next = {
			titleInst: confirmedPrompts.sessionTitle.instructions,
			purposeInst: confirmedPrompts.sessionPurpose.instructions,
			nameInst: confirmedPrompts.sessionName.instructions,
			groupInst: confirmedPrompts.groupName.instructions,
			followUpInst: confirmedPrompts.followUpSuggestions.instructions,
			refreshInst: confirmedPrompts.refresh.instructions,
			describeOver: confirmedPrompts.describe.override ?? confirmedRendered?.describe.defaultBody ?? "",
			groupOver: confirmedPrompts.groupName.override ?? confirmedRendered?.groupName.defaultBody ?? "",
			followUpOver: confirmedPrompts.followUpSuggestions.override ?? confirmedRendered?.followUpSuggestions.defaultBody ?? "",
			refreshOver: confirmedPrompts.refresh.override ?? confirmedRendered?.refresh.defaultBody ?? "",
		};
		if (force || titleInst.trim() === synced.titleInst.trim()) titleInst = next.titleInst;
		if (force || purposeInst.trim() === synced.purposeInst.trim()) purposeInst = next.purposeInst;
		if (force || nameInst.trim() === synced.nameInst.trim()) nameInst = next.nameInst;
		if (force || groupInst.trim() === synced.groupInst.trim()) groupInst = next.groupInst;
		if (force || followUpInst.trim() === synced.followUpInst.trim()) followUpInst = next.followUpInst;
		if (force || refreshInst.trim() === synced.refreshInst.trim()) refreshInst = next.refreshInst;
		if (force || describeOver.trim() === synced.describeOver.trim()) describeOver = next.describeOver;
		if (force || groupOver.trim() === synced.groupOver.trim()) groupOver = next.groupOver;
		if (force || followUpOver.trim() === synced.followUpOver.trim()) followUpOver = next.followUpOver;
		if (force || refreshOver.trim() === synced.refreshOver.trim()) refreshOver = next.refreshOver;
		synced = next;
	};

	$effect(() => {
		// Re-sync only against server-confirmed snapshots so optimistic rollbacks never wipe an unsaved draft.
		void setting.snapshot;
		syncFromConfirmed(false);
	});

	const normStr = (s: string) => s.trim();

	const resolvedDescribeOver = $derived(resolveOverride(describeOver, describeDefault));
	const resolvedGroupOver = $derived(resolveOverride(groupOver, groupDefault));
	const resolvedFollowUpOver = $derived(resolveOverride(followUpOver, followUpDefault));
	const resolvedRefreshOver = $derived(resolveOverride(refreshOver, refreshDefault));

	const describeOverActive = $derived(prompts.describe.override !== null);
	const refreshOverActive = $derived(prompts.refresh.override !== null);
	const groupOverActive = $derived(prompts.groupName.override !== null);
	const followUpOverActive = $derived(prompts.followUpSuggestions.override !== null);
	const anyOverActive = $derived(describeOverActive || refreshOverActive || groupOverActive || followUpOverActive);
	const allOverActive = $derived(
		describeOverActive &&
			groupOverActive &&
			(!supportsRefresh || refreshOverActive) &&
			(!supportsFollowUp || followUpOverActive),
	);

	const textDirty = $derived(
		normStr(titleInst) !== prompts.sessionTitle.instructions ||
			normStr(purposeInst) !== prompts.sessionPurpose.instructions ||
			normStr(nameInst) !== prompts.sessionName.instructions ||
			normStr(groupInst) !== prompts.groupName.instructions ||
			normStr(followUpInst) !== prompts.followUpSuggestions.instructions ||
			normStr(refreshInst) !== prompts.refresh.instructions ||
			resolvedDescribeOver !== prompts.describe.override ||
			resolvedGroupOver !== prompts.groupName.override ||
			resolvedFollowUpOver !== prompts.followUpSuggestions.override ||
			resolvedRefreshOver !== prompts.refresh.override,
	);
	const canResetPrompts = $derived(promptsCustomized || textDirty);

	const anyTask = $derived(
		tasks.sessionTitle ||
			tasks.sessionPurpose ||
			tasks.sessionName ||
			tasks.groupName ||
			(supportsFollowUp && Boolean(tasks.followUpSuggestions)),
	);
	const canRefresh = $derived(Boolean(settings?.model) && (tasks.sessionTitle || tasks.sessionPurpose));
	const refreshOptions = $derived.by(() => {
		const values: number[] = [...REFRESH_PRESETS];
		if (refreshEvery > 0 && !values.includes(refreshEvery)) {
			values.push(refreshEvery);
			values.sort((a, b) => a - b);
		}
		const disabled = setting.busy || !canRefresh;
		return values.map((n) => ({
			id: String(n),
			label: n === 0 ? t("끄기") : t("{n}개마다", { n }),
			disabled,
		}));
	});
	const info = $derived(settings?.model ? models.find((m) => m.provider === settings!.model!.provider && m.id === settings!.model!.model) : undefined);
	/** The saved model's connection exists but has no usable key (its models are then missing from the list). */
	const noKey = $derived(Boolean(settings?.model) && providers.some((p) => p.id === settings!.model!.provider && !p.configured));

	const saveSettings = (next: {
		model: SystemModelSettings["model"];
		tasks?: SystemModelTasks;
		refreshEvery?: number;
		prompts?: SystemModelPrompts;
	}) => {
		const body: SystemModelSettings = { model: next.model };
		if (supportsTasks) {
			const src = next.tasks ?? tasks;
			body.tasks = {
				sessionTitle: src.sessionTitle,
				sessionPurpose: src.sessionPurpose,
				sessionName: src.sessionName,
				groupName: src.groupName,
				...(supportsFollowUp ? { followUpSuggestions: Boolean(src.followUpSuggestions) } : {}),
			};
		}
		if (supportsRefresh) body.refreshEvery = next.refreshEvery ?? refreshEvery;
		if (supportsPrompts) body.prompts = next.prompts ?? prompts;
		return setting.save(body);
	};

	const toggleTask = (key: keyof SystemModelTasks, on: boolean) => {
		if (!settings) return;
		void saveSettings({ model: settings.model, tasks: { ...tasks, [key]: on } });
	};

	const savePrompts = (nextPrompts: SystemModelPrompts) => {
		if (!settings) return Promise.resolve(false);
		return saveSettings({ model: settings.model, prompts: nextPrompts });
	};

	const saveTextDrafts = async () => {
		const ok = await savePrompts({
			...prompts,
			describe: { override: resolvedDescribeOver },
			sessionTitle: { ...prompts.sessionTitle, instructions: normStr(titleInst) },
			sessionPurpose: { ...prompts.sessionPurpose, instructions: normStr(purposeInst) },
			sessionName: { ...prompts.sessionName, instructions: normStr(nameInst) },
			groupName: { ...prompts.groupName, instructions: normStr(groupInst), override: resolvedGroupOver },
			followUpSuggestions: {
				...prompts.followUpSuggestions,
				instructions: normStr(followUpInst),
				override: resolvedFollowUpOver,
			},
			refresh: { instructions: normStr(refreshInst), override: resolvedRefreshOver },
		});
		if (ok) syncFromConfirmed(true);
	};

	const resetTaskOverride = async (task: "describe" | "refresh" | "groupName" | "followUpSuggestions") => {
		if (task === "describe") {
			describeOver = describeDefault;
			synced = { ...synced, describeOver: describeDefault };
			if (prompts.describe.override !== null) {
				const ok = await savePrompts({ ...prompts, describe: { override: null } });
				if (ok) syncFromConfirmed(true);
			}
		} else if (task === "refresh") {
			refreshOver = refreshDefault;
			synced = { ...synced, refreshOver: refreshDefault };
			if (prompts.refresh.override !== null) {
				const ok = await savePrompts({ ...prompts, refresh: { ...prompts.refresh, override: null } });
				if (ok) syncFromConfirmed(true);
			}
		} else if (task === "groupName") {
			groupOver = groupDefault;
			synced = { ...synced, groupOver: groupDefault };
			if (prompts.groupName.override !== null) {
				const ok = await savePrompts({ ...prompts, groupName: { ...prompts.groupName, override: null } });
				if (ok) syncFromConfirmed(true);
			}
		} else {
			followUpOver = followUpDefault;
			synced = { ...synced, followUpOver: followUpDefault };
			if (prompts.followUpSuggestions.override !== null) {
				const ok = await savePrompts({ ...prompts, followUpSuggestions: { ...prompts.followUpSuggestions, override: null } });
				if (ok) syncFromConfirmed(true);
			}
		}
	};

	const resetAllPrompts = async () => {
		titleInst = defPrompts.sessionTitle.instructions;
		purposeInst = defPrompts.sessionPurpose.instructions;
		nameInst = defPrompts.sessionName.instructions;
		groupInst = defPrompts.groupName.instructions;
		followUpInst = defPrompts.followUpSuggestions.instructions;
		refreshInst = defPrompts.refresh.instructions;
		describeOver = describeDefault;
		groupOver = groupDefault;
		followUpOver = followUpDefault;
		refreshOver = refreshDefault;
		synced = {
			titleInst,
			purposeInst,
			nameInst,
			groupInst,
			followUpInst,
			refreshInst,
			describeOver,
			groupOver,
			followUpOver,
			refreshOver,
		};
		if (!promptsCustomized) return;
		const ok = await savePrompts(defPrompts);
		if (ok) syncFromConfirmed(true);
	};
	const noteId = $props.id();
	let promptsOpen = $state(false);
	let actions = $state<HTMLDivElement>();

	// Tab can land behind the sticky save bar when the field is already in the viewport.
	function revealField(event: FocusEvent) {
		const field = event.target;
		if (!(field instanceof HTMLElement) || !(textDirty || setting.error) || !actions || field.closest(".prompt-actions, .reset")) return;
		if (field.getBoundingClientRect().bottom > actions.getBoundingClientRect().top) {
			field.scrollIntoView({ block: "center" });
		}
	}
</script>

{#if settings}
	{@const s = settings}
	<SettingGroup
		label={t("시스템 모델")}
		value={setting.busy ? t("저장 중…") : textDirty ? t("저장 전") : info?.name ?? s.model?.model ?? t("사용 안 함")}
		attention={!!setting.error || (!!s.model && (noKey || !info?.configured))}
	>
	<section>
		<ServerModelField
			{serverId}
			{models}
			{providers}
			value={s.model}
			level={s.model?.thinkingLevel ?? null}
			allowUnset
			unsetLabel={t("사용 안 함")}
			placeholder={t("사용 안 함")}
			disabled={setting.busy}
			label={t("시스템 모델")}
			onpick={(c) => saveSettings({ model: c })}
		/>
		<p id={noteId} class="hint note" role="status">
			{#if !s.model}
				{t("지정하면 아래에서 켠 작업을 백그라운드에서 자동으로 처리합니다.")}
			{:else if noKey || (info && !info.configured)}
				<span class="bad">{t("이 모델의 연결에 키가 없어 시스템 모델 작업을 실행할 수 없습니다. 키를 설정하거나 다른 모델을 고르세요.")}</span>
			{:else if !info}
				<span class="bad">{t("이 모델을 찾을 수 없어 시스템 모델 작업을 실행할 수 없습니다. 연결이나 모델이 바뀌었는지 확인하고 다른 모델을 고르세요.")}</span>
			{:else if !anyTask}
				{t("켜진 작업이 없습니다. 아래에서 시스템 모델에 맡길 항목을 고르세요.")}
			{:else}
				{t("아래에서 켠 작업을 이 모델이 백그라운드에서 처리합니다. 가볍고 저렴한 모델을 권장합니다.")}
			{/if}
		</p>
		{#if supportsTasks}
			<div class="tasks" role="group" aria-describedby={noteId}>
				{#if !s.model || noKey || !info?.configured}
					<div class="task-state">
						<Badge tone={s.model ? "warn" : "neutral"}>{t("비활성")}</Badge>
						{t("모델을 사용할 수 있을 때만 켜 둔 작업이 실행됩니다.")}
					</div>
				{/if}
				<SettingRow label={t("대화 제목")} hint={t("첫 메시지로 간결한 대화 제목을 짓습니다")} dim={!s.model}>
					<Switch checked={tasks.sessionTitle} label={t("대화 제목")} disabled={setting.busy || !s.model} onchange={(on) => toggleTask("sessionTitle", on)} />
				</SettingRow>
				<SettingRow label={t("대화 역할")} hint={t("멘션과 협업에 쓰이는 작업 요약을 적습니다")} dim={!s.model}>
					<Switch checked={tasks.sessionPurpose} label={t("대화 역할")} disabled={setting.busy || !s.model} onchange={(on) => toggleTask("sessionPurpose", on)} />
				</SettingRow>
				<SettingRow label={t("대화 @이름")} hint={t("새 대화의 기본 코드네임(@A1) 대신 주제에 맞는 @이름을 붙입니다")} dim={!s.model}>
					<Switch checked={tasks.sessionName} label={t("대화 @이름")} disabled={setting.busy || !s.model} onchange={(on) => toggleTask("sessionName", on)} />
				</SettingRow>
				<SettingRow label={t("그룹 이름")} hint={t("분할 창 그룹을 만들 때 어울리는 이름을 짓습니다")} dim={!s.model}>
					<Switch checked={tasks.groupName} label={t("그룹 이름")} disabled={setting.busy || !s.model} onchange={(on) => toggleTask("groupName", on)} />
				</SettingRow>
				{#if supportsFollowUp}
					<SettingRow label={t("다음 질문 추천")} hint={t("답변 아래에 이어서 물어볼 만한 후속 질문 2~3개를 제안합니다")} dim={!s.model}>
						<Switch checked={Boolean(tasks.followUpSuggestions)} label={t("다음 질문 추천")} disabled={setting.busy || !s.model} onchange={(on) => toggleTask("followUpSuggestions", on)} />
					</SettingRow>
				{/if}
			</div>
		{/if}
		{#if supportsRefresh}
			<div class="refresh">
				<SettingRow
					label={t("중간 자동 갱신")}
					hint={t("설정한 메시지 수마다 작업 방향이 바뀌었을 때만 대화 제목과 역할을 갱신합니다 (직접 바꾼 값과 @이름은 유지)")}
					dim={!canRefresh}
				>
					<Segmented
						size="sm"
						full={false}
						label={t("중간 자동 갱신")}
						value={String(refreshEvery)}
						onchange={(id) => saveSettings({ model: s.model, refreshEvery: Number(id) })}
						options={refreshOptions}
					/>
				</SettingRow>
			</div>
		{/if}
		{#if supportsPrompts}
			<Accordion variant="line" bind:open={promptsOpen}>
				{#snippet head()}
					<span>{t("작업별 프롬프트 설정")}</span>
					{#if textDirty}<Badge tone="warn">{t("저장 전")}</Badge>
					{:else if promptsCustomized}<Badge tone="accent">{t("수정됨")}</Badge>{/if}
				{/snippet}
				<div class="prompts-body" onfocusin={revealField}>
					<p class="hint note">
						{t("각 작업의 스타일과 추가 지침을 조정합니다. 출력 형식과 기본 보호 규칙은 서버가 자동으로 유지합니다.")}
						{t("스타일은 바로 저장됩니다. 텍스트를 편집한 뒤에는 ‘지침 저장’을 누르세요.")}
					</p>

					<SettingRow
						label={t("생성 언어")}
						hint={allOverActive ? t("모든 작업의 전체 프롬프트를 직접 편집 중이어서 적용되지 않습니다") : t("시스템 모델이 생성하는 제목·역할·그룹 이름·추천 질문의 기본 언어")}
						dim={allOverActive}
					>
						<Segmented
							size="sm"
							full={false}
							label={t("생성 언어")}
							value={prompts.language}
							onchange={(id) => savePrompts({ ...prompts, language: id as PromptLanguage })}
							options={[
								{ id: "auto", label: t("자동"), disabled: setting.busy || allOverActive },
								{ id: "ko", label: "한국어", disabled: setting.busy || allOverActive }, // i18n-ok: language autonym
								{ id: "en", label: "English", disabled: setting.busy || allOverActive },
							]}
						/>
					</SettingRow>

					<div class="prompt-card" class:dim={describeOverActive}>
						<SettingRow
							label={t("대화 제목")}
							hint={describeOverActive ? t("세션 라벨링 전체 프롬프트를 직접 편집 중이어서 적용되지 않습니다") : t("제목 스타일과 추가 지침")}
							dim={describeOverActive}
						>
							<Segmented
								size="sm"
								full={false}
								label={t("대화 제목 스타일")}
								value={prompts.sessionTitle.style}
								onchange={(id) => savePrompts({ ...prompts, sessionTitle: { ...prompts.sessionTitle, style: id as SessionTitleStyle } })}
								options={[
									{ id: "default", label: t("기본"), disabled: setting.busy || describeOverActive },
									{ id: "concise", label: t("간결"), disabled: setting.busy || describeOverActive },
									{ id: "tagged", label: t("태그형"), disabled: setting.busy || describeOverActive },
								]}
							/>
						</SettingRow>
						<input
							class="field"
							type="text"
							maxlength={500}
							placeholder={t("추가 지침 (예: 핵심 모듈명을 포함)")}
							aria-label={t("대화 제목 추가 지침")}
							disabled={setting.busy || describeOverActive}
							bind:value={titleInst}
						/>
					</div>

					<div class="prompt-card" class:dim={describeOverActive}>
						<SettingRow
							label={t("대화 역할")}
							hint={describeOverActive ? t("세션 라벨링 전체 프롬프트를 직접 편집 중이어서 적용되지 않습니다") : t("역할 요약 스타일과 추가 지침")}
							dim={describeOverActive}
						>
							<Segmented
								size="sm"
								full={false}
								label={t("대화 역할 스타일")}
								value={prompts.sessionPurpose.style}
								onchange={(id) => savePrompts({ ...prompts, sessionPurpose: { ...prompts.sessionPurpose, style: id as SessionPurposeStyle } })}
								options={[
									{ id: "default", label: t("기본"), disabled: setting.busy || describeOverActive },
									{ id: "concise", label: t("간결"), disabled: setting.busy || describeOverActive },
									{ id: "detailed", label: t("상세"), disabled: setting.busy || describeOverActive },
								]}
							/>
						</SettingRow>
						<input
							class="field"
							type="text"
							maxlength={500}
							placeholder={t("추가 지침 (예: 작업 대상과 완료 기준 위주로)")}
							aria-label={t("대화 역할 추가 지침")}
							disabled={setting.busy || describeOverActive}
							bind:value={purposeInst}
						/>
					</div>

					<div class="prompt-card" class:dim={describeOverActive}>
						<SettingRow
							label={t("대화 @이름")}
							hint={describeOverActive ? t("세션 라벨링 전체 프롬프트를 직접 편집 중이어서 적용되지 않습니다") : t("@핸들 스타일과 추가 지침")}
							dim={describeOverActive}
						>
							<Segmented
								size="sm"
								full={false}
								label={t("대화 @이름 스타일")}
								value={prompts.sessionName.style}
								onchange={(id) => savePrompts({ ...prompts, sessionName: { ...prompts.sessionName, style: id as SessionNameStyle } })}
								options={[
									{ id: "default", label: t("기본"), disabled: setting.busy || describeOverActive },
									{ id: "ascii", label: t("영문 소문자"), disabled: setting.busy || describeOverActive },
									{ id: "native", label: t("원어"), disabled: setting.busy || describeOverActive },
								]}
							/>
						</SettingRow>
						<input
							class="field"
							type="text"
							maxlength={500}
							placeholder={t("추가 지침 (예: 기능명 위주 1단어)")}
							aria-label={t("대화 @이름 추가 지침")}
							disabled={setting.busy || describeOverActive}
							bind:value={nameInst}
						/>
					</div>

					<div class="prompt-card" class:dim={groupOverActive}>
						<SettingRow
							label={t("그룹 이름")}
							hint={groupOverActive ? t("그룹 이름 전체 프롬프트를 직접 편집 중이어서 적용되지 않습니다") : t("그룹 이름 스타일과 추가 지침")}
							dim={groupOverActive}
						>
							<Segmented
								size="sm"
								full={false}
								label={t("그룹 이름 스타일")}
								value={prompts.groupName.style}
								onchange={(id) => savePrompts({ ...prompts, groupName: { ...prompts.groupName, style: id as GroupNameStyle } })}
								options={[
									{ id: "default", label: t("기본"), disabled: setting.busy || groupOverActive },
									{ id: "project", label: t("프로젝트 중심"), disabled: setting.busy || groupOverActive },
									{ id: "concise", label: t("간결"), disabled: setting.busy || groupOverActive },
								]}
							/>
						</SettingRow>
						<input
							class="field"
							type="text"
							maxlength={500}
							placeholder={t("추가 지침 (예: 저장소 이름 포함)")}
							aria-label={t("그룹 이름 추가 지침")}
							disabled={setting.busy || groupOverActive}
							bind:value={groupInst}
						/>
					</div>

					{#if supportsFollowUp}
						<div class="prompt-card">
							<SettingRow
								label={t("다음 질문 추천")}
								hint={followUpOverActive ? t("다음 질문 추천 전체 프롬프트를 직접 편집 중이어서 스타일과 추가 지침은 적용되지 않습니다") : t("추천 성향, 개수 및 추가 지침")}
								dim={followUpOverActive}
							>
								<Segmented
									size="sm"
									full={false}
									label={t("다음 질문 추천 스타일")}
									value={prompts.followUpSuggestions.style}
									onchange={(id) => savePrompts({ ...prompts, followUpSuggestions: { ...prompts.followUpSuggestions, style: id as FollowUpStyle } })}
									options={[
										{ id: "default", label: t("기본"), disabled: setting.busy || followUpOverActive },
										{ id: "verify", label: t("검증·테스트"), disabled: setting.busy || followUpOverActive },
										{ id: "next", label: t("다음 단계"), disabled: setting.busy || followUpOverActive },
									]}
								/>
							</SettingRow>
							<SettingRow label={t("추천 개수")} hint={t("답변 아래에 표시할 최대 후속 질문 수")}>
								<Segmented
									size="sm"
									full={false}
									label={t("추천 개수")}
									value={String(prompts.followUpSuggestions.count)}
									onchange={(id) => savePrompts({ ...prompts, followUpSuggestions: { ...prompts.followUpSuggestions, count: Number(id) } })}
									options={FOLLOW_UP_COUNTS.map((n) => ({ id: String(n), label: String(n), disabled: setting.busy }))}
								/>
							</SettingRow>
							<input
								class="field"
								type="text"
								maxlength={500}
								placeholder={t("추가 지침 (예: 코드 리뷰나 엣지케이스 질문 위주로)")}
								aria-label={t("다음 질문 추천 추가 지침")}
								disabled={setting.busy || followUpOverActive}
								bind:value={followUpInst}
							/>
						</div>
					{/if}

					{#if supportsRefresh}
						<div class="prompt-card" class:dim={refreshOverActive}>
							<div class="card-title">{t("중간 자동 갱신 지침")}</div>
							{#if refreshOverActive}
								<p class="hint note">{t("중간 자동 갱신 전체 프롬프트를 직접 편집 중이어서 적용되지 않습니다")}</p>
							{/if}
							<input
								class="field"
								type="text"
								maxlength={500}
								placeholder={t("추가 지침 (예: 작업 주제가 크게 바뀐 경우에만 갱신)")}
								aria-label={t("중간 자동 갱신 추가 지침")}
								disabled={setting.busy || refreshOverActive}
								bind:value={refreshInst}
							/>
						</div>
					{/if}

					<Accordion variant="text">
						{#snippet head()}
							<span>{t("고급: 전체 시스템 프롬프트 직접 편집")}</span>
							{#if anyOverActive}<Badge tone="accent">{t("직접 편집됨")}</Badge>{/if}
						{/snippet}
						<div class="overrides-body">
							<Notice tone="warn" size="sm" raised>
								{t("전체 프롬프트를 수정하거나 핵심 지침을 지우면 제목·역할·@이름·그룹 이름·후속 질문 생성이 실패하거나 엉뚱한 값이 저장될 수 있습니다. 평소에는 위 작업별 스타일과 추가 지침을 사용하는 편이 안전합니다.")}
							</Notice>
							<p class="hint note">
								{rendered
									? t("현재 적용 중인 기본 프롬프트가 미리 채워져 있습니다. 수정하지 않으면 위의 스타일·추가 지침이 계속 적용되고, 기본 프롬프트가 업데이트되면 함께 반영됩니다. 출력 형식과 보안 규칙은 아래 고정 영역에 자동으로 추가됩니다.")
									: t("비워 두면 기본 프롬프트와 위 스타일·추가 지침을 사용합니다. 값을 입력하면 해당 작업의 시스템 프롬프트 전체를 대체합니다 (JSON 출력 작업은 형식을 유지해야 합니다).")}
							</p>
							<div class="over-field">
								<div class="over-head">
									<span class="over-label">
										{t("세션 라벨링 (제목·역할·@이름)")}
										{#if describeOverActive}<Badge tone="accent">{t("직접 편집됨")}</Badge>{/if}
									</span>
									{#if describeOverActive || describeOver !== describeDefault}
										<Button variant="ghost" size="sm" disabled={setting.busy} onclick={() => resetTaskOverride("describe")}>
											{t("기본값 복원")}
										</Button>
									{/if}
								</div>
								<textarea
									class="field area"
									rows="5"
									maxlength={overrideMax}
									placeholder={describeDefault ? "" : t("비워 두면 기본 프롬프트 사용")}
									aria-label={t("세션 라벨링 (제목·역할·@이름)")}
									disabled={setting.busy}
									bind:value={describeOver}
								></textarea>
								{#if describeLocked}
									<div class="locked-box">
										<div class="locked-label">{t("자동 추가됨 (출력 형식·보안, 읽기 전용)")}</div>
										<pre class="locked-pre">{describeLocked}</pre>
									</div>
								{/if}
							</div>
							{#if supportsRefresh}
								<div class="over-field">
									<div class="over-head">
										<span class="over-label">
											{t("중간 자동 갱신")}
											{#if refreshOverActive}<Badge tone="accent">{t("직접 편집됨")}</Badge>{/if}
										</span>
										{#if refreshOverActive || refreshOver !== refreshDefault}
											<Button variant="ghost" size="sm" disabled={setting.busy} onclick={() => resetTaskOverride("refresh")}>
												{t("기본값 복원")}
											</Button>
										{/if}
									</div>
									<textarea
										class="field area"
										rows="5"
										maxlength={overrideMax}
										placeholder={refreshDefault ? "" : t("비워 두면 기본 프롬프트 사용")}
										aria-label={t("중간 자동 갱신")}
										disabled={setting.busy}
										bind:value={refreshOver}
									></textarea>
									{#if refreshLocked}
										<div class="locked-box">
											<div class="locked-label">{t("자동 추가됨 (출력 형식·보안, 읽기 전용)")}</div>
											<pre class="locked-pre">{refreshLocked}</pre>
										</div>
									{/if}
								</div>
							{/if}
							<div class="over-field">
								<div class="over-head">
									<span class="over-label">
										{t("그룹 이름")}
										{#if groupOverActive}<Badge tone="accent">{t("직접 편집됨")}</Badge>{/if}
									</span>
									{#if groupOverActive || groupOver !== groupDefault}
										<Button variant="ghost" size="sm" disabled={setting.busy} onclick={() => resetTaskOverride("groupName")}>
											{t("기본값 복원")}
										</Button>
									{/if}
								</div>
								<textarea
									class="field area"
									rows="4"
									maxlength={overrideMax}
									placeholder={groupDefault ? "" : t("비워 두면 기본 프롬프트 사용")}
									aria-label={t("그룹 이름")}
									disabled={setting.busy}
									bind:value={groupOver}
								></textarea>
								{#if groupLocked}
									<div class="locked-box">
										<div class="locked-label">{t("자동 추가됨 (출력 형식·보안, 읽기 전용)")}</div>
										<pre class="locked-pre">{groupLocked}</pre>
									</div>
								{/if}
							</div>
							{#if supportsFollowUp}
								<div class="over-field">
									<div class="over-head">
										<span class="over-label">
											{t("다음 질문 추천")}
											{#if followUpOverActive}<Badge tone="accent">{t("직접 편집됨")}</Badge>{/if}
										</span>
										{#if followUpOverActive || followUpOver !== followUpDefault}
											<Button variant="ghost" size="sm" disabled={setting.busy} onclick={() => resetTaskOverride("followUpSuggestions")}>
												{t("기본값 복원")}
											</Button>
										{/if}
									</div>
									<textarea
										class="field area"
										rows="5"
										maxlength={overrideMax}
										placeholder={followUpDefault ? "" : t("비워 두면 기본 프롬프트 사용")}
										aria-label={t("다음 질문 추천")}
										disabled={setting.busy}
										bind:value={followUpOver}
									></textarea>
									{#if followUpLocked}
										<div class="locked-box">
											<div class="locked-label">{t("자동 추가됨 (출력 형식·보안, 읽기 전용)")}</div>
											<pre class="locked-pre">{followUpLocked}</pre>
										</div>
									{/if}
								</div>
							{/if}
						</div>
					</Accordion>

					<div class="prompt-actions" bind:this={actions} class:pending={textDirty || setting.busy || Boolean(setting.error)}>
						{#if setting.error}
							<p class="hint note danger" role="alert">{setting.error}</p>
						{/if}
						<span class="hint" role="status">{setting.busy ? t("저장 중…") : textDirty ? t("저장되지 않은 변경이 있습니다.") : ""}</span>
						<Button variant="primary" size="sm" disabled={!textDirty || setting.busy} onclick={saveTextDrafts}>
							{t("지침 저장")}
						</Button>
					</div>
					<div class="reset">
						<Button variant="ghost" size="sm" disabled={!canResetPrompts || setting.busy} onclick={resetAllPrompts}>
							{t("기본값 복원")}
						</Button>
					</div>
				</div>
			</Accordion>
		{/if}
		{#if setting.error && !promptsOpen}<p class="hint note danger" role="alert">{setting.error}</p>{/if}
	</section>
	</SettingGroup>
{/if}

<style>
	section {
		display: flex;
		flex-direction: column;
		gap: 8px;
	}
	section > :global(.trigger.field) {
		height: auto;
		min-height: var(--control-h);
		padding-block: 8px;
	}
	section > :global(.trigger.field .mname) {
		white-space: normal;
		overflow-wrap: anywhere;
	}
	@media (pointer: coarse) {
		section > :global(.trigger.field) { min-height: 44px; }
	}
	.note {
		overflow-wrap: anywhere;
		margin: 0;
	}
	.bad {
		color: var(--danger);
	}
	.tasks,
	.refresh {
		display: flex;
		flex-direction: column;
		gap: 12px;
		margin-top: 4px;
		padding-top: 12px;
		border-top: 1px solid var(--border);
	}
	.prompts-body {
		display: flex;
		flex-direction: column;
		gap: 12px;
	}
	.prompt-card {
		display: flex;
		flex-direction: column;
		gap: 8px;
		padding: 12px;
		border: 1px solid var(--border);
		border-radius: var(--radius-sm);
		background: var(--item-bg, var(--bg));
	}
	.prompt-card.dim {
		background: transparent;
	}
	.task-state {
		display: flex;
		align-items: center;
		gap: 8px;
		font-size: var(--fs-xs);
		line-height: 18px;
		color: var(--text-dim);
	}
	section :global(.seg.sm) {
		min-width: min(100%, 216px);
		max-width: 100%;
	}
	section :global(.seg.sm > button) {
		height: auto;
		min-height: calc(var(--control-h-sm) - 2px);
		padding: 4px;
		white-space: normal;
		word-break: keep-all;
		overflow-wrap: anywhere;
	}
	.refresh :global(.seg.sm) { min-width: min(100%, 320px); }
	.refresh :global(.seg.sm > button) {
		font-size: var(--fs-sm);
	}
	@media (pointer: coarse) {
		section :global(.seg.sm > button),
		section :global(.acc.line > .head),
		.prompts-body :global(.btn.sm),
		section .prompt-actions :global(.btn.sm),
		.prompt-card input { min-height: 44px; }
	}
	/* Keep the slide clipped without making the fold a separate scrollport. */
	section > :global(.acc.line > .body) { overflow: clip; }
	.prompts-body :global(:is(input, textarea, button)) { scroll-margin-bottom: 88px; }
	.card-title {
		font-size: var(--fs-sm);
		line-height: 20px;
		font-weight: 500;
		color: var(--text);
	}
	.overrides-body {
		display: flex;
		flex-direction: column;
		gap: 12px;
	}
	.over-field {
		display: flex;
		flex-direction: column;
		gap: 4px;
	}
	.over-head {
		flex-wrap: wrap;
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 8px;
		min-height: 28px;
	}
	.over-label {
		flex-wrap: wrap;
		display: inline-flex;
		align-items: center;
		gap: 8px;
		font-size: var(--fs-xs);
		line-height: 16px;
		color: var(--text-dim);
	}
	.area {
		height: auto;
		min-height: 96px;
		padding: 8px 12px;
		resize: vertical;
		font-family: var(--mono);
		font-size: var(--fs-xs);
		line-height: 20px;
	}
	.locked-box {
		display: flex;
		flex-direction: column;
		gap: 4px;
		padding: 8px 12px;
		border: 1px dashed var(--border-strong);
		border-radius: var(--radius-sm);
		background: var(--bg-code);
	}
	.locked-label {
		font-size: var(--fs-xs);
		line-height: 16px;
		color: var(--text-dim);
		font-weight: 500;
	}
	.locked-pre {
		margin: 0;
		font-family: var(--mono);
		font-size: var(--fs-xs);
		line-height: 16px;
		color: var(--text-dim);
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}
	.prompt-actions.pending {
		position: sticky;
		bottom: 0;
		z-index: 1;
	}
	.prompt-actions p {
		flex-basis: 100%;
		max-height: 20vh;
		overflow: auto;
	}
	.prompt-actions span { flex: 1; }
	.reset { align-self: flex-start; }

	.prompt-actions :global(.btn.sm) {
		white-space: normal;
		height: auto;
		min-height: var(--control-h-sm);
		padding: 4px 8px;
	}
	.prompt-actions {
		flex-wrap: wrap;
		background: var(--bg-set);
		border-top: 1px solid var(--border);
		padding-block: 8px;
		display: flex;
		align-items: center;
		gap: 8px;
	}
</style>
