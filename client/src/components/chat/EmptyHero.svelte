<script lang="ts">
	import HeroMark from "../ui/HeroMark.svelte";
	import StartActions from "./StartActions.svelte";
	import ExtensionPart from "../extensions/ExtensionPart.svelte";
	import { t } from "../../lib/i18n";

	let { paneId }: { paneId: string } = $props();
</script>

<div class="hello">
	<div class="face" data-logo-frame aria-hidden="true"><HeroMark size={56} /></div>
	<!-- an extension may replace what is under the mark (`pane.empty`), never the mark itself (lib/pipaya-logo.ts) -->
	<div class="under">
		<ExtensionPart part="pane.empty" props={{ paneId }}>
			<h1 class="greet">{t("무엇을 해볼까요?")}</h1>
			<StartActions />
		</ExtensionPart>
	</div>
</div>

<style>
	.hello {
		position: absolute;
		inset: 0;
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		padding: 16px;
		pointer-events: none;
		user-select: none;
		text-align: center;
	}
	.face {
		display: grid;
	}
	/* what an extension draws under the mark (pane.empty) can be clicked; the empty area around it lets clicks through */
	.under {
		display: contents;
		pointer-events: auto;
	}
	.greet {
		margin: 16px 0 0;
		font-size: var(--fs-2xl);
		font-weight: 600;
		line-height: 28px;
		letter-spacing: -0.01em;
		color: var(--text);
		text-wrap: balance;
		word-break: keep-all;
		animation: rise var(--motion-slow) var(--ease) 60ms both;
	}
	@keyframes rise {
		from {
			opacity: 0;
			transform: translateY(8px);
		}
	}
	/* a phone on its side: the mark would push the start actions out of the short area above the composer (Welcome.svelte) */
	@media (max-height: 480px) {
		.face {
			display: none;
		}
		.greet {
			margin-top: 0;
		}
	}
</style>
