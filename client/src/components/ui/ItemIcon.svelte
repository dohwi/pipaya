<script lang="ts">
	import { t } from "../../lib/i18n";
	import { checkIconFile, itemInitial, itemTone, pngPrefix, presets, saveItemIcon, watchItemIcon, type IconKey, type ItemKind } from "../../lib/item-icons";
	import { iconFileToBase64 } from "../../lib/model-icon-image";
	import Button from "./Button.svelte";
	import DialogBody from "./DialogBody.svelte";
	import Icon from "./Icon.svelte";
	import Modal from "./Modal.svelte";
	import Notice from "./Notice.svelte";

	let { serverId, kind, id, name, off = false, large = false }: {
		serverId: string | null;
		kind: ItemKind;
		id: string;
		name: string;
		off?: boolean;
		large?: boolean;
	} = $props();

	const key = $derived<IconKey>([serverId ?? "", kind, id]);
	const tone = $derived(itemTone(name));
	const label = $derived(t("{name} 아이콘 변경", { name }));
	let icon = $state<string | null>(null);
	let broken = $state(false);
	let open = $state(false);
	let busy = $state(false);
	let writing = $state(false);
	let error = $state("");
	let input = $state<HTMLInputElement>();
	let generation = 0;

	function close() {
		generation++;
		open = false;
		busy = false;
		writing = false;
		error = "";
	}

	$effect(() => {
		icon = null;
		const stop = watchItemIcon(key, (value) => { icon = value; broken = false; });
		return () => { stop(); close(); };
	});

	async function choose(value: string | File | null) {
		if (busy) return;
		const run = ++generation;
		busy = true;
		error = "";
		try {
			let next: string | null;
			if (value instanceof File) {
				try {
					const issue = await checkIconFile(value);
					if (generation !== run) return;
					if (issue === "large") {
						error = t("5MB 이하, 가로·세로 각각 4096px 이하의 이미지를 선택하세요.");
						return;
					}
					if (issue) throw new TypeError("Invalid image");
					next = pngPrefix + await iconFileToBase64(value, 64);
				} catch {
					if (generation === run) error = t("이미지를 읽지 못했습니다. PNG, JPEG, WebP 파일을 선택하세요.");
					return;
				}
			} else next = value;
			if (generation !== run) return;
			writing = true;
			await saveItemIcon(key, next);
			if (generation === run) close();
		} catch {
			if (generation === run) error = t("이 기기에 아이콘을 저장하지 못했습니다.");
		} finally {
			if (generation === run) { busy = false; writing = false; }
		}
	}

	function upload() {
		if (!input) return;
		const file = input.files?.[0];
		input.value = "";
		if (file) void choose(file);
	}
</script>

<button type="button" class="item-icon tap" class:off class:large aria-label={label} title={label} aria-haspopup="dialog"
	style:--ink="var(--{tone})" style:--tint="var(--{tone}-soft)" onclick={() => (open = true)}>
	{#if icon && !broken}
		{#if icon.startsWith(pngPrefix)}
			<img src={icon} alt="" onerror={() => (broken = true)} />
		{:else}
			<span class="emoji">{icon}</span>
		{/if}
	{:else}
		<span class="initial">{itemInitial(name)}</span>
	{/if}
</button>

{#if open}
	<Modal title={t("아이콘 변경")} sub={name} width="xs" compact layer={4} portal safeArea dismissible={!writing} onclose={close}>
		<DialogBody gap>
			<div class="choices">
				{#each presets as emoji (emoji)}
					<button type="button" class="choice" aria-pressed={icon === emoji} disabled={busy} onclick={() => choose(emoji)}>{emoji}</button>
				{/each}
			</div>
			<div class="buttons">
				<Button {busy} onclick={() => input?.click()}><Icon name="image" />{t("이미지 선택")}</Button>
				<Button disabled={!icon || busy} onclick={() => choose(null)}>{t("기본값 복원")}</Button>
			</div>
			<input type="file" bind:this={input} hidden accept="image/png,image/jpeg,image/webp" onchange={upload} />
			<p class="hint">{t("PNG, JPEG, WebP · 최대 5MB. 아이콘은 이 기기에만 저장됩니다.")}</p>
			{#if error}<Notice tone="danger" size="sm">{error}</Notice>{/if}
		</DialogBody>
	</Modal>
{/if}

<style>
	.item-icon {
		flex: none; display: grid; place-items: center;
		width: 28px; height: 28px; padding: 0; border-radius: var(--radius-sm);
		line-height: 20px; background: var(--bg-hover);
	}
	.large { width: 40px; height: 40px; }
	.initial, img { width: 100%; height: 100%; border-radius: inherit; }
	.initial { display: grid; place-items: center; background: var(--tint); color: var(--ink); font-size: var(--fs-md); font-weight: 600; }
	.large .initial { font-size: var(--fs-xl); }
	.emoji { font-size: var(--fs-xl); }
	.large .emoji { font-size: 24px; line-height: 28px; }
	.off { filter: grayscale(1); opacity: 0.65; }
	.choices { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 4px; }
	.choice { display: grid; place-items: center; height: 44px; padding: 0; font-size: 24px; line-height: 28px; border-radius: var(--radius-sm); }
	.choice[aria-pressed="true"] { background: var(--bg-active); outline: 1px solid var(--border-strong); outline-offset: -1px; }
	.buttons { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
	.hint { margin: 0; }
	@media (hover: hover) {
		.item-icon:hover { outline: 1px solid var(--text-dim); outline-offset: 2px; filter: none; opacity: 1; }
		.choice:hover { background: var(--bg-hover); }
	}
	.item-icon:focus-visible, .choice:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
</style>
