<script lang="ts">
	import Notice from "../ui/Notice.svelte";
	import Button from "../ui/Button.svelte";
  import { t } from "../../lib/i18n";
  import { onMount } from "svelte";
  import { collapseIn, collapseOut } from "../../lib/motion";
  import { notifications, type TestOutcome } from "../../lib/notifications";
  import type { NotificationStatus } from "../../lib/notification-contract";
  import { app } from "../../lib/store.svelte";
  import Switch from "../ui/Switch.svelte";
  import SettingRow from "../ui/SettingRow.svelte";
  let enabled = $state(notifications.enabled);
  let previews = $state(notifications.previews);
  const previewSync = notifications.previewSync;
  let savingPreviews = $state(false);
  let busy = $state(false);
  let error = $state("");
  let background = $state(false);
  let permission = $state<NotificationStatus["permission"]>();
  async function refreshStatus() {
    const status = await notifications.status();
    background = status.pushConfigured;
    if (permission !== status.permission) outcome = null;
    permission = status.permission;
  }
  onMount(() => {
    void refreshStatus();
    const refresh = () => { previews = notifications.previews; };
    window.addEventListener("storage", refresh);
    window.addEventListener("focus", refreshStatus);
    return () => {
      window.removeEventListener("storage", refresh);
      window.removeEventListener("focus", refreshStatus);
    };
  });
  async function toggle(on: boolean) {
    if (busy) return;
    busy = true; error = ""; outcome = null;
    try { await notifications.setEnabled(on); enabled = notifications.enabled; await refreshStatus(); }
    catch (e) { error = e instanceof Error ? e.message : t("알림 설정을 변경하지 못했습니다"); }
    finally { busy = false; }
  }
  async function togglePreviews(on: boolean) {
    savingPreviews = true; error = "";
    try {
      const report = notifications.setPreviews(on);
      previews = notifications.previews;
      await report;
      await refreshStatus();
    } catch { error = t("알림 설정을 변경하지 못했습니다"); }
    finally { savingPreviews = false; }
  }
  let testing = $state(false);
  let outcome = $state<TestOutcome | null>(null);
  const unsupported = $derived(permission === "unsupported");
  const sendHint = $derived(unsupported || (enabled && permission !== "granted") ? undefined
    : background ? t("작업 완료 · 실패 · 승인 필요 때. 앱이 닫혀 있어도 받습니다")
    : t("작업 완료 · 실패 · 승인 필요 때. 앱을 보고 있으면 보내지 않습니다"));
  const canTest = $derived(enabled && permission === "granted" && !!app.api);
  async function runTest() {
    if (testing || !canTest) return;
    testing = true; outcome = null;
    try { outcome = await notifications.test(); } finally { testing = false; }
  }
  /** One line saying what happened and what to do about it. The last step cannot be seen from here: see "shown". */
  const verdict = (o: TestOutcome) => {
    switch (o.step) {
      case "no_server": return t("서버에 연결되어 있지 않습니다");
      case "not_enabled": return t("위의 시스템 알림 스위치가 꺼져 있습니다. 켠 뒤 다시 시험하세요");
      case "no_permission": return t("운영체제가 이 앱의 알림을 허용하지 않았습니다. 운영체제 알림 설정에서 허용하세요");
      case "server_unknown": return t("서버가 이 기기를 알림 수신 기기로 알지 못합니다. 서버를 다시 연결하거나 스위치를 껐다 켜세요");
      case "server_refused": return t("서버가 시험 요청을 받지 않았습니다. 서버가 이전 버전일 수 있습니다") + (o.detail ? ` (${o.detail})` : "");
      case "not_received": return t("서버는 보냈지만 이 앱이 6초 안에 받지 못했습니다. 실시간 연결이 끊겨 있을 수 있습니다");
      case "os_error": return t("앱이 운영체제에 알림을 넘기다 실패했습니다") + (o.detail ? `: ${o.detail}` : "");
      case "shown": return t("알림을 보냈습니다. 보이지 않으면 방해 금지 모드와 이 앱의 알림 허용을 확인하세요");
    }
  };
</script>
<div class="section-label">{t("시스템 알림")}</div>
<SettingRow label={t("알림 보내기")} hint={sendHint}>
  <Switch checked={enabled} disabled={busy || (unsupported && !enabled)} label={t("시스템 알림")} onchange={toggle} />
</SettingRow>
{#if busy}
  <p class="hint" role="status" in:collapseIn out:collapseOut>{t("알림 권한을 확인하는 중…")}</p>
{:else if error}
  <Notice tone="danger" size="sm" raised animated>{error}</Notice>
{:else if unsupported}
  <Notice tone="warn" size="sm" raised>{t("이 클라이언트는 시스템 알림을 지원하지 않습니다")}</Notice>
{:else if enabled && permission === "denied"}
  <Notice tone="warn" size="sm" raised>{t("운영체제 알림 권한을 허용해 주세요")}</Notice>
{:else if enabled && permission === "default"}
  <Notice tone="warn" size="sm" raised>{t("알림 권한이 없습니다. 알림 보내기를 껐다 켜서 권한을 요청하세요")}</Notice>
{/if}

<SettingRow label={t("알림 미리보기")} hint={t("끄면 이 기기에서 대화 이름과 내용을 숨기고 알림 종류만 표시합니다")}>
  <Switch checked={previews} disabled={savingPreviews} label={t("알림 미리보기")} onchange={togglePreviews} />
</SettingRow>
{#if !previews && savingPreviews && $previewSync === "pending"}
  <p class="hint" role="status">{t("저장 중…")}</p>
{:else if !previews && $previewSync === "pending"}
  <Notice tone="warn" size="sm" raised>{t("일부 서버에 설정을 적용하지 못했습니다. 설정이 적용될 때까지 푸시 알림에 내용이 표시될 수 있습니다")}</Notice>
{:else if !previews && $previewSync === "legacy"}
  <Notice tone="warn" size="sm" raised>{t("이전 버전 서버의 푸시를 중지했습니다. 서버를 업데이트하면 다시 받을 수 있습니다")}</Notice>
{/if}
{#if canTest}
  <SettingRow label={t("시험 알림")}>
    <Button size="sm" onclick={runTest} disabled={testing || busy}>{testing ? t("보내는 중…") : t("시험")}</Button>
  </SettingRow>
{/if}
{#if enabled && outcome}
  <div class="outcome" in:collapseIn out:collapseOut>
    <Notice tone={outcome.step === "shown" ? "ok" : "danger"} size="sm" raised role="status">{verdict(outcome)}</Notice>
    {#if outcome.server}
      <p class="hint">{t("모바일 푸시: 서버 {server} · 이 기기 토큰 {token}", { server: outcome.server.pushConfigured ? t("준비됨") : t("꺼짐"), token: outcome.server.hasToken ? t("있음") : t("없음") })}</p>
    {/if}
  </div>
{/if}
<style>
  /* the parent .set-group section already spaces its children 12px apart (GeneralPane): no margins on top of that,
     or this card gets 24px under its label and above "시험" while every other card has 12 */
  .hint { line-height: 20px; margin: 0; word-break: keep-all; }
  .outcome { display: flex; flex-direction: column; gap: 8px; }
</style>
