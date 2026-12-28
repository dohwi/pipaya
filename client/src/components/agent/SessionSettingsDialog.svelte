<script lang="ts">
	import { sessionNote, saveSessionNote } from "../../lib/session-note";
	import CliApproval from "../settings/CliApproval.svelte";
	import AcpPermissionSetting from "../settings/AcpPermissionSetting.svelte";
	import { untrack } from "svelte";
	import { ApiError, errorText, type PatchSessionInput } from "../../lib/api";
	import { copyText } from "../../lib/clipboard";
	import { t } from "../../lib/i18n";
	import { sessionTitle } from "../../lib/session-title";
	import { app } from "../../lib/store.svelte";
	import { groupTools, toolLabel, toolTooltip } from "../../lib/tool-settings";
	import Button from "../ui/Button.svelte";
	import DialogBody from "../ui/DialogBody.svelte";
	import DialogFooter from "../ui/DialogFooter.svelte";
	import FormField from "../ui/FormField.svelte";
	import IconButton from "../ui/IconButton.svelte";
	import Modal from "../ui/Modal.svelte";
	import Notice from "../ui/Notice.svelte";
	import Segmented from "../ui/Segmented.svelte";
	import SettingRow from "../ui/SettingRow.svelte";

	let { target }: { target: { serverId: string; id: string } } = $props();
	// Keyed by the clicked row, not the focused chat (which can even be on another server).
	const { serverId, id } = untrack(() => target);
	const link = $derived(app.links[serverId]);
	const session = $derived(link?.sessionById.get(id));
	const server = $derived(app.servers.find((item) => item.id === serverId));
	const initial = untrack(() => session);
	const initialTitle = untrack(() => sessionTitle(initial?.title));
	let title = $state(initialTitle);
	let name = $state(initial?.name ?? "");
	let purpose = $state(initial?.purpose ?? "");
	const handle = $derived(name.trim().replace(/^@/, ""));
	const supported = initial?.toolOverrides !== undefined;
	const acp = $derived(serverId === app.serverId && id === app.activeId ? app.chat?.acp : undefined);
	const originalNote = sessionNote(serverId, id);
	let note = $state(originalNote);
	const cli = $derived(session?.runtime === "acp");
	const info = $derived(link?.toolsInfo);
	const groups = $derived(info ? groupTools({ ...info, toggleable: cli && info.acp ? info.acp : info.toggleable }).filter((g) => g.rows.length) : []);
	let busy = $state(false);
	let error = $state("");
	// Track only edits. Other devices' changes to untouched choices are kept on save.
	let edits = $state<Record<string, boolean | null>>({});
	const overrides = $derived.by(() => {
		const next = { ...session?.toolOverrides };
		for (const [key, value] of Object.entries(edits)) {
			if (value === null) delete next[key];
			else next[key] = value;
		}
		return next;
	});
	const patch = $derived.by(() => {
		const result: PatchSessionInput = {};
		if (title.trim() !== initialTitle) result.title = title.trim();
		if (handle !== initial?.name) result.name = handle;
		if (purpose.trim() !== initial?.purpose) result.purpose = purpose.trim();
		const changes = Object.entries(edits).filter(([key]) => overrides[key] !== session?.toolOverrides?.[key]);
		if (changes.length) result.toolOverrides = Object.fromEntries(changes);
		return result;
	});
	const changed = $derived(Object.keys(patch).length > 0);
	const canSave = $derived(!busy && session && (changed ? link?.online && title.trim() && handle : note !== originalNote));
	function resetTools() {
		edits = Object.fromEntries(Object.keys(session?.toolOverrides ?? {}).map((key) => [key, null]));
	}
	function close() {
		if (app.ui.sessionSettings === target) app.ui.sessionSettings = null;
	}
	async function copyId() {
		const ok = await copyText(id);
		app.toast(ok ? t("복사됨") : t("복사하지 못했습니다"), ok ? "ok" : "error");
	}
	async function save(e: SubmitEvent) {
		e.preventDefault();
		const current = link;
		if (!current || !canSave) return;
		busy = true;
		error = "";
		try {
			if (changed) {
				const saved = await current.api.patchSession(id, patch);
				if (current !== link) return;
				const i = current.data.sessions.findIndex((s) => s.id === id);
				if (i >= 0 && !saved.closed) current.data.sessions[i] = saved;
			}
			if (note !== originalNote && !saveSessionNote(serverId, id, note)) {
				error = t("이 기기에 개인 메모를 저장하지 못했습니다.");
				return;
			}
			close();
		} catch (e) {
			const reason = e instanceof ApiError ? e.data?.reason : undefined;
			error = reason === "name_taken" ? t("이미 사용 중인 @이름입니다.")
				: reason === "invalid_name" ? t("@이름은 글자, 숫자, - 또는 _로 1~30자까지 입력하세요.") : errorText(e);
		} finally {
			busy = false;
		}
	}
</script>

<Modal roomy title={t("세션 설정")} sub={server && app.servers.length > 1 ? app.serverLabel(server) : null} width="l" maxHeight="760px" safeArea onclose={close} dismissible={!busy}>
	<form id="session-settings" onsubmit={save}>
		<DialogBody gap {busy}>
			{#if session}
				<div class="identity">
					<FormField label={t("대화 제목")}>
						<input class="field" bind:value={title} data-tip={title} maxlength="200" required disabled={busy} />
					</FormField>
					<FormField label={t("대화 @이름")}>
						<input class="field mono" bind:value={name} data-tip={name} maxlength="30" required disabled={!supported || busy} autocapitalize="none" spellcheck="false" />
					</FormField>
				</div>
				<FormField label={t("대화 역할")}>
					<input class="field" bind:value={purpose} data-tip={purpose} maxlength="200" disabled={busy} />
				</FormField>
				<FormField label={t("개인 메모 · 이 기기에만 저장")}>
					<textarea class="field" rows="3" maxlength="4000" bind:value={note} disabled={busy}></textarea>
				</FormField>
				{#if cli && acp}<CliApproval {id} {serverId} />{/if}
				{#if cli && acp?.modes.length}
					<AcpPermissionSetting {serverId} {id} title={sessionTitle(session.title)} {acp} />
				{/if}
				<div class="session-id hint">
					<span>{t("세션 ID")}</span>
					<span class="mono">{id}</span>
					<IconButton icon="copy" size="sm" label={t("세션 ID 복사")} tip onclick={copyId} />
				</div>
				<div class="intro">
					<div class="tool-head">
						<h3>{t("에이전트 도구")}</h3>
						{#if supported}
							<Button size="sm" variant="ghost" disabled={busy || !Object.keys(overrides).length} onclick={resetTools}>{t("도구 기본값 복원")}</Button>
						{/if}
					</div>
					{#if supported && info}
						<p class="hint">{t("기본값은 서버 설정을 따릅니다. 켜기와 끄기는 이 세션에만 적용됩니다.")}</p>
						{#if cli}<p class="hint">{t("CLI 실행 승인은 질문 도구와 별개입니다.")}</p>{/if}
					{:else}
						<p class="hint">{t("이 서버는 아직 이 기능을 지원하지 않습니다. 서버를 업데이트하세요")}</p>
					{/if}
				</div>
				{#if supported}
					{#each groups as group (group.id)}
						<section aria-label={t(group.label)}>
							<h4>{t(group.label)}</h4>
							{#each group.rows as row (row.name)}
								{@const value = overrides[row.name]}
								<div class="choice" data-tip={toolTooltip(row.name)}>
									<SettingRow label={toolLabel(row.name)} hint={row.name === "ask_user" ? toolTooltip(row.name) : undefined}>
										<Segmented size="sm" scale full={false} label={toolLabel(row.name)} value={value === undefined ? "inherit" : value ? "on" : "off"}
											options={[
												{ id: "inherit", label: row.on ? t("기본값 · 켜짐") : t("기본값 · 꺼짐"), disabled: busy },
												{ id: "on", tone: "info", label: t("켜기"), disabled: busy },
												{ id: "off", tone: "info", label: t("끄기"), disabled: busy },
											]}
											onchange={(choice) => (edits[row.name] = choice === "inherit" ? null : choice === "on")} />
									</SettingRow>
								</div>
							{/each}
						</section>
					{/each}
				{/if}
			{:else}
				<Notice tone="danger">{t("대화를 찾을 수 없습니다.")}</Notice>
			{/if}
		</DialogBody>
	</form>
	<DialogFooter rule wrap>
		{#snippet above()}
			{#if error}<Notice tone="danger" size="sm">{error}</Notice>{/if}
		{/snippet}
		<Button disabled={busy} onclick={close}>{t("취소")}</Button>
		<Button type="submit" form="session-settings" variant="primary" {busy} disabled={!canSave}>{t("저장")}</Button>
	</DialogFooter>
</Modal>

<style>
	form { display: contents; }
	.identity {
		display: grid;
		grid-template-columns: 3fr 2fr;
		gap: 12px;
	}
	.session-id {
		display: grid;
		grid-template-columns: auto minmax(0, 1fr) auto;
		align-items: center;
		gap: 8px;
		line-height: 16px;
	}
	.session-id .mono {
		overflow-wrap: anywhere;
		user-select: text;
	}
	.session-id :global(.iconbtn) { margin-right: -8px; /* align the 16px copy glyph with the field edge */ }
	.tool-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		flex-wrap: wrap;
		gap: 4px 8px;
	}
	.tool-head :global(.btn) {
		/* Align the ghost label with the field edge; keep the focus ring inside the gutter. */
		padding-inline: 8px;
		margin-right: -9px; /* 8px inset plus transparent border */
	}
	.tool-head :global(.btn:not(:disabled)) { color: var(--info); }
	.intro {
		display: grid;
		gap: 4px;
		border-top: 1px solid var(--border);
		padding-top: 16px;
	}
	h3, h4, p { margin: 0; }
	h3, h4 {
		font-size: var(--fs-md);
		font-weight: 600;
		line-height: 20px;
	}
	h4 {
		font-size: var(--fs-sm);
		color: var(--text-dim);
	}
	section { display: grid; gap: 8px; }
	section + section {
		border-top: 1px solid var(--border);
		padding-top: 12px;
	}
	.choice { overflow-wrap: anywhere; }
	/* Keep columns still when the longer default label changes weight on selection. */
	@media (min-width: 641px) {
		.choice :global(.seg) { width: 288px; }
	}
	@media (max-width: 640px) {
		.identity { grid-template-columns: minmax(0, 1fr); gap: var(--dlg-gap); }
		.session-id { grid-template-columns: minmax(0, 1fr) auto; gap: 4px 8px; }
		.session-id .mono { grid-column: 1; }
		.session-id :global(.iconbtn) { grid-column: 2; grid-row: 1 / span 2; }
		section { gap: 12px; }
	}
</style>
