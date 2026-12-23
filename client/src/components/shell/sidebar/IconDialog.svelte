<script lang="ts">
	import { untrack } from "svelte";
	import { ICON_COLORS, ICON_COLOR_NAMES, oneCharacter, type IconColor, type SidebarIcon } from "@shared/sidebar-icons";
	import { errorText } from "../../../lib/api";
	import { msg, t } from "../../../lib/i18n";
	import { iconFileToBase64 } from "../../../lib/model-icon-image";
	import { app } from "../../../lib/store.svelte";
	import Button from "../../ui/Button.svelte";
	import DialogBody from "../../ui/DialogBody.svelte";
	import DialogFooter from "../../ui/DialogFooter.svelte";
	import FormField from "../../ui/FormField.svelte";
	import Modal from "../../ui/Modal.svelte";
	import Segmented from "../../ui/Segmented.svelte";
	import ProjectMark from "./ProjectMark.svelte";

	/**
	 * Choose the icon of a sidebar project or folder: the automatic one, a letter or emoji on a colour, or a picture.
	 * Kept by the server under `key`, so every device and the agents' `sidebar` tool see the same one.
	 */
	let { server, key, title, face, onclose }: { server: string; key: string; title: string; face: { id: string; name: string; seed: string }; onclose: () => void } = $props();

	const COLOR_LABEL: Record<IconColor, string> = { gray: msg("회색"), red: msg("빨강"), orange: msg("주황"), yellow: msg("노랑"), green: msg("초록"), teal: msg("청록"), blue: msg("파랑"), purple: msg("보라"), pink: msg("분홍") };
	const link = untrack(() => app.links[server]);
	const saved = untrack(() => link?.sidebarIcons?.[key]);
	let kind = $state<"auto" | "tile" | "image">(saved?.image ? "image" : saved ? "tile" : "auto");
	let text = $state(saved?.text ?? "");
	let color = $state<IconColor | undefined>(saved?.color);
	let image = $state(saved?.image);
	let busy = $state<"" | "upload" | "save">("");
	let file = $state<HTMLInputElement | null>(null);

	const letter = $derived(oneCharacter(text));
	const badText = $derived(!!text.trim() && !letter);
	const draft = $derived<SidebarIcon | undefined>(
		kind === "image" ? (image ? { image } : undefined) : kind === "tile" && (letter || color) ? { ...(letter ? { text: letter } : {}), ...(color ? { color } : {}) } : undefined,
	);
	const ready = $derived(!busy && (kind === "auto" || (!!draft && !(kind === "tile" && badText))));

	async function upload(e: Event) {
		const input = e.currentTarget as HTMLInputElement;
		const f = input.files?.[0];
		input.value = "";
		if (!f || !link || busy) return;
		busy = "upload";
		try {
			image = (await link.api.uploadIcon(await iconFileToBase64(f))).icon;
		} catch (err) {
			app.toast(errorText(err), "error");
		} finally {
			busy = "";
		}
	}

	async function save(e: SubmitEvent) {
		e.preventDefault();
		if (!ready || !link) return;
		busy = "save";
		try {
			await link.setSidebarIcon(key, kind === "auto" ? null : draft!);
			app.toast(kind === "auto" ? t("자동 아이콘으로 되돌렸습니다") : t("아이콘을 바꿨습니다"), "ok");
			onclose();
		} catch (err) {
			app.toast(errorText(err), "error");
		} finally {
			busy = "";
		}
	}
</script>

<Modal {onclose} title={t("아이콘 바꾸기")} sub={title} width="s" portal safeArea dismissible={busy !== "save"}>
	<form id="icon-form" onsubmit={save}>
		<DialogBody gap>
			<div class="top">
				<span class="preview"><ProjectMark {server} id={face.id} name={face.name} seed={face.seed} dirs={[]} fallback="folder" custom={draft} size={32} /></span>
				<Segmented label={t("아이콘")} value={kind} options={[{ id: "auto", label: t("자동") }, { id: "tile", label: t("글자·이모지") }, { id: "image", label: t("이미지") }]} onchange={(k) => (kind = k)} />
			</div>
			{#if kind === "auto"}
				<p class="note">{t("폴더의 .agents/icon.png나 저장소의 로고를 쓰고, 없으면 이름의 첫 글자를 보여 줍니다")}</p>
			{:else if kind === "tile"}
				<FormField label={t("글자나 이모지 하나")} hint={t("비워 두면 이름의 첫 글자를 씁니다")}>
					<input class="field" bind:value={text} maxlength={40} aria-invalid={badText} autocomplete="off" />
				</FormField>
				<FormField label={t("색")} group>
					<div class="colors">
						<button type="button" class="swatch auto" aria-pressed={!color} onclick={() => (color = undefined)}>{t("자동")}</button>
						{#each ICON_COLOR_NAMES as c (c)}
							<button type="button" class="swatch" style:--hue={ICON_COLORS[c].hue} style:--chroma={ICON_COLORS[c].chroma} aria-pressed={color === c} aria-label={t(COLOR_LABEL[c])} title={t(COLOR_LABEL[c])} onclick={() => (color = c)}></button>
						{/each}
					</div>
				</FormField>
			{:else}
				<FormField label={t("이미지")} hint={t("PNG·JPEG·WebP, 정사각형에 가까울수록 좋습니다.")} group>
					<div><Button disabled={!!busy} onclick={() => file?.click()}>{busy === "upload" ? t("올리는 중…") : image ? t("다른 이미지 고르기") : t("이미지 고르기")}</Button></div>
					<input bind:this={file} type="file" accept="image/png,image/jpeg,image/webp" hidden onchange={upload} />
				</FormField>
			{/if}
		</DialogBody>
	</form>
	<DialogFooter>
		<Button disabled={busy === "save"} onclick={onclose}>{t("취소")}</Button>
		<Button variant="primary" type="submit" form="icon-form" disabled={!ready}>{t("저장")}</Button>
	</DialogFooter>
</Modal>

<style>
	form {
		display: contents;
	}
	.top {
		display: flex;
		align-items: center;
		gap: 12px;
	}
	.top > :global(.seg) {
		flex: 1;
		min-width: 0;
	}
	.preview {
		display: grid;
		place-items: center;
		flex: none;
		width: 32px;
		height: 32px;
	}
	.note {
		margin: 0;
		font-size: var(--fs-sm);
		line-height: 20px;
		color: var(--text-dim);
	}
	.colors {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
	}
	.swatch {
		width: 28px;
		height: 28px;
		padding: 0;
		border: 1px solid transparent;
		border-radius: var(--radius-sm);
		background: oklch(0.52 var(--chroma) var(--hue));
	}
	.swatch.auto {
		width: auto;
		padding: 0 8px;
		border-color: var(--border-strong);
		background: none;
		color: var(--text-dim);
		font-size: var(--fs-sm);
	}
	.swatch[aria-pressed="true"] {
		outline: 2px solid var(--text);
		outline-offset: 1px;
	}
	@media (pointer: coarse) {
		.swatch {
			width: 40px;
			height: 40px;
		}
	}
</style>
