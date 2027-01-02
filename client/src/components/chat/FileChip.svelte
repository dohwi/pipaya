<script lang="ts">
	import { t } from "../../lib/i18n";
	import { extOf, sizeLabel } from "../../lib/files";
	import RemoveBadge from "./RemoveBadge.svelte";

	/** A file as a small card: a thumbnail (images) or the extension, the name and the size. A press opens the preview. */
	let { name, size, preview, onopen, onremove, status, statusDetail }: { name: string; size?: number; preview?: string; status?: string; statusDetail?: string; onopen?: () => void; onremove?: () => void } = $props();
	const suffix = $derived(name.match(/\.[a-z0-9]{1,12}$/i)?.[0] ?? "");
</script>

<span class="filechip">
	<button type="button" class="open" onclick={() => onopen?.()} disabled={!onopen} aria-label={status ? `${name}, ${status}` : t("{name} 미리보기", { name })} data-tip={statusDetail ? `${name} · ${statusDetail}` : name}>
		{#if preview}
			<img src={preview} alt="" />
		{:else}
			<span class="ext mono">{extOf(name)}</span>
		{/if}
		<span class="meta">
			<span class="nm"><span class="stem">{name.slice(0, name.length - suffix.length)}</span>{#if suffix}<span class="suffix">{suffix}</span>{/if}</span>
			{#if status}
				<span class="detail"><span class="status">{status}</span>{#if size !== undefined}<span class="sz mono">{sizeLabel(size)}</span>{/if}</span>
			{:else if size !== undefined}
				<span class="sz mono">{sizeLabel(size)}</span>
			{/if}
		</span>
	</button>
	{#if onremove}
		<RemoveBadge label={t("{name} 제거", { name })} onclick={() => onremove?.()} />
	{/if}
</span>

<style>
	.filechip {
		position: relative;
		display: flex;
		flex: none;
		max-width: min(260px, 100%);
	}
	.open {
		display: flex;
		align-items: center;
		gap: 8px;
		min-width: 0;
		max-width: 100%;
		height: 48px;
		padding: 0 12px 0 4px;
		text-align: left;
		border: 1px solid var(--border);
		border-radius: var(--radius);
		background: var(--bg-elev);
		color: var(--text);
		cursor: pointer;
	}
	.filechip:has(:global(.rm)) .open { padding-right: 20px; }
	.open:disabled {
		cursor: default;
	}
	@media (hover: hover) {
		.open:hover:not(:disabled) {
			border-color: var(--border-strong);
		}
	}
	.open img,
	.ext {
		flex: none;
		/* Reserve 48px for text + the gap. Drop the redundant badge as a unit, never show half of it. */
		width: 36px;
		max-width: round(down, max(0px, 100% - 56px), 36px);
		height: 36px;
		border-radius: var(--radius-sm);
		object-fit: cover;
	}
	.ext {
		text-align: center;
		align-content: center;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
		font-size: var(--fs-2xs);
		color: var(--text-dim);
		background: var(--bg-hover);
	}
	.meta {
		display: flex;
		flex-direction: column;
		min-width: 0;
		/* Sent messages inherit overflow-wrap:anywhere. Never break a suffix or a size. */
		white-space: nowrap;
		line-height: 16px;
	}
	.nm {
		display: flex;
		min-width: 0;
		font-size: var(--fs-sm);
		line-height: 20px;
	}
	.stem, .suffix, .sz, .status {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.suffix, .sz {
		flex: none;
		max-width: 100%;
	}
	.detail {
		display: flex;
		align-items: center;
		min-width: 0;
	}
	.status {
		color: var(--text-dim);
		font-size: var(--fs-xs);
	}
	.detail .sz { max-width: calc(100% - 4px); margin-left: 4px; }
	.sz {
		font-size: var(--fs-xs);
		color: var(--text-faint);
	}
</style>
