<script lang="ts">
	import Icon from "../ui/Icon.svelte";
	import { t } from "../../lib/i18n";
	import { sizeLabel } from "../../lib/files";
	import type { SendingState } from "../../lib/store.svelte";

	/** Replaces the composer's toolbar during upload. Keep its height and the cancel target stable across phases. */
	let { state: upload, oncancel }: { state: SendingState; oncancel: () => void } = $props();

	const pct = $derived(upload.waiting || upload.progress === null ? null : Math.round(upload.progress * 100));
	const phase = $derived(upload.waiting ? t("처리 중") : t("업로드 중"));
</script>

<div class="up-row" role="group" aria-label={t("파일 업로드")}>
	<button type="button" class="cancel tap" onclick={oncancel} data-tip={t("업로드 취소")} aria-label={t("업로드 취소")}>
		<Icon name="x" />
	</button>
	<span class="label" role="status" data-tip={phase}>{phase}</span>
	{#if pct !== null}
		<span class="pct">{pct}%</span>
	{/if}
	<div class="track" role="progressbar" aria-label={phase} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct ?? undefined}>
		<div class="fill" class:indeterminate={pct === null} style:width={pct === null ? undefined : `${pct}%`}></div>
	</div>
	{#if !upload.waiting && upload.total > 0}
		<span class="bytes">{sizeLabel(upload.loaded)} / {sizeLabel(upload.total)}</span>
	{/if}
</div>

<style>
	.up-row {
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 4px var(--composer-line) 8px calc(var(--composer-line) - 9px); /* align 19px glyph in its 38px target with the toolbar */
		min-width: 0;
		font-size: var(--fs-sm);
		line-height: 20px;
		font-variant-numeric: tabular-nums;
		white-space: nowrap;
	}
	.cancel {
		display: grid;
		place-items: center;
		width: 38px;
		height: 38px;
		flex: none;
		border-radius: 50%;
		color: var(--text-dim);
		background: transparent;
	}
	@media (hover: hover) {
		.cancel:hover {
			background: var(--danger-soft);
			color: var(--danger);
		}
	}
	.cancel:is(:active, :global([data-touch-press])) {
		background: var(--danger-soft);
		color: var(--danger);
	}
	.cancel :global(svg) {
		width: 19px;
		height: 19px;
	}
	.label {
		overflow: hidden;
		text-overflow: ellipsis;
		font-weight: 500;
		color: var(--text);
	}
	.pct {
		flex: none;
		font-weight: 600;
		color: var(--text);
		min-width: 36px;
	}
	.track {
		flex: 1;
		min-width: 32px;
		height: 4px;
		border-radius: 2px;
		background: var(--border);
		overflow: hidden;
	}
	.fill {
		height: 100%;
		border-radius: inherit;
		background: var(--primary);
		transition: width var(--motion-fast) linear;
	}
	/* An unknown total is not 100%, even when the moving cue is disabled. */
	.indeterminate {
		background: repeating-linear-gradient(115deg, var(--primary) 0 4px, transparent 4px 8px);
	}
	@media (prefers-reduced-motion: no-preference) {
		:global(html:not([data-reduced-motion="true"])) .indeterminate {
			width: 40%;
			background: var(--primary);
			animation: slide 1.4s ease-in-out infinite alternate;
		}
	}
	@keyframes slide {
		to { transform: translateX(150%); }
	}
	.bytes {
		flex: none;
		font-size: var(--fs-xs);
		color: var(--text-dim);
	}
	@container (max-width: 480px) {
		.up-row { padding-bottom: 4px; }
		.bytes { display: none; }
	}
	@container (max-width: 280px) {
		.up-row { gap: 4px; }
		.track { min-width: 16px; }
	}
</style>
