/**
 * The wording of the server's own notifications (a run ended, the agent asks the user something).
 *
 * It is written here, in the language of the device that receives it, because a push that arrives while the app is
 * closed never passes through the app: whatever the server writes is what the person reads.
 * Layout: the title says WHAT happened and in WHICH chat; the body is a preview of the result, so the notification
 * can be judged without opening the app.
 */
import { FORCE_STOP_ERROR, RESTART_RUN_ERROR, SHUTDOWN_RUN_ERROR } from "./run-guard.ts";
import { loopError } from "./shared/loop-error.ts";

export type Lang = "ko" | "en";

export const lang = (tag: string | undefined | null): Lang => (tag ?? "").toLowerCase().startsWith("ko") ? "ko" : "en";

const WORDS = {
  ko: {
    notice: "새 알림", done: "작업 완료", failed: "작업 실패", question: "답변 필요", permission: "권한 요청",
    noAnswer: "작업이 끝났습니다", noReason: "원인을 알 수 없는 오류로 멈췄습니다",
    shutdown: "서버가 종료되어 작업이 중단되었습니다",
    restart: "서버가 예기치 않게 멈춰 작업이 중단되었습니다",
    forced: "작업이 제때 끝나지 않아 강제로 중단되었습니다",
    asks: "답을 기다리고 있습니다",
    took: (s: string) => `${s} 걸림`, test: "시험 알림", testBody: "이 알림이 보이면 알림이 정상입니다",
  },
  en: {
    notice: "New notification", done: "Done", failed: "Failed", question: "Answer needed", permission: "Permission needed",
    noAnswer: "The task has finished", noReason: "Stopped by an unknown error",
    shutdown: SHUTDOWN_RUN_ERROR,
    restart: RESTART_RUN_ERROR,
    forced: FORCE_STOP_ERROR,
    asks: "Waiting for your answer",
    took: (s: string) => `took ${s}`, test: "Test notification", testBody: "If you can read this, notifications work",
  },
} as const;

/** One line, no markdown, no more than `max` characters, cut at a word edge where there is one. */
export function preview(text: string, max = 110): string {
  const plain = text
    .replace(/```[\s\S]*?```/g, " ")           // code blocks are not a summary
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")  // links and images keep their label
    .replace(/^\s{0,3}(#{1,6}|[-*+]|\d+[.)]|>)\s+/gm, "")
    .replace(/[*_~]{1,3}([^*_~]+)[*_~]{1,3}/g, "$1")
    .replace(/\s+/g, " ").trim();
  if (plain.length <= max) return plain;
  const cut = plain.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

export function duration(ms: number, l: Lang): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  if (totalSec < 60) return l === "ko" ? `${totalSec}초` : `${totalSec}s`;
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return l === "ko" ? `${h}시간${m ? ` ${m}분` : ""}` : `${h}h${m ? ` ${m}m` : ""}`;
  return l === "ko" ? `${m}분${s ? ` ${s}초` : ""}` : `${m}m${s ? ` ${s}s` : ""}`;
}

export interface RunFacts { title: string; status: "ok" | "error"; answer?: string; error?: string | null; durationMs?: number }
export interface Text { title: string; body?: string }

/** Titles that were never set show up as the default; say nothing rather than "New chat". */
const isDefaultTitle = (t: string) => !t.trim() || /^(new (chat|session)|새 (대화|채팅|세션)|untitled)$/i.test(t.trim());

const head = (icon: string, label: string, chat: string) => `${icon} ${isDefaultTitle(chat) ? label : `${label} · ${preview(chat, 40)}`}`;

export function runText(f: RunFacts, l: Lang): Text {
  const w = WORDS[l];
  if (f.status === "error") {
    const loop = l === "ko" && loopError(f.error);
    const err = loop ? (loop.kind === "calls" ? `같은 도구 호출이 ${loop.n}회 연속 반복돼 작업을 중단했습니다.`
      : loop.kind === "errors" ? `같은 도구 오류가 ${loop.n}회 연속 발생해 작업을 중단했습니다.`
      : `${loop.n}단계의 도구 호출이 3회 연속 반복돼 작업을 중단했습니다.`)
      : f.error === SHUTDOWN_RUN_ERROR ? w.shutdown : f.error === RESTART_RUN_ERROR ? w.restart : f.error === FORCE_STOP_ERROR ? w.forced : (f.error || w.noReason);
    return { title: head("⚠️", w.failed, f.title), body: preview(err, 140) };
  }
  const lead = f.answer ? preview(f.answer) : w.noAnswer;
  const took = f.durationMs && f.durationMs >= 20_000 ? ` · ${w.took(duration(f.durationMs, l))}` : "";
  return { title: head("✅", w.done, f.title), body: `${lead}${took}` };
}

/** `permission`: an agent CLI asks before it runs a tool (not the agent's ask_user question), so the title says so. */
export function questionText(f: { title: string; question: string; permission?: boolean }, l: Lang): Text {
  const w = WORDS[l];
  return { title: f.permission ? head("🔐", w.permission, f.title) : head("❓", w.question, f.title), body: f.question.trim() ? preview(f.question, 140) : w.asks };
}

export const testText = (l: Lang): Text => ({ title: `🔔 ${WORDS[l].test}`, body: WORDS[l].testBody });

/** Never derive a private title from the supplied title or body, even for extension notices. */
export function privateTitle(kind: string | undefined, l: Lang): string {
  const w = WORDS[l];
  switch (kind) {
    case "task_completed": return w.done;
    case "task_failed": return w.failed;
    case "user_request": return w.question;
    default: return w.notice;
  }
}
