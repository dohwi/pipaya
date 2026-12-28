<script lang="ts">
  import { tick } from "svelte";
  import { topLayer } from "../../lib/dialog";
  import Button from "../ui/Button.svelte";
  import DialogBody from "../ui/DialogBody.svelte";
  import DialogFooter from "../ui/DialogFooter.svelte";
  import Modal from "../ui/Modal.svelte";
  import { t } from "../../lib/i18n";
  import { app } from "../../lib/store.svelte";

  /**
   * `sdk.dialog.confirm` / `sdk.dialog.select` / `sdk.dialog.input` from an extension. The shared Modal gives it the scrim, the layering, Esc / back /
   * scrim dismissal (each cancels) and the exit motion; the request going away closes it, whoever settled it.
   */
  type Pending = NonNullable<typeof app.extensionRequests.dialog>;
  const dialogId = $props.id();
  /** The last request, so the text stays on screen while the exit plays after the request was settled. */
  let last = $state<Pending | null>(null);
  let typed = $state("");
  let picked = $state("");

  $effect(() => {
    const pending = app.extensionRequests.dialog;
    if (!pending || pending === last) return;
    last = pending;
    typed = pending.request.kind === "input" ? (pending.request.value ?? "") : "";
    picked = pending.request.kind === "select" ? (pending.request.options[0]?.value ?? "") : "";

    // A queued request can reverse the previous outro and reuse the same modal and fields.
    // Re-focus on request change, not just on mount. Never take focus from a higher layer.
    void tick().then(() => {
      if (pending !== app.extensionRequests.dialog) return;
      const panel = topLayer();
      if (!panel?.contains(document.getElementById(dialogId))) return;
      const field = panel.querySelector<HTMLElement>('input[type="text"], textarea, input[type="radio"]:checked');
      (field ?? panel).focus();
    });
  });

  const cancel = () => app.extensionRequests.answer(app.extensionRequests.dialog?.request.kind === "confirm" ? false : null);
  function ok() {
    const r = app.extensionRequests.dialog?.request;
    if (!r) return;
    app.extensionRequests.answer(r.kind === "confirm" ? true : r.kind === "select" ? picked : typed);
  }
  function enter(event: KeyboardEvent) {
    const r = app.extensionRequests.dialog?.request;
    if (event.key === "Enter" && !event.isComposing && event.keyCode !== 229 && (r?.kind !== "input" || !r.multiline || event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      ok();
    }
  }
</script>

{#if app.extensionRequests.dialog}
  {@const r = (app.extensionRequests.dialog ?? last)!.request}
  {@const sheet = r.kind === "select" || (r.kind === "input" && !!r.multiline)}
  <Modal {sheet} roomy={sheet} onclose={cancel} title={r.title} sub={r.ownerName} width="l" layer={5} portal>
    <DialogBody gap>
      {#if r.message}<pre class="message">{r.message}</pre>{/if}
      {#if r.kind === "select"}
        <div class="options" role="radiogroup" aria-label={r.title}>
          {#each r.options as option (option.value)}
            <label class:on={picked === option.value}>
              <input type="radio" name="extension-dialog" value={option.value} bind:group={picked} onkeydown={enter} />
              <span class="label">{option.label}</span>
              {#if option.description}<span class="desc">{option.description}</span>{/if}
            </label>
          {/each}
        </div>
      {:else if r.kind === "input"}
        {#if r.multiline}
          <textarea class="field area" bind:value={typed} placeholder={r.placeholder} aria-label={r.title} rows="5" onkeydown={enter}></textarea>
        {:else}
          <input class="field" type="text" bind:value={typed} placeholder={r.placeholder} aria-label={r.title} onkeydown={enter} />
        {/if}
      {/if}
    </DialogBody>
    <DialogFooter rule safe={sheet}>
      <Button id={dialogId} class="extension-cancel" onclick={cancel}>{t("취소")}</Button>
      <Button variant="primary" class="extension-confirm" onclick={ok}>{r.kind === "confirm" && r.confirmLabel ? r.confirmLabel : t("확인")}</Button>
    </DialogFooter>
  </Modal>
{/if}

<style>
  .message { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; font: inherit; line-height: 24px; color: var(--text-dim); font-size: var(--fs-sm); }
  .area { height: auto; padding: 8px 12px; resize: vertical; line-height: 24px; }
  .options { display: flex; flex-direction: column; gap: 4px; max-height: min(calc(var(--dvh) * 0.50), 360px); overflow-x: hidden; overflow-y: auto; }
  /* The rows of a picker (PickerOption): the native radio stays (arrow keys, group semantics) but is drawn as the row itself;
     no frame of their own, the chosen row fills (--bg-active), the one under the pointer tints (--bg-hover) */
  .options label { position: relative; display: grid; grid-template-columns: minmax(0, 1fr); overflow-wrap: anywhere; gap: 0; padding: 8px 12px; border-radius: var(--radius); cursor: pointer; transition: background-color var(--motion-fast) var(--ease-std); }
  @media (hover: hover) { .options label:not(.on):hover { background: var(--bg-hover); } }
  .options label.on { background: var(--bg-active); }
  .options label:has(input:focus-visible) { outline: 2px solid var(--accent); outline-offset: -2px; }
  .options input { position: absolute; inset: 0; width: 100%; height: 100%; margin: 0; opacity: 0; cursor: pointer; }
  .options .label { line-height: 24px; }
  :global(.btn.extension-cancel) { flex: none; }
  :global(.btn.extension-confirm) { height: auto; min-height: var(--control-h); padding-block: 8px; white-space: normal; overflow-wrap: anywhere; }
  .desc { color: var(--text-dim); font-size: var(--fs-xs); line-height: 16px; }
</style>
