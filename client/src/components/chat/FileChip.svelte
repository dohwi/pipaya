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
			<span class="nm"><span class="stem">{name.slice(0, name.length - suffix.length)}</span>{suffix}</span>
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
		width: 36px;
		height: 36px;
		border-radius: var(--radius-sm);
		object-fit: cover;
	}
	.ext {
		display: grid;
		place-items: center;
		font-size: var(--fs-2xs);
		color: var(--text-dim);
		background: var(--bg-hover);
	}
	.meta {
		display: flex;
		flex-direction: column;
		min-width: 0;
	}
	.nm {
		display: flex;
		min-width: 0;
		font-size: var(--fs-sm);
	}
	.stem {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.detail {
		display: flex;
		align-items: center;
		gap: 4px;
		line-height: 16px;
		white-space: nowrap;
	}
	.status {
		overflow: hidden;
		text-overflow: ellipsis;
		color: var(--text-dim);
		font-size: var(--fs-xs);
	}
	.sz {
		font-size: var(--fs-xs);
		color: var(--text-faint);
	}
</style>
