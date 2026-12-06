<script lang="ts">
	import StartActions from "../chat/StartActions.svelte";
	import { t } from "../../lib/i18n";
	import HeroMark from "../ui/HeroMark.svelte";
	import ExtensionPart from "../extensions/ExtensionPart.svelte";
</script>

<div class="welcome" data-part="welcome">
	<div class="face" data-logo-frame aria-hidden="true"><HeroMark size={56} /></div>
	<!-- an extension may replace what is under the mark (`pane.welcome`), never the mark itself (lib/pipaya-logo.ts) -->
	<ExtensionPart part="pane.welcome">
		<div class="copy">
			<h1>{t("무엇을 함께 작업할까요?")}</h1>
			<p class="sub">{t("파일을 읽고, 수정하고, 명령을 실행합니다.")}</p>
		</div>

		<StartActions />
	</ExtensionPart>
</div>

<style>
	.welcome {
		margin: auto;
		width: 100%;
		max-width: 680px;
		min-height: min(240px, 100%);
		padding: 16px;
		position: relative;
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		text-align: center;
		animation: fade var(--motion-slow) var(--ease) both;
	}
	@keyframes fade {
		from {
			opacity: 0;
			transform: translateY(10px);
		}
	}
	.face {
		position: relative;
		margin-bottom: 16px;
		display: grid;
		user-select: none;
	}
	.copy {
		position: relative;
		display: flex;
		flex-direction: column;
		align-items: center;
	}
	h1 {
		text-wrap: balance;
		margin: 0;
		font-size: clamp(18px, 4vw, 22px);
		font-weight: 650;
		letter-spacing: -0.03em;
		line-height: 28px; /* whole pixels: 1.15 of a 4vw size put the mark and copy on fractional y */
	}
	.sub {
		margin: 4px 0 0;
		font-size: var(--fs-sm);
		line-height: 20px; /* whole pixels (rule 3) */
		color: var(--text-dim);
		text-wrap: balance;
	}
	/* a phone on its side leaves ~135px above the composer: the mark pushed the title and the "model" notice out of
	   view, so there the words come first and the mark steps aside */
	@media (max-height: 480px) {
		.face {
			display: none;
		}
	}
</style>
