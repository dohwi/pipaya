/**
 * Keyboard shortcuts: the catalogue of bindable actions, and the combo format.
 *
 * A combo is a string like "Mod+B", "Alt+Shift+M", "J+K+L" or "Mod+B+V": modifiers in the fixed order Mod, Alt,
 * Shift, then up to three keys in the order they were pressed. Ctrl+B then V is "Mod+B+V" and only B starts it. Keys come from `KeyboardEvent.code`,
 * so they do not depend on the layout or on what Alt turns a letter into on macOS. `Mod` means Ctrl or ⌘.
 */

import { msg } from "./i18n";
import type { SendKeyMode } from "./ux-prefs";
import { isDesktopTauri } from "./tauri";

/** One pair per suggestion the system model can return (FOLLOW_UP_MAX_COUNT_LIMIT). */
export const FOLLOW_UP_SLOTS = [
  { send: "followUpSend1", fill: "followUpFill1", sendLabel: msg("추천 질문 1번 바로 보내기"), fillLabel: msg("추천 질문 1번 입력창에 채우기") },
  { send: "followUpSend2", fill: "followUpFill2", sendLabel: msg("추천 질문 2번 바로 보내기"), fillLabel: msg("추천 질문 2번 입력창에 채우기") },
  { send: "followUpSend3", fill: "followUpFill3", sendLabel: msg("추천 질문 3번 바로 보내기"), fillLabel: msg("추천 질문 3번 입력창에 채우기") },
  { send: "followUpSend4", fill: "followUpFill4", sendLabel: msg("추천 질문 4번 바로 보내기"), fillLabel: msg("추천 질문 4번 입력창에 채우기") },
  { send: "followUpSend5", fill: "followUpFill5", sendLabel: msg("추천 질문 5번 바로 보내기"), fillLabel: msg("추천 질문 5번 입력창에 채우기") },
] as const;
export type FollowUpId = (typeof FOLLOW_UP_SLOTS)[number]["send" | "fill"];
export const isFollowUp = (id: ActionId): id is FollowUpId => id.startsWith("followUp");

export type ActionId =
  | FollowUpId
  | "commandPalette"
  | "showShortcuts"
  | "focusInput"
  | "editLastPrompt"
  | "searchMessages"
  | "previousModel"
  | "copyCode"
  | "copyPrompt"
  | "previousPrompt"
  | "nextPrompt"
  | "openFolder"
  | "closedChats"
  | "popOut"
  | "scheduleList"
  | "switchServer"
  | "tab1"
  | "tab2"
  | "tab3"
  | "tab4"
  | "tab5"
  | "tab6"
  | "tab7"
  | "tab8"
  | "tab9"
  | "toggleSidebar"
  | "collapseAllSidebar"
  | "expandAllSidebar"
  | "toggleFiles"
  | "toggleDock"
  | "renameTab"
  | "toggleTabPin"
  | "newChat"
  | "clearChat"
  | "closeSession"
  | "reopenSession"
  | "closeWindow"
  | "prevRow"
  | "nextRow"
  | "prevWorkspace"
  | "nextWorkspace"
  | "prevTab"
  | "nextTab"
  | "navBack"
  | "navForward"
  | "lastSession"
  | "nextAttention"
  | "findChat"
  | "workStatus"
  | "recentChats"
  | "findInChat"
  | "chatMedia"
  | "forkSession"
  | "retry"
  | "compact"
  | "copyLast"
  | "toggleWorkExpand"
  | "scrollTop"
  | "scrollBottom"
  | "focusLeft"
  | "focusRight"
  | "focusUp"
  | "focusDown"
  | "cyclePane"
  | "cyclePaneBack"
  | "swapPaneNext"
  | "swapPanePrev"
  | "ungroup"
  | "zoomPane"
  | "toggleFull"
  | "arrangePanes"
  | "newTerminal"
  | "splitTerminal"
  | "splitTerminalRight"
  | "workdir"
  | "skills"
  | "toggleSound"
  | "voiceInput"
  | "modelPicker"
  | "cycleModel"
  | "cycleThinking"
  | "cycleSpeed"
  | "splitRight"
  | "splitDown"
  | "stop"
  | "steer"
  | "queueMessage"
  | "toggleSendLock"
  | "scheduleMessage"
  | "cancelQueue"
  | "settings"
  | "openGraph"
  | "tabOverview"
  | "toggleTheme"
  | "zoomIn"
  | "zoomOut"
  | "zoomReset"
  | "fullscreen";

export interface ActionDef {
  id: ActionId;
  label: string;
  hint: string;
  /** "" = not bound by default */
  default: string;
  /** Cannot be rebound: always `default` (shown, but not editable, in Settings) */
  fixed?: boolean;
  /**
   * A shortcut that also has a "let go" step: a tap toggles, a longer press acts while held (voice input's both mode).
   * `RUN` is the tap; `HOLD` (in actions.ts) starts the hold and the keyup ends it.
   */
  hold?: boolean;
  group: "general" | "nav" | "chat" | "model" | "layout" | "pane";
}

/** The key that renames what has focus (a sidebar row, a pane title, a chip, the header title). Fixed, see `renameTab`. */
export const RENAME_KEY = "F2";

/** ⌘W closes the window in the Mac app. Elsewhere Ctrl+W belongs to the browser tab or the shell. */
export const isMac =
  typeof navigator !== "undefined" &&
  /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const desktop = isDesktopTauri();
const windows = desktop && /Windows/.test(navigator.userAgent);
const MAC_APP = desktop && /Macintosh/.test(navigator.userAgent);

const BASE: Omit<ActionDef, "group">[] = [
  {
    id: "toggleSidebar",
    label: msg("사이드바 접기 / 펼치기"),
    hint: msg("좁은 화면에서는 사이드바 서랍을 열고 닫습니다"),
    default: "Mod+B+B",
  },
  {
    id: "collapseAllSidebar",
    label: msg("사이드바 모두 접기"),
    hint: msg("사이드바의 프로젝트, 폴더, 분할 탭을 모두 접습니다"),
    default: "Mod+B+BracketLeft",
  },
  {
    id: "expandAllSidebar",
    label: msg("사이드바 모두 펼치기"),
    hint: msg("사이드바의 서버, 프로젝트, 폴더, 분할 탭을 모두 펼칩니다"),
    default: "Mod+B+BracketRight",
  },
  {
    id: "toggleFiles",
    label: msg("파일 뷰어 접기 / 펼치기"),
    hint: msg("오른쪽 파일 사이드바를 접거나 펼칩니다. 좁은 화면에서는 파일 서랍을 열고 닫습니다"),
    default: "Mod+B+F",
  },
  {
    id: "toggleDock",
    label: msg("확장 패널 접기 / 펼치기"),
    hint: msg("오른쪽 확장 패널을 접거나 펼칩니다"),
    default: "Mod+B+E",
  },
  {
    id: "renameTab",
    label: msg("이름 바꾸기"),
    hint: msg("파일 탐색기의 파일, 사이드바 행, 탭, 창 제목, 위쪽 제목 중 마지막으로 클릭한 곳의 이름을 바꿉니다. 터미널 안에서는 셸이 F2를 받습니다"),
    default: RENAME_KEY,
    fixed: true,
  },
  {
    id: "toggleTabPin",
    label: msg("현재 탭 고정 / 해제"),
    hint: msg("현재 탭을 폴더 맨 위에 고정하거나 고정을 해제합니다. 분할 탭은 그룹 전체에 적용됩니다"),
    default: "Mod+B+P",
  },
  {
    id: "newChat",
    label: msg("새 대화"),
    hint: msg("지금 대화는 그대로 두고 새 대화를 엽니다. 그룹은 그대로 남습니다"),
    default: "Mod+N",
  },
  {
    id: "clearChat",
    label: msg("새 대화로 비우기"),
    hint: msg("보고 있는 대화를 새 대화로 갈아 끼웁니다. 이전 대화는 닫히고 그룹의 나머지 창은 그대로입니다"),
    default: "",
  },
  {
    id: "closeSession",
    label: msg("현재 대화 닫기"),
    hint: msg("탭을 닫습니다. 기록은 남아 다시 열 수 있습니다"),
    default: "Mod+D",
  },
  {
    id: "reopenSession",
    label: msg("방금 닫은 대화 다시 열기"),
    hint: msg("최근에 닫은 대화를 다시 엽니다. 기록이 없으면 닫은 대화 목록을 표시합니다"),
    default: "Mod+Shift+T",
  },
  {
    id: "closeWindow",
    label: msg("창 닫기"),
    hint: msg("데스크톱 앱 창을 닫습니다. 창 닫기 버튼과 같은 동작입니다"),
    default: MAC_APP ? "Mod+W" : "",
  },
  {
    id: "prevRow",
    label: msg("사이드바 위 줄로 이동"),
    hint: msg("사이드바에서 한 줄 위 탭을 엽니다. 접힌 작업 폴더는 한 줄로 치고 마지막에 보던 탭을 엽니다"),
    default: windows ? "Alt+ArrowUp" : "Mod+Alt+Shift+BracketLeft",
  },
  {
    id: "nextRow",
    label: msg("사이드바 아래 줄로 이동"),
    hint: msg("사이드바에서 한 줄 아래 탭을 엽니다. 접힌 작업 폴더는 한 줄로 치고 마지막에 보던 탭을 엽니다"),
    default: windows ? "Alt+ArrowDown" : "Mod+Alt+Shift+BracketRight",
  },
  {
    id: "prevWorkspace",
    label: msg("이전 작업 폴더로 이동"),
    hint: msg("사이드바에서 위쪽 작업 폴더로 옮겨 마지막에 보던 탭을 엽니다"),
    default: windows ? "Mod+Alt+ArrowUp" : "Mod+Alt+BracketLeft",
  },
  {
    id: "nextWorkspace",
    label: msg("다음 작업 폴더로 이동"),
    hint: msg("사이드바에서 아래쪽 작업 폴더로 옮겨 마지막에 보던 탭을 엽니다"),
    default: windows ? "Mod+Alt+ArrowDown" : "Mod+Alt+BracketRight",
  },
  {
    id: "prevTab",
    label: msg("이전 탭으로 이동"),
    hint: msg("탭 바에서 왼쪽 탭으로 (끝에서는 반대쪽 끝으로)"),
    default: windows ? "Alt+ArrowLeft" : "Mod+Shift+BracketLeft",
  },
  {
    id: "nextTab",
    label: msg("다음 탭으로 이동"),
    hint: msg("탭 바에서 오른쪽 탭으로 (끝에서는 반대쪽 끝으로)"),
    default: windows ? "Alt+ArrowRight" : "Mod+Shift+BracketRight",
  },
  {
    id: "navBack",
    label: msg("이전 대화로 이동 (뒤로 가기)"),
    hint: msg("방문 기록에서 바로 전에 보던 대화로 돌아갑니다. 마우스 뒤로 가기 버튼과 같습니다"),
    default: "Mod+BracketLeft",
  },
  {
    id: "navForward",
    label: msg("다음 대화로 이동 (앞으로 가기)"),
    hint: msg("방문 기록에서 뒤로 간 뒤 다시 다음 대화로 이동합니다. 마우스 앞으로 가기 버튼과 같습니다"),
    default: "Mod+BracketRight",
  },
  {
    id: "tabOverview",
    label: msg("탭 모두 보기"),
    hint: msg("열린 탭을 한 화면에 모아 보고 고르거나 닫습니다"),
    default: windows ? "Alt+A" : "Mod+Shift+A",
  },
  {
    id: "lastSession",
    label: msg("직전에 보던 대화로 돌아가기"),
    hint: msg("두 대화를 오갈 때 씁니다"),
    default: desktop ? "Mod+Tab" : "",
  },
  {
    id: "nextAttention",
    label: msg("확인할 대화로 이동"),
    hint: msg("모든 서버에서 답을 기다리는 대화, 실패한 대화, 끝났지만 아직 보지 않은 대화 순으로 엽니다. 다시 누르면 다음 대화로"),
    default: "Mod+J",
  },
  {
    id: "findChat",
    label: msg("대화 찾기"),
    hint: msg("모든 서버의 대화를 제목, @이름, 역할, 프로젝트, 폴더, 서버, 모델과 상태로 찾아 엽니다"),
    default: "Mod+K",
  },
  {
    id: "workStatus",
    label: msg("작업 현황"),
    hint: msg("모든 서버의 열린 대화를 작업 상태별로 봅니다"),
    default: "Mod+Alt+J",
  },
  {
    id: "recentChats",
    label: msg("최근 사용 대화"),
    hint: msg("최근에 본 대화를 모아 빠르게 전환합니다. 뒤로 가기 기록과는 별개입니다"),
    default: "Mod+Alt+K",
  },
  {
    id: "findInChat",
    label: msg("대화 안에서 찾기"),
    hint: msg("Enter 다음 · Shift+Enter 이전"),
    default: "Mod+F",
  },
  {
    id: "chatMedia",
    label: msg("미디어 모아보기"),
    hint: msg("이 대화의 이미지와 동영상을 모아 보고, 누르면 그 위치로 이동합니다"),
    default: "",
  },
  {
    id: "modelPicker",
    label: msg("모델 선택창 열기"),
    hint: msg("모델과 추론 강도를 고르는 창"),
    default: "Mod+M",
  },
  {
    id: "cycleModel",
    label: msg("즐겨찾기 모델 순환"),
    hint: msg("별표한 모델만 순서대로 넘깁니다"),
    default: "Mod+Shift+M",
  },
  {
    id: "cycleThinking",
    label: msg("추론 강도 순환"),
    hint: msg("Minimal → … → Max, 끝에서 처음으로 돌아갑니다"),
    default: "Shift+Tab",
  },
  {
    id: "cycleSpeed",
    label: msg("응답 속도 순환"),
    hint: msg("자동부터 모델이 지원하는 속도를 차례로 선택합니다. 고속은 추가 요금이 들 수 있습니다"),
    default: "Mod+Shift+Slash",
  },
  {
    id: "forkSession",
    label: msg("대화 분기"),
    hint: msg("지금까지의 내용을 복사한 새 대화로 갈라집니다"),
    default: "Mod+Alt+B",
  },
  {
    id: "retry",
    label: msg("응답 다시 시도"),
    hint: msg("마지막 응답을 다시 생성합니다 (/retry)"),
    default: "",
  },
  {
    id: "compact",
    label: msg("컨텍스트 압축"),
    hint: msg("긴 대화를 요약해 줄입니다. 요약 호출 비용이 발생합니다 (/compact)"),
    default: "",
  },
  {
    id: "copyLast",
    label: msg("마지막 답변 복사"),
    hint: msg("에이전트의 마지막 답변 텍스트를 클립보드에 복사합니다 (/copy)"),
    default: desktop ? "Mod+Shift+C" : "",
  },
  {
    id: "toggleWorkExpand",
    label: msg("작업 내역 모두 펼치기 / 접기"),
    hint: msg("답변 속 도구 호출 묶음을 모두 펼치거나 한 줄 요약으로 접습니다. 설정의 기본값도 함께 바뀝니다"),
    default: "Mod+O",
  },
  {
    id: "scrollTop",
    label: msg("대화 맨 위로"),
    hint: msg("대화의 처음으로 스크롤합니다"),
    default: "Mod+Home",
  },
  {
    id: "scrollBottom",
    label: msg("대화 맨 아래로"),
    hint: msg("끝으로 스크롤하고 자동 따라가기를 켭니다"),
    default: "Mod+End",
  },
  {
    id: "stop",
    label: msg("작업 중지"),
    hint: msg("실행 중인 에이전트를 멈춥니다"),
    default: "Escape",
    fixed: true,
  },
  {
    id: "steer",
    label: msg("작업 중 기본 전송"),
    hint: msg("입력에서 선택한 대기열 또는 끼워 넣기를 실행합니다"),
    default: "Enter",
    fixed: true,
  },
  {
    id: "queueMessage",
    label: msg("작업 중 다른 방식으로 전송"),
    hint: msg("기본이 대기열이면 끼워 넣고, 끼워 넣기이면 대기열에 추가합니다"),
    default: "Alt+Enter",
  },
  ...FOLLOW_UP_SLOTS.flatMap(({ send, fill, sendLabel, fillLabel }, i) => [
    { id: send, label: sendLabel, hint: "", default: `Mod+${i + 1}` },
    { id: fill, label: fillLabel, hint: "", default: `Mod+Shift+${i + 1}` },
  ]),
  {
    id: "toggleSendLock",
    label: msg("입력창 잠금 전환"),
    hint: msg("현재 대화의 입력과 전송을 잠그거나 풉니다"),
    default: "Mod+Shift+L",
  },
  {
    id: "scheduleMessage",
    label: msg("예약 전송"),
    hint: msg("입력한 메시지를 정한 시각에 한 번 또는 반복해서 보냅니다"),
    default: "Mod+Shift+Enter",
  },
  {
    id: "cancelQueue",
    label: msg("대기열 / 끼워 넣기 취소"),
    hint: msg("전달 대기 중인 메시지 목록을 열어 하나씩 뺍니다"),
    default: desktop ? "Mod+Shift+Q" : "Mod+Backslash",
  },
  {
    id: "splitRight",
    label: msg("오른쪽으로 분할 (좌우)"),
    hint: msg("선택한 창 오른쪽에 새 대화를 엽니다"),
    default: "Mod+B+V",
  },
  {
    id: "newTerminal",
    label: msg("새 터미널"),
    hint: msg("지금 작업 폴더에서 서버의 셸을 엽니다"),
    default: "",
  },
  {
    id: "splitTerminal",
    label: msg("아래에 터미널 열기"),
    hint: msg("선택한 창 아래에 터미널을 엽니다"),
    default: "",
  },
  {
    id: "splitTerminalRight",
    label: msg("오른쪽에 터미널 열기"),
    hint: msg("선택한 창 오른쪽에 터미널을 엽니다"),
    default: "Mod+B+T",
  },
  {
    id: "splitDown",
    label: msg("아래로 분할 (상하)"),
    hint: msg("선택한 창 아래에 새 대화를 엽니다"),
    default: "Mod+B+H",
  },
  {
    id: "focusLeft",
    label: msg("왼쪽 창으로 포커스"),
    hint: msg("그룹 안에서 화면상 왼쪽에 있는 창을 선택합니다"),
    default: "Mod+B+ArrowLeft",
  },
  {
    id: "focusRight",
    label: msg("오른쪽 창으로 포커스"),
    hint: msg("그룹 안에서 화면상 오른쪽에 있는 창을 선택합니다"),
    default: "Mod+B+ArrowRight",
  },
  {
    id: "focusUp",
    label: msg("위쪽 창으로 포커스"),
    hint: msg("그룹 안에서 화면상 위에 있는 창을 선택합니다"),
    default: "Mod+B+ArrowUp",
  },
  {
    id: "focusDown",
    label: msg("아래쪽 창으로 포커스"),
    hint: msg("그룹 안에서 화면상 아래에 있는 창을 선택합니다"),
    default: "Mod+B+ArrowDown",
  },
  {
    id: "cyclePane",
    label: msg("다음 창으로 포커스"),
    hint: msg("그룹 안의 창을 순서대로 돌아가며 선택합니다"),
    default: "F6",
  },
  {
    id: "cyclePaneBack",
    label: msg("이전 창으로 포커스"),
    hint: msg("그룹 안의 창을 역순으로 돌아가며 선택합니다"),
    default: "Shift+F6",
  },
  {
    id: "swapPaneNext",
    label: msg("다음 창과 자리 바꾸기"),
    hint: msg("현재 창을 다음 창과 맞바꾸고 현재 창에 포커스를 유지합니다"),
    default: "Mod+F6",
  },
  {
    id: "swapPanePrev",
    label: msg("이전 창과 자리 바꾸기"),
    hint: msg("현재 창을 이전 창과 맞바꾸고 현재 창에 포커스를 유지합니다"),
    default: "Mod+Shift+F6",
  },
  {
    id: "ungroup",
    label: msg("현재 창을 그룹에서 빼기"),
    hint: msg("선택한 창만 그룹에서 떼어 냅니다. 대화는 닫히지 않습니다"),
    default: "",
  },
  {
    id: "zoomPane",
    label: msg("현재 창 크게 / 작게 보기"),
    hint: msg("선택한 창을 그룹 전체 크기로 키우거나 되돌립니다. Esc로도 되돌아갑니다"),
    default: "Mod+B+Z",
  },
  {
    id: "toggleFull",
    label: msg("그룹 전체 보기 전환"),
    hint: msg("한 창을 가득 채우고 위 띠로 창을 고릅니다"),
    default: "",
  },
  {
    id: "arrangePanes",
    label: msg("분할 창 자동 정렬"),
    hint: msg("현재 그룹의 창 개수에 맞는 레이아웃을 선택해 정렬합니다"),
    default: "Mod+B+Space",
  },
  {
    id: "workdir",
    label: msg("작업 폴더 변경"),
    hint: msg("새 대화가 시작할 작업 폴더를 고르는 창을 엽니다 (/cd)"),
    default: "",
  },
  {
    id: "skills",
    label: msg("스킬 열기"),
    hint: msg("지금 대화(또는 새 대화)의 스킬 목록을 엽니다"),
    default: "",
  },
  { id: "commandPalette", label: msg("명령 팔레트"), hint: "", default: "Mod+Shift+P" },
  { id: "showShortcuts", label: msg("단축키 목록"), hint: "", default: "Mod+Slash" },
  { id: "focusInput", label: msg("입력창으로 이동"), hint: "", default: desktop ? "Mod+L" : "" },
  { id: "editLastPrompt", label: msg("빈 입력창에 마지막 요청 불러오기"), hint: "", default: "" },
  { id: "searchMessages", label: msg("열린 대화 내용 검색"), hint: "", default: "Mod+Shift+F" },
  { id: "previousModel", label: msg("이전 즐겨찾기 모델"), hint: "", default: "Mod+Shift+Y" },
  { id: "copyCode", label: msg("마지막 코드 블록 복사"), hint: "", default: "Mod+Alt+C" },
  { id: "copyPrompt", label: msg("마지막 사용자 메시지 복사"), hint: "", default: "" },
  { id: "previousPrompt", label: msg("이전 사용자 메시지"), hint: "", default: "Mod+Shift+ArrowUp" },
  { id: "nextPrompt", label: msg("다음 사용자 메시지"), hint: "", default: "Mod+Shift+ArrowDown" },
  { id: "openFolder", label: msg("현재 작업 폴더 열기"), hint: "", default: "Mod+B+O" },
  { id: "closedChats", label: msg("닫은 대화 목록"), hint: "", default: "Mod+Alt+T" },
  { id: "popOut", label: msg("별도 창에서 대화 열기"), hint: "", default: desktop ? "Mod+B+W" : "" },
  { id: "scheduleList", label: msg("예약 작업 목록"), hint: "", default: "" },
  { id: "switchServer", label: msg("서버 전환"), hint: "", default: "Mod+Shift+S" },
  { id: "tab1", label: msg("1번 탭으로 이동"), hint: "", default: "Mod+B+1" },
  { id: "tab2", label: msg("2번 탭으로 이동"), hint: "", default: "Mod+B+2" },
  { id: "tab3", label: msg("3번 탭으로 이동"), hint: "", default: "Mod+B+3" },
  { id: "tab4", label: msg("4번 탭으로 이동"), hint: "", default: "Mod+B+4" },
  { id: "tab5", label: msg("5번 탭으로 이동"), hint: "", default: "Mod+B+5" },
  { id: "tab6", label: msg("6번 탭으로 이동"), hint: "", default: "Mod+B+6" },
  { id: "tab7", label: msg("7번 탭으로 이동"), hint: "", default: "Mod+B+7" },
  { id: "tab8", label: msg("8번 탭으로 이동"), hint: "", default: "Mod+B+8" },
  { id: "tab9", label: msg("9번 탭으로 이동"), hint: "", default: "Mod+B+9" },
  { id: "voiceInput", label: msg("음성 입력"), hint: msg("짧게 누르면 녹음 시작/정지, 길게 누르면 누르는 동안 녹음합니다"), default: "" },
  { id: "toggleSound", label: msg("알림음 켜기 / 끄기"), hint: "", default: "" },
  { id: "settings", label: msg("설정 열기"), hint: "", default: "Mod+Comma" },
  { id: "openGraph", label: msg("그래프 뷰 열기 / 닫기"), hint: msg("모든 서버의 대화·모델·서브에이전트를 한 화면에 봅니다. 다시 누르면 보던 대화로 돌아갑니다"), default: "" },
  { id: "toggleTheme", label: msg("라이트 / 다크 전환"), hint: "", default: "" },
  { id: "zoomIn", label: msg("화면 배율 키우기"), hint: msg("앱 전체를 10%씩 확대합니다 (최대 200%)"), default: "Mod+Equal" },
  { id: "zoomOut", label: msg("화면 배율 줄이기"), hint: msg("앱 전체를 10%씩 축소합니다 (최소 50%)"), default: "Mod+Minus" },
  { id: "zoomReset", label: msg("화면 배율 100%로"), hint: "", default: "Mod+0" },
  { id: "fullscreen", label: msg("전체 화면 전환"), hint: msg("창을 전체 화면으로 바꾸거나 되돌립니다"), default: "F11" },
];

const GROUP: Partial<Record<ActionId, ActionDef["group"]>> = {
  commandPalette: "general",
  showShortcuts: "general",
  focusInput: "chat",
  editLastPrompt: "chat",
  searchMessages: "nav",
  previousModel: "model",
  copyCode: "chat",
  copyPrompt: "chat",
  previousPrompt: "chat",
  nextPrompt: "chat",
  openFolder: "layout",
  closedChats: "nav",
  popOut: "layout",
  scheduleList: "general",
  switchServer: "nav",
  tab1: "nav",
  tab2: "nav",
  tab3: "nav",
  tab4: "nav",
  tab5: "nav",
  tab6: "nav",
  tab7: "nav",
  tab8: "nav",
  tab9: "nav",
  prevRow: "nav",
  nextRow: "nav",
  prevWorkspace: "nav",
  nextWorkspace: "nav",
  prevTab: "nav",
  nextTab: "nav",
  navBack: "nav",
  navForward: "nav",
  tabOverview: "nav",
  lastSession: "nav",
  nextAttention: "nav",
  findChat: "nav",
  workStatus: "nav",
  recentChats: "nav",
  modelPicker: "model",
  cycleModel: "model",
  cycleThinking: "model",
  cycleSpeed: "model",
  splitRight: "layout",
  splitDown: "layout",
  focusLeft: "pane",
  focusRight: "pane",
  focusUp: "pane",
  focusDown: "pane",
  cyclePane: "pane",
  cyclePaneBack: "pane",
  swapPaneNext: "pane",
  swapPanePrev: "pane",
  ungroup: "pane",
  zoomPane: "pane",
  toggleFull: "pane",
  arrangePanes: "pane",
  newTerminal: "layout",
  splitTerminal: "layout",
  splitTerminalRight: "layout",
  forkSession: "chat",
  retry: "chat",
  compact: "chat",
  copyLast: "chat",
  findInChat: "chat",
  chatMedia: "chat",
  toggleWorkExpand: "chat",
  scrollTop: "chat",
  scrollBottom: "chat",
  stop: "chat",
  steer: "chat",
  queueMessage: "chat",
  toggleSendLock: "chat",
  scheduleMessage: "chat",
  cancelQueue: "chat",
};

export const ACTIONS: ActionDef[] = BASE.map(
  (a) => ({ ...a, group: isFollowUp(a.id) ? "chat" : GROUP[a.id] ?? "general" }) as ActionDef,
);

export const DEFAULT_BINDINGS = Object.fromEntries(
  ACTIONS.map((a) => [a.id, a.default]),
) as Record<ActionId, string>;

/** The fixed send action follows the device's send-key preference, not its catalogue default. */
export function shownBinding(id: ActionId, bindings: Record<ActionId, string>, sendKey?: SendKeyMode) {
  return id === "steer" && sendKey === "mod-enter" ? "Mod+Enter" : bindings[id];
}

export type ShortcutScope = "pane" | "file" | "split" | "tree" | "covered" | "find" | "control";
export const PANE_NAV_ACTIONS: ReadonlySet<ActionId> = new Set([
  "focusLeft", "focusRight", "focusUp", "focusDown", "cyclePane", "cyclePaneBack",
]);

/** A file or another surface owns focus. Remove pane-only keys *before* matching so
 * native shortcuts (notably Find, Home and End) and unrelated chord prefixes still work. */
export function bindingsOutsidePane(bindings: Record<ActionId, string>, scope: Exclude<ShortcutScope, "pane">) {
  const scoped = { ...bindings };
  const paneVisible = scope === "split" || scope === "tree" || scope === "find";
  for (const { id, group } of ACTIONS) {
    if (paneVisible && (id === "focusInput" || PANE_NAV_ACTIONS.has(id))) continue;
    if (scope === "find" && id === "findInChat") continue;
    if (group === "chat" || group === "model" || group === "pane") scoped[id] = "";
  }
  for (const id of ["clearChat", "toggleTabPin", "popOut", "splitRight", "splitDown", "splitTerminal", "splitTerminalRight", "renameTab"] as const) {
    scoped[id] = "";
  }
  if (scope !== "file" && scope !== "split") scoped.closeSession = "";
  return scoped;
}

/** A hidden or disabled suggestion must not claim a key (or start a chord) anywhere else. */
export function bindingsForSuggestions(bindings: Record<ActionId, string>, count: number) {
  const scoped = { ...bindings };
  for (const { send, fill } of FOLLOW_UP_SLOTS.slice(count)) scoped[send] = scoped[fill] = "";
  return scoped;
}

export const isActionId = (v: string): v is ActionId =>
  ACTIONS.some((a) => a.id === v);

/** The most plain keys one shortcut can hold at once. Modifiers (Ctrl/⌘, Alt, Shift) do not count against it. */
export const MAX_KEYS = 3;

const MOD_ORDER = ["Mod", "Alt", "Shift"];

/** "KeyA" -> "A", "Digit1" -> "1", everything else is kept as is */
export const keyName = (code: string) =>
  code.startsWith("Key")
    ? code.slice(3)
    : code.startsWith("Digit")
      ? code.slice(5)
      : code;

/** Build the canonical combo string from the modifiers and the plain keys held at once. */
export function buildCombo(
  mods: { mod: boolean; alt: boolean; shift: boolean },
  keys: Iterable<string>,
): string {
  const parts: string[] = [];
  if (mods.mod) parts.push("Mod");
  if (mods.alt) parts.push("Alt");
  if (mods.shift) parts.push("Shift");
  // The order the keys were pressed in is kept: Ctrl+B then V is "Mod+B+V", and only B starts it (Ctrl+V alone is not
  // the start of anything). A key can appear twice (Ctrl+B+B: B pressed, let go, pressed again).
  parts.push(...keys);
  return parts.join("+");
}

/** The same combo with its plain keys sorted, to compare keys held together where the order does not matter. */
export function canonCombo(combo: string): string {
  if (!combo) return "";
  const { mods, keys } = splitCombo(combo);
  return [...mods, ...[...keys].sort()].join("+");
}

/** Whether `big` starts with exactly the keys of `small`, in order (B,V starts with B, but not with V). */
function startsWith(big: string[], small: string[]): boolean {
  return small.every((k, i) => big[i] === k);
}

/**
 * Whether some other bound shortcut starts with this one (same modifiers, more keys). Such a combo is not run
 * at once: it puts the app in a waiting state (see `nextChord`) until the next key, Enter or Esc.
 */
export function hasLongerBinding(combo: string, bindings: Record<string, string>): boolean {
  const me = splitCombo(combo);
  return Object.values(bindings).some((b) => {
    if (!b || b === combo) return false;
    const o = splitCombo(b);
    return (
      o.keys.length > me.keys.length &&
      o.mods.join() === me.mods.join() &&
      startsWith(o.keys, me.keys)
    );
  });
}

/** The fixed action that owns `combo` (Esc, Enter, F2): it cannot be given to another action. */
export const fixedActionFor = (combo: string): ActionId | undefined =>
  combo ? ACTIONS.find((a) => a.fixed && a.default === combo)?.id : undefined;

/** The action bound to exactly this combo (`fixed` ones such as Esc are handled elsewhere). */
export function actionFor(combo: string, bindings: Record<string, string>, anyOrder = false): ActionId | undefined {
  if (!combo) return undefined;
  const exact = ACTIONS.find(a => !a.fixed && bindings[a.id] === combo);
  if (exact || !anyOrder) return exact?.id;
  const want = canonCombo(combo);
  return ACTIONS.find(a => !a.fixed && canonCombo(bindings[a.id] ?? "") === want)?.id;
}

/** The defaults with the user's own choices (saved, or from a settings file) on top. */
export function bindingsFrom(raw: Record<string, unknown> | null): Record<ActionId, string> {
  const out = { ...DEFAULT_BINDINGS };
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const own = new Set<ActionId>();
    for (const [id, combo] of Object.entries(raw)) {
      if (!isActionId(id) || typeof combo !== "string" || ACTIONS.find((a) => a.id === id)?.fixed) continue;
      if (fixedActionFor(combo)) continue;
      out[id] = combo;
      own.add(id);
    }
    // A combo the user chose wins over a later default that landed on the same keys: that default is left unbound.
    const chosen = new Set<string>();
    for (const id of own) {
      const key = canonCombo(out[id]);
      if (chosen.has(key)) out[id] = "";
      else if (key) chosen.add(key);
    }
    for (const a of ACTIONS) if (!own.has(a.id) && chosen.has(canonCombo(out[a.id]))) out[a.id] = "";
  }
  return out;
}

/**
 * "Close window" in the Mac app works wherever ⌘W does in other apps: over a dialog and in a terminal too. There `Mod`
 * must be the real ⌘, because Ctrl+W deletes a word in a shell. null: not this key, or not a Mac (the usual rules apply).
 */
export function macCloseWindowKey(
  e: { code: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean },
  bindings: Record<string, string>,
  mac = isMac,
): "close" | "leave" | null {
  const mod = e.ctrlKey || e.metaKey;
  if (!mac || !mod || buildCombo({ mod, alt: e.altKey, shift: e.shiftKey }, [keyName(e.code)]) !== bindings.closeWindow) return null;
  return e.metaKey && !e.ctrlKey ? "close" : "leave";
}

/** Whether some shortcut holds the one key of `combo` together with others, in any place (Y+W and W+Y for W). */
export function inLongerShortcut(combo: string, bindings: Record<string, string>): boolean {
  const me = splitCombo(combo);
  return Object.values(bindings).some((b) => {
    const o = splitCombo(b || "");
    return b !== combo && o.keys.length > 1 && o.mods.join() === me.mods.join() && o.keys.includes(me.keys[0]);
  });
}

export type ChordStep =
  | { kind: "wait"; prefix: Recording }
  | { kind: "run"; id: ActionId }
  | { kind: "none"; combo: string };

/**
 * One more key while a chord is waiting (Ctrl+B pressed, then C). The modifiers of the first press stay latched, so
 * it does not matter whether Ctrl is still held. There is no time limit: the chord ends by completing, by a key
 * that leads nowhere, or by Esc.
 */
export function nextChord(prefix: Recording, e: KeyLike, bindings: Record<string, string>): ChordStep {
  const mods = { mod: prefix.mod || e.ctrlKey || e.metaKey, alt: prefix.alt || e.altKey, shift: prefix.shift || e.shiftKey };
  const name = keyName(e.code);
  // Every key while waiting is a new press, so the same key twice (Ctrl+B, then B) is Ctrl+B+B.
  const keys = [...prefix.keys, name];
  const combo = buildCombo(mods, keys);
  if (keys.length > MAX_KEYS) return { kind: "none", combo };
  if (hasLongerBinding(combo, bindings)) return { kind: "wait", prefix: { ...mods, keys } };
  const id = actionFor(combo, bindings);
  return id ? { kind: "run", id } : { kind: "none", combo };
}

/** What can still be pressed after a waiting chord: the remaining keys of each longer shortcut, with its action. */
export function chordNext(prefix: Recording, bindings: Record<string, string>): { id: ActionId; rest: string }[] {
  const mods = [prefix.mod && "Mod", prefix.alt && "Alt", prefix.shift && "Shift"].filter(Boolean).join();
  const out: { id: ActionId; rest: string }[] = [];
  for (const a of ACTIONS) {
    const b = a.fixed ? "" : bindings[a.id];
    if (!b) continue;
    const o = splitCombo(b);
    if (o.mods.join() !== mods || o.keys.length <= prefix.keys.length || !startsWith(o.keys, prefix.keys)) continue;
    out.push({ id: a.id, rest: formatCombo(o.keys.slice(prefix.keys.length).join("+")) });
  }
  return out;
}

const FOCUS_ARROWS: [ActionId, string][] = [["focusLeft", "←"], ["focusUp", "↑"], ["focusRight", "→"], ["focusDown", "↓"]];

/**
 * `chordNext` for the waiting strip, which has room for a few options only: the four "focus a pane" moves, when each
 * ends on its own arrow key, are one option ("←↑→↓ move between panes") instead of four.
 */
export type ChordOption = { id: ActionId; rest: string } | { id: "focusArrows"; rest: string };
export function chordOptions(prefix: Recording, bindings: Record<string, string>): ChordOption[] {
  const all = chordNext(prefix, bindings);
  const arrows = FOCUS_ARROWS.map(([id, arrow]) => all.find((n) => n.id === id && n.rest === arrow));
  if (arrows.some((n) => !n)) return all;
  const at = all.findIndex((n) => FOCUS_ARROWS.some(([id]) => id === n.id));
  const rest: ChordOption[] = all.filter((n) => !FOCUS_ARROWS.some(([id]) => id === n.id));
  rest.splice(at, 0, { id: "focusArrows", rest: FOCUS_ARROWS.map(([, a]) => a).join(" ") });
  return rest;
}

export const isModifierCode = (code: string) =>
  /^(Control|Shift|Alt|Meta|OS|AltGraph|CapsLock|Fn)/.test(code);

/** A shortcut being recorded: keys pile up as they are pressed, until the user confirms. */
export interface Recording {
  mod: boolean;
  alt: boolean;
  shift: boolean;
  /** Plain keys in the order they were pressed */
  keys: string[];
}
export const emptyRecording = (): Recording => ({ mod: false, alt: false, shift: false, keys: [] });

type KeyLike = { code: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean };

/** Adds a pressed key. `rejected` is true when it would be a fourth plain key (the same key twice counts as two). */
export function recordKey(r: Recording, e: KeyLike): { next: Recording; rejected: boolean } {
  const next: Recording = { ...r, keys: [...r.keys] };
  if (/^(Control|Meta|OS)/.test(e.code)) next.mod = true;
  else if (/^Alt(?!Graph)/.test(e.code)) next.alt = true;
  else if (e.code.startsWith("Shift")) next.shift = true;
  if (isModifierCode(e.code)) return { next, rejected: false };
  next.mod ||= e.ctrlKey || e.metaKey;
  next.alt ||= e.altKey;
  next.shift ||= e.shiftKey;
  const name = keyName(e.code);
  // A key that is still held only repeats (the caller skips those); a fresh press of the same key counts again.
  if (next.keys.length >= MAX_KEYS) return { next: r, rejected: true };
  next.keys.push(name);
  return { next, rejected: false };
}

/** Backspace while recording: drops the last key, then the modifiers. */
export function undoRecording(r: Recording): Recording {
  if (r.keys.length) return { ...r, keys: r.keys.slice(0, -1) };
  return emptyRecording();
}

export const recordingIsEmpty = (r: Recording) => !r.mod && !r.alt && !r.shift && !r.keys.length;

/** The saved form preserves chord order. */
export const recordingCombo = (r: Recording) => buildCombo(r, r.keys);

/** What is shown while recording: keys in the order they were pressed */
export function recordingLabel(r: Recording): string {
  const parts = [r.mod && "Mod", r.alt && "Alt", r.shift && "Shift", ...r.keys].filter((p): p is string => !!p);
  return formatCombo(parts.join("+"));
}

/** The modifiers and plain keys of a combo */
export function splitCombo(combo: string) {
  const parts = combo ? combo.split("+") : [];
  return {
    mods: parts.filter((p) => MOD_ORDER.includes(p)),
    keys: parts.filter((p) => !MOD_ORDER.includes(p)),
  };
}

/** Number of plain (non-modifier) keys in a combo */
export const keyCount = (combo: string) => splitCombo(combo).keys.length;

/**
 * Whether Esc may shrink the zoomed pane. Like stopping the agent, it waits while something else uses the key: an open
 * dialog or menu closes, a rename field cancels. The composer counts as free (Esc there is the app's).
 */
export function escapeShouldUnzoom(o: { overlayOpen: boolean; target: { tagName?: string; isContentEditable?: boolean; dataset?: { composer?: string } } | null }): boolean {
  if (o.overlayOpen) return false;
  const t = o.target;
  if (!t) return true;
  if (t.dataset?.composer !== undefined) return true;
  if (t.isContentEditable) return false;
  const tag = t.tagName ?? "";
  if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return false;
  return true;
}

/** What takes the Esc key before the app does: an open dialog, or an open menu (a row's or chip's context menu). */
export const OVERLAY_SELECTOR = 'dialog[open], [role="dialog"], [role="alertdialog"], [role="menu"]';

/** True when any open overlay matching `OVERLAY_SELECTOR` is NOT an ancestor of `node` (e.g. a menu or modal on top). */
export function hasBlockingOverlayFor(node: Node | null, root: ParentNode = document): boolean {
  for (const el of root.querySelectorAll(OVERLAY_SELECTOR)) {
    if (!node || !el.contains(node)) return true;
  }
  return false;
}

/**
 * Whether a bare Esc should close the `/btw` popover instead of passing to a parent modal (`SessionQuickModal` peek)
 * or global stop-run shortcut.
 *
 * - `phase: "pane"` runs in the bubble phase on the enclosing pane, AFTER focused `SlashMenu` / `FindBar` handlers
 *   (which call `preventDefault()`) and BEFORE a wrapping `SessionQuickModal` or `window` shortcuts.
 * - `phase: "window"` runs in the capture phase on `window` ONLY when the event target is outside the pane (e.g.
 *   `document.body`), so focused popups inside the pane always get first crack at Escape.
 */
export function shouldBtwHandleEscape(o: {
  phase: "pane" | "window";
  hasEntry: boolean;
  focused: boolean;
  defaultPrevented: boolean;
  isComposing: boolean;
  key: string;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  targetInsidePane: boolean;
  hasBlockingOverlay: boolean;
  target: { tagName?: string; isContentEditable?: boolean } | null;
}): boolean {
  if (!o.hasEntry || !o.focused || o.defaultPrevented || o.isComposing) return false;
  if (o.key !== "Escape" || o.ctrlKey || o.altKey || o.metaKey || o.shiftKey) return false;
  if (o.hasBlockingOverlay) return false;
  if (o.phase === "window") {
    if (o.targetInsidePane) return false;
    const t = o.target;
    if (t) {
      if (t.isContentEditable) return false;
      const tag = t.tagName ?? "";
      if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return false;
    }
  }
  return true;
}

/**
 * Whether a bare Esc should stop the running agent. Esc already closes dialogs, menus and inline editors, so it
 * only stops the agent when none of those is open and focus is not in a text field other than the composer.
 */
export function escapeShouldStop(o: {
  busy: boolean;
  overlayOpen: boolean;
  target: { tagName?: string; isContentEditable?: boolean; dataset?: { composer?: string } } | null;
}): boolean {
  if (!o.busy || o.overlayOpen) return false;
  const t = o.target;
  if (!t) return true;
  if (t.dataset?.composer !== undefined) return true;
  if (t.isContentEditable) return false;
  const tag = t.tagName ?? "";
  if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return false;
  return true;
}

/**
 * F2 renames what has focus. A macOS webview never focuses a button on click (WebKit bug 22261), so clicking a sidebar
 * row or a chip leaves focus on the body and the row's own handler never sees the key: when the key gets this far, the
 * app renames the open conversation instead. A field being typed in, the terminal, and an open dialog or menu keep it.
 */
export function renameShouldFallThrough(o: {
  key: string;
  defaultPrevented: boolean;
  repeat: boolean;
  mod: boolean;
  target: { tagName?: string; isContentEditable?: boolean; dataset?: { composer?: string } } | null;
  inTerminal: boolean;
  overlayOpen: boolean;
  recording: boolean;
  renaming: boolean;
}): boolean {
  if (o.key !== RENAME_KEY || o.defaultPrevented || o.repeat || o.mod) return false;
  if (o.recording || o.renaming || o.overlayOpen || o.inTerminal) return false;
  const t = o.target;
  if (!t) return true;
  // Opening a conversation moves focus into its composer, and F2 types nothing there: it must still rename right after a switch
  if (t.dataset?.composer !== undefined) return true;
  if (t.isContentEditable) return false;
  const tag = t.tagName ?? "";
  return tag !== "INPUT" && tag !== "SELECT" && tag !== "TEXTAREA";
}

/**
 * Tab and Shift+Tab move focus. Bound to an action, they only act where
 * focus has nowhere to go: the composer, or nothing focused. On a sidebar row, a find field or a rename input the key
 * keeps moving focus, or the keyboard could never step backwards. Combos with Ctrl/⌘/Alt are not affected.
 */
export function tabComboYieldsFocus(combo: string, target: { tagName?: string; isContentEditable?: boolean; dataset?: { composer?: string } } | null): boolean {
  const { mods, keys } = splitCombo(combo);
  if (keys.length !== 1 || keys[0] !== "Tab" || mods.includes("Mod") || mods.includes("Alt")) return false;
  if (!target) return false;
  const tag = target.tagName ?? "";
  if (tag === "BODY" || tag === "HTML") return false;
  return target.dataset?.composer === undefined;
}

/**
 * Whether this key press is the voice input shortcut (one key plus its modifiers). With "voice shortcut in inputs" on,
 * such a press is taken by the app even inside a text field or terminal, where its key would otherwise be typed.
 */
export function isVoiceKeyEvent(e: KeyLike, bindings: Record<string, string>): boolean {
  if (!bindings.voiceInput) return false;
  const combo = buildCombo({ mod: e.ctrlKey || e.metaKey, alt: e.altKey, shift: e.shiftKey }, [keyName(e.code)]);
  return actionFor(combo, bindings) === "voiceInput";
}

/** True when the combo fires on keys alone, so it must not trigger while typing in a text field. */
export function isBareCombo(combo: string): boolean {
  const { mods, keys } = splitCombo(combo);
  // Function keys type nothing, so they are safe to fire from a text field
  if (keys.length === 1 && /^F\d{1,2}$/.test(keys[0]!)) return false;
  // Shift+Tab types nothing either; if the user bound it, it must fire from the composer instead of moving focus
  if (keys.length === 1 && keys[0] === "Tab" && mods.includes("Shift")) return false;
  return !mods.includes("Mod") && !mods.includes("Alt");
}

const ARROW_KEYS = new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"]);
const DELETE_KEYS = new Set(["Backspace", "Delete"]);
const EDGE_KEYS = new Set(["Home", "End"]);
const NON_TEXT_INPUT_TYPES = new Set([
  "checkbox",
  "radio",
  "button",
  "submit",
  "reset",
  "range",
  "color",
  "file",
  "hidden",
  "image",
]);

export interface TextEditTarget {
  tagName?: string;
  type?: string;
  value?: string;
  isContentEditable?: boolean;
  textContent?: string | null;
  dataset?: { composer?: string; empty?: string; value?: string };
  closest?: (selector: string) => unknown;
}

/**
 * True when `combo` is a standard OS cursor-navigation, selection, or deletion shortcut in a text field
 * (e.g. ⌘←/→ line start/end, ⌥←/→ word nav, ⌘/⌥+Backspace on macOS; Ctrl+Arrow/Home/End/Backspace on Win/Linux).
 * Chords (multiple plain keys) and Mod+Alt combinations are excluded.
 */
export function isNativeTextEditCombo(combo: string, mac = isMac): boolean {
  const { mods, keys } = splitCombo(combo);
  if (keys.length !== 1) return false;
  const key = keys[0]!;
  const hasMod = mods.includes("Mod");
  const hasAlt = mods.includes("Alt");
  const hasShift = mods.includes("Shift");
  if (mac) {
    if (hasMod === hasAlt) return false;
    if (ARROW_KEYS.has(key)) return true;
    return !hasShift && DELETE_KEYS.has(key);
  }
  if (!hasMod || hasAlt) return false;
  if (ARROW_KEYS.has(key) || EDGE_KEYS.has(key)) return true;
  return !hasShift && DELETE_KEYS.has(key);
}

/**
 * True when `event` + `combo` matches a real OS text-editing shortcut (verifying physical Meta on macOS
 * and physical Ctrl on Windows/Linux so Ctrl+Arrow on macOS or Win+Arrow on Windows/Linux never false-triggers).
 */
export function isNativeTextEditEvent(
  event: { ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean } | undefined,
  combo: string,
  mac = isMac,
): boolean {
  if (!isNativeTextEditCombo(combo, mac)) return false;
  if (event && splitCombo(combo).mods.includes("Mod")) {
    return mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  }
  return true;
}

/** Non-Shift OS text-editing shortcuts (cursor/word jump and delete), which also stay with the shell in terminals. */
export function isTerminalNativeTextEditCombo(combo: string, mac = isMac): boolean {
  return !splitCombo(combo).mods.includes("Shift") && isNativeTextEditCombo(combo, mac);
}

/**
 * Whether an app/extension shortcut should yield to native text-editing behaviour inside a focused text input.
 * Yields only when the focused input actually holds text (empty inputs have nothing to move across or delete,
 * so custom navigation/modal-toggle shortcuts still chain cleanly even when an input is auto-focused).
 */
export function yieldsToNativeTextEdit(o: {
  combo: string;
  event?: { ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean };
  target: TextEditTarget | null;
  mac?: boolean;
  enabled?: boolean;
}): boolean {
  if (o.enabled === false) return false;
  const mac = o.mac ?? isMac;
  if (!isNativeTextEditEvent(o.event, o.combo, mac)) return false;
  const t = o.target;
  if (!t) return false;
  const composer =
    t.dataset?.composer !== undefined
      ? t
      : ((t.closest?.("[data-composer]") as TextEditTarget | null) ?? null);
  if (composer) {
    if (composer.isContentEditable === false) return false;
    // Check DOM textContent (stripping zero-width spaces used by editor-dom) rather than data-empty/data-value
    // so the very first character of an IME composition already counts as non-empty.
    return (composer.textContent ?? "").replace(/\u200b/g, "") !== "";
  }
  if (t.isContentEditable) {
    const root = (t.closest?.('[contenteditable="true"], [contenteditable=""]') as TextEditTarget | null) ?? t;
    return (root.textContent ?? "").replace(/\u200b/g, "") !== "";
  }
  const tag = (t.tagName ?? "").toUpperCase();
  if (tag === "TEXTAREA") return (t.value ?? "") !== "";
  if (tag === "INPUT") {
    if (NON_TEXT_INPUT_TYPES.has((t.type ?? "text").toLowerCase())) return false;
    return (t.value ?? "") !== "";
  }
  return false;
}



const KEY_NAMES: Record<string, string> = {
  Comma: ",",
  Period: ".",
  Slash: "/",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  BracketLeft: "[",
  BracketRight: "]",
  Minus: "-",
  Equal: "=",
  Backquote: "`",
  ArrowUp: "↑",
  ArrowDown: "↓",
  ArrowLeft: "←",
  ArrowRight: "→",
  Space: "Space",
  Enter: "Enter",
  Escape: "Esc",
};

/** "Mod+Shift+Comma" -> "Ctrl+Shift+," (or "⌘⇧," on a Mac); "J+K+L" stays "J+K+L" */
export function formatCombo(combo: string): string {
  if (!combo) return "";
  const { mods, keys } = splitCombo(combo);
  const names: string[] = mods.map((p) =>
    p === "Mod"
      ? isMac
        ? "⌘"
        : "Ctrl"
      : p === "Alt"
        ? isMac
          ? "⌥"
          : "Alt"
        : isMac
          ? "⇧"
          : "Shift",
  );
  names.push(...keys.map((k) => KEY_NAMES[k] ?? k));
  return names.join(
    isMac && !keys.length
      ? ""
      : isMac && mods.length && keys.length === 1
        ? ""
        : "+",
  );
}

/** A missing binding leaves just the action name, never empty parentheses. */
export function shortcutTitle(label: string, combo: string) {
  return combo ? `${label} (${formatCombo(combo)})` : label;
}

/** ARIA lists alternatives separated by spaces; it cannot represent a multi-step chord. */
export function ariaShortcut(combo: string, mac = isMac): string | undefined {
  const { mods, keys } = splitCombo(combo);
  if (keys.length !== 1) return undefined;
  const key = keys[0]!;
  const name = KEY_NAMES[key];
  return [...mods.map(m => m === "Mod" ? (mac ? "Meta" : "Control") : m),
    name?.length === 1 && !key.startsWith("Arrow") ? name : key].join("+");
}
