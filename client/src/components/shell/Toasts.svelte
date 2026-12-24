<script lang="ts">
	import { tick } from "svelte";
	import { copyText } from "../../lib/clipboard";
	import { crashReport } from "../../lib/crash-report";
	import { t } from "../../lib/i18n";
	import { onPartFailure } from "../../lib/part-failure";
	import { modalCount, onModalStackChange } from "../../lib/dialog";
	import { app } from "../../lib/store.svelte";
	import { stageToastBox } from "../../lib/toast-stack";
	import { viewport } from "../../lib/viewport.svelte";
	import ToastStrip from "./ToastStrip.svelte";

	/**
	 * Floating global toast tray. Over the normal workspace it aligns to the chat stage (right of the sidebar, below the
	 * header and any pinned stage banners). Whenever a modal is open, it detaches from the stage and moves to the bottom
	 * centre of the viewport so it never covers modal headers, close buttons, or hangs off-centre past narrow dialogs.
	 */
	const STAGE_STRIPS = ".overlay > .banner, .overlay > .stack, .overlay > .strip";
	let box = $state<{ left: number; width: number; top: number } | null>(null);
	let overModal = $state(modalCount() > 0);

	$effect(() => {
		overModal = modalCount() > 0;
		return onModalStackChange((count) => {
			overModal = count > 0;
		});
	});

	/** A dialog that could not load or draw closes, and says so like any other failure. */
	$effect(() =>
		onPartFailure(({ error, loading }) => {
			const text = loading ? t("화면 일부를 불러오지 못했습니다") : t("화면 일부를 표시하지 못했습니다");
			const report = crashReport(error, { at: Date.now(), url: location.href, userAgent: navigator.userAgent });
			// opened again and failed again: one toast, not a pile
			for (const old of app.feedback.toasts.filter((x) => x.text === text)) app.feedback.dismissToast(old.id);
			app.toast(text, "error", undefined, loading
				? { label: t("새로고침"), run: () => location.reload() }
				: { label: t("오류 정보 복사"), run: async () => ((await copyText(report)) ? app.toast(t("복사됨"), "ok") : app.toast(t("복사하지 못했습니다"), "error")) });
		}),
	);

	function measure() {
		const stage = document.querySelector<HTMLElement>(".stage");
		if (!stage) return (box = null);
		const zoom = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--ui-zoom")) || 1;
		// the stage's overlay column: the top of the chat area, or under the graph view's header while that is open
		const r = (stage.querySelector<HTMLElement>(".overlay") ?? stage).getBoundingClientRect();
		// the strips at the top of that column (connection / version / "done" banners): toasts float right below them
		const above = [...stage.querySelectorAll<HTMLElement>(STAGE_STRIPS)].map((e) => e.getBoundingClientRect().bottom);
		const next = stageToastBox(r, above, zoom);
		if (box && next && box.left === next.left && box.width === next.width && box.top === next.top) return;
		box = next;
	}

	let measureRaf = 0;
	function scheduleMeasure() {
		if (measureRaf || overModal || (app.feedback.notices.length === 0 && app.globalToasts.length === 0)) return;
		measureRaf = requestAnimationFrame(() => {
			measureRaf = 0;
			measure();
		});
	}

	$effect(() => {
		// re-attach when the layout around the stage or zoom scale changes shape
		const hasItems = app.feedback.notices.length > 0 || app.globalToasts.length > 0;
		void [app.servers.length, app.compat, app.prefs.uiScale, overModal, app.sidebar.collapsed, app.sidebar.open, viewport.narrow, app.activeGroup?.id, app.graphOpen, app.net];
		if (overModal || !hasItems) return;
		let ro: ResizeObserver | undefined;
		let dead = false;
		tick().then(() => {
			if (dead) return;
			measure();
			ro = new ResizeObserver(scheduleMeasure);
			const stage = document.querySelector(".stage");
			const overlay = stage?.querySelector(".overlay");
			if (stage) ro.observe(stage);
			if (overlay) ro.observe(overlay);
			for (const e of stage?.querySelectorAll(STAGE_STRIPS) ?? []) ro.observe(e);
		});
		return () => {
			dead = true;
			if (measureRaf) {
				cancelAnimationFrame(measureRaf);
				measureRaf = 0;
			}
			ro?.disconnect();
		};
	});
</script>

<svelte:window onresize={scheduleMeasure} />

<div
	class="toasts"
	data-part="toasts"
	class:anchored={!!box && !overModal}
	class:bottom={overModal}
	style:left={box && !overModal ? `${box.left}px` : null}
	style:width={box && !overModal ? `${box.width}px` : null}
	style:top={box && !overModal ? `${box.top}px` : null}
	aria-live="polite"
>
	<div class="tray" class:bottom={overModal}>
		<ToastStrip toasts={app.globalToasts} notices={app.feedback.notices} fit={overModal} from={overModal ? "bottom" : "top"} />
	</div>
</div>

<style>
	.toasts {
		position: fixed;
		z-index: var(--z-toast); /* above every dialog: a toast raised from inside one (Settings, a graph quick look) is seen */
		left: 0;
		right: 0;
		top: var(--sat);
		display: flex;
		flex-direction: column;
		pointer-events: none;
	}
	.toasts.anchored {
		right: auto;
	}
	.toasts.bottom {
		top: auto;
		bottom: 0;
		padding-bottom: var(--sab);
		flex-direction: column-reverse;
	}
	.tray {
		padding: 12px 16px 0;
		pointer-events: none;
	}
	.tray.bottom {
		padding: 0 16px 12px;
	}
</style>
