<script lang="ts">
	import SettingGroup from "./SettingGroup.svelte";
	import ConfirmButton from "../ui/ConfirmButton.svelte";
	import Icon from "../ui/Icon.svelte";
	import Segmented from "../ui/Segmented.svelte";
	import SettingRow from "../ui/SettingRow.svelte";
	import Switch from "../ui/Switch.svelte";
	import { msg, t } from "../../lib/i18n";
	import { app } from "../../lib/store.svelte";
	import { DEFAULT_FOOTER, type FooterAlign, type FooterItemId, type FooterLayout, type FooterSpeed } from "../../lib/footer-prefs";

	/** Footer = the line of counts and figures under the input. Which items show, their order, and how a full line behaves; this device only. */
	const labels: Record<FooterItemId, { name: string; icon: string }> = {
		elapsed: { name: msg("이번 실행 경과 시간"), icon: "clock" },
		agents: { name: msg("AGENTS.md"), icon: "file" },
		skills: { name: msg("스킬"), icon: "skill" },
		mcp: { name: msg("MCP 서버"), icon: "plug" },
		roles: { name: msg("서브에이전트 역할"), icon: "bot" },
		templates: { name: msg("프롬프트 템플릿"), icon: "prompt" },
		commands: { name: msg("확장 명령"), icon: "list" },
		context: { name: msg("컨텍스트 사용량"), icon: "bolt" },
		cost: { name: msg("누적 비용"), icon: "dollar" },
		cache: { name: msg("캐시 적중률"), icon: "cache" },
		speed: { name: msg("출력 속도"), icon: "gauge" },
	};
	const layouts: { id: FooterLayout; label: string }[] = [
		{ id: "auto", label: msg("자동") },
		{ id: "wrap", label: msg("줄바꿈") },
		{ id: "scroll", label: msg("한 줄 스크롤") },
	];
	const aligns: { id: FooterAlign; label: string }[] = [
		{ id: "center", label: msg("가운데") },
		{ id: "start", label: msg("왼쪽") },
	];
	const speeds: { id: FooterSpeed; label: string }[] = [
		{ id: "latest", label: msg("요청별") },
		{ id: "average", label: msg("평균") },
		{ id: "both", label: msg("함께") },
	];
	const f = $derived(app.prefs.footer);
	const changed = $derived(JSON.stringify(f) !== JSON.stringify(DEFAULT_FOOTER));
</script>

<SettingGroup label={t("푸터")} value={changed ? t("변경됨") : undefined}>
<div class="fields">
<span class="hint">{t("입력창 아래 줄에 띄울 항목과 순서입니다. 이 기기에만 적용됩니다")}</span>

<details>
	<summary>{t("표시할 항목")}<Icon name="chevron-down" /></summary>
	<div class="list" role="list">
		{#each f.order as id, i (id)}
			{@const shown = !f.hidden.includes(id)}
			<div class="item" class:off={!shown} role="listitem">
				<Icon name={labels[id].icon as never} />
				<span class="name">{t(labels[id].name)}</span>
				<Switch checked={shown} label={t(labels[id].name)} onchange={(on) => app.prefs.toggleFooterItem(id, on)} />
				<button class="mv tap" aria-label={t("위로")} disabled={i === 0} onclick={() => app.prefs.moveFooterItem(id, -1)}><Icon name="arrow-up" /></button>
				<button class="mv tap" aria-label={t("아래로")} disabled={i === f.order.length - 1} onclick={() => app.prefs.moveFooterItem(id, 1)}><Icon name="arrow-down" /></button>
			</div>
		{/each}
	</div>
</details>

<SettingRow label={t("출력 속도 표시")} hint={t("요청별은 작성 중인 응답의 실시간 속도와 마지막 응답의 속도입니다. 평균은 불러온 응답 기준이며, 눌러서 여는 상세 정보에는 항상 둘 다 나옵니다")}>
	<Segmented size="sm" full={false} label={t("출력 속도 표시")} value={f.speed} options={speeds.map((o) => ({ id: o.id, label: t(o.label) }))} onchange={(speed) => app.prefs.setFooter({ speed })} />
</SettingRow>
<SettingRow label={t("항목이 많을 때")} hint={t("자동은 좁은 화면에서만 한 줄로 스크롤합니다. 줄바꿈은 입력창이 위아래로 움직일 수 있습니다")}>
	<Segmented size="sm" full={false} label={t("항목이 많을 때")} value={f.layout} options={layouts.map((o) => ({ id: o.id, label: t(o.label) }))} onchange={(layout) => app.prefs.setFooter({ layout })} />
</SettingRow>
<SettingRow label={t("정렬")}>
	<Segmented size="sm" full={false} label={t("푸터 정렬")} value={f.align} options={aligns.map((o) => ({ id: o.id, label: t(o.label) }))} onchange={(align) => app.prefs.setFooter({ align })} />
</SettingRow>

{#if changed}
	<ConfirmButton size="sm" confirmLabel={t("정말 초기화")} onconfirm={() => app.prefs.resetFooter()}>{t("기본값으로")}</ConfirmButton>
{/if}
</div>
</SettingGroup>

<style>
	summary {
		display: flex;
		align-items: center;
		justify-content: space-between;
		min-height: 40px;
		padding-inline: 8px;
		margin-inline: -8px; /* Extend the wash into the gutter without moving the label or chevron. */
		border-radius: var(--radius-sm);
		cursor: pointer;
	}
	summary:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
	summary::-webkit-details-marker { display: none; }
	details[open] summary :global(svg) { transform: rotate(180deg); }
	.hint {
		line-height: 16px; /* whole-pixel line: the body's 1.55 left this card 0.6px off the grid from here down */
	}
	.fields { display: flex; flex-direction: column; gap: 12px; }
	.fields > :global(.btn) { align-self: flex-end; }
	.list {
		display: flex;
		flex-direction: column;
		gap: 1px; /* hairline between rows, like the other lists */
	}
	.item {
		display: flex;
		align-items: center;
		gap: 8px;
		height: 40px;
		font-size: var(--fs-md);
		line-height: 20px;
		color: var(--text);
	}
	.item.off .name,
	.item.off > :global(.ic) {
		color: var(--text-faint);
	}
	.name {
		flex: 1;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.mv {
		display: grid;
		place-items: center;
		width: 32px;
		height: 32px;
		border-radius: var(--radius-control);
		color: var(--text-dim);
	}
	@media (hover: hover) {
		.mv:hover:not(:disabled) {
			background: var(--bg-hover);
			color: var(--text);
		}
	}
	/* Centres are 40px apart horizontally and 41px vertically. Cap every hit box in the row. */
	@media (pointer: coarse) {
		.item :global(.tap)::after {
			width: 40px;
			height: 40px;
		}
	}
	.mv:is(:active, :global([data-touch-press])):not(:disabled) {
		background: var(--bg-press);
		color: var(--text);
	}
	.mv:disabled {
		color: var(--disabled-fg);
	}
</style>
