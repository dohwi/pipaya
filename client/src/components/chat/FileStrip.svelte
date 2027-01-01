<script lang="ts">
	import { chipIn, chipOut, reflow } from "../../lib/motion";
	import { app } from "../../lib/store.svelte";
	import { t } from "../../lib/i18n";
	import type { MediaAttachment } from "../../lib/composer/media-attachments";
	import type { FileDraft } from "../../lib/files";
	import ComposerStrip from "./ComposerStrip.svelte";
	import FileChip from "./FileChip.svelte";

	/** Non-image files waiting in the composer, one removable chip each. */
	let { files, media, onremove }: { files: FileDraft[]; media: readonly MediaAttachment[]; onremove: (id: string) => void } = $props();
	function detail(plan: MediaAttachment | undefined): string | undefined {
		if (!plan) return undefined;
		if ("kind" in plan) return plan.kind === "video" ? t("영상 정보와 모델이 요청한 구간의 화면·소리만 전달됩니다.") : t("모델에 원본 오디오가 전달됩니다.");
		if (plan.fallback === "model") return t("현재 모델이 이 미디어 입력을 지원하지 않아 일반 파일로 첨부됩니다.");
		if (plan.fallback === "size") return t("미디어 입력 용량 제한을 넘어 일반 파일로 첨부됩니다.");
		return t("지원하지 않는 미디어 형식이어서 일반 파일로 첨부됩니다.");
	}
</script>

<ComposerStrip reveal={files.at(-1)?.id}>
	{#each files as f, i (f.id)}
		{@const plan = media[i]}
		<div class="fchip-slot" class:dense={files.length > 2} animate:reflow in:chipIn out:chipOut>
			<FileChip
				name={f.name} size={f.size} preview={f.preview} onopen={() => app.openDraftFile(f)}
				status={plan ? "kind" in plan ? plan.kind === "video" ? t("구간 전달") : t("원본 전달") : t("일반 파일") : undefined}
				statusDetail={detail(plan)} onremove={() => onremove(f.id)}
			/>
		</div>
	{/each}
</ComposerStrip>

<style>
	/* the slot is the strip's flex item: mirror FileChip's 260px cap so intrinsic max-content cannot stretch the slot past the card */
	.fchip-slot { display: flex; flex: none; min-width: 0; max-width: min(260px, 100%); }
	/* Leave part of the previous chip visible as a scroll cue, including its remove badge. */
	.dense { max-width: min(228px, max(180px, 84%), 100%); }
	.fchip-slot :global(.rm) { scroll-margin-inline: 12px; }
</style>

