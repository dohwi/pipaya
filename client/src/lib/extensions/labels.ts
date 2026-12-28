import { msg, protectI18nKeys } from "../i18n";
import type { ExtensionPackage, Permission } from "./schema";

/** What an extension package brings, as labels for its card (Korean source strings, translated where shown). */
export const featuresOf = (pkg: ExtensionPackage): string[] => [pkg.theme ? msg("테마") : "", pkg.commands?.length ? msg("템플릿 명령") : "", pkg.locales?.length ? msg("언어팩") : "", pkg.code?.trim() ? msg("실행 코드") : "", pkg.styles ? msg("앱 스타일") : "", pkg.components ? msg("앱 컴포넌트") : "", pkg.assets ? msg("디자인 파일") : ""].filter(Boolean);

/** What each permission lets an extension do, as the sentence shown in the consent dialog. Every permission needs one. */
export const permissionLabels: Record<Permission, string> = {
		commands: msg("명령 등록: 슬래시 명령을 추가합니다."),
		composer: msg("입력창 접근: 입력 내용을 채우거나 입력창 버튼을 추가합니다."),
		status: msg("상태 표시: 화면에 상태 항목을 표시합니다."),
		context: msg("대화 정보: 세션 ID, 모델, 제공자와 실행·연결 상태를 읽습니다."),
		storage: msg("로컬 저장소: 확장 전용 데이터를 이 브라우저에 저장합니다."),
		notifications: msg("알림: 화면에 알림을 표시합니다."),
		locales: msg("언어팩: 이 확장이 담은 번역을 설정의 언어 목록에 추가하고, 서버에 올려 다른 기기에서도 쓸 수 있게 합니다."),
		"system-notifications": msg("시스템 알림: OS·모바일 푸시 알림을 보내고 앱이 닫혀 있어도 작업·승인 이벤트 알림을 등록합니다. 알림 문구가 OS와 푸시 제공자에 전달됩니다."),
		events: msg("이벤트 구독: 대화와 작업 상태 변경 이벤트를 받습니다."),
		ui: msg("확장 화면: 패널·폼·입력창 위젯을 표시하고, 사용자가 입력한 해당 화면의 값을 받습니다."),
		navbar: msg("내비게이션: 상단 영역에 읽기 전용 확장 항목(아이콘·텍스트·진행률)을 표시합니다."),
		configuration: msg("설정 내보내기·가져오기: 앱 승인 후 서버 주소·확장 패키지·비민감 설정에 접근합니다. 가져온 코드는 자동 실행하지 않습니다."),
		"configuration-background": msg("자동 설정 접근: 최초 승인 후 비민감 설정을 반복해서 읽고 일반 설정을 자동 적용합니다. 확장 코드 변경은 추가 승인이 필요합니다."),
		"http-write": msg("HTTP JSON 읽기·쓰기: 사용자 설정의 httpOrigin으로 요청하고 선택적인 httpToken을 Bearer 인증으로 사용합니다."),
		server: msg("서버 기능 호출: 서버에서 실행되는 확장 기능을 호출하고, 그 확장이 저장한 대화별 기록과 보낸 이벤트를 읽습니다."),
		shortcuts: msg("단축키 등록: Ctrl/⌘ 또는 Alt가 들어간 키 조합을 추가합니다. 키를 누르고 있는 동안 동작하는 단축키도 만들 수 있습니다. 앱의 기본 단축키는 바꿀 수 없습니다."),
		dialogs: msg("대화상자: 확인·선택·입력 창을 띄워 사용자에게 묻습니다."),
		session: msg("대화 제어: 열려 있는 대화에 메시지를 보내거나 실행을 중지합니다. 보낸 메시지는 에이전트가 실행합니다."),
		panes: msg("패널 제어: 열려 있는 그룹의 대화·터미널을 읽고, 메시지를 보내고, 모델·추론 강도를 바꾸고, 만들고 닫고, 배치를 바꿉니다. 보낸 메시지는 에이전트가 실행하고 터미널을 닫으면 실행 중인 작업이 끝납니다."),
		tools: msg("도구 결과 표시: 도구 호출 결과를 확장이 만든 화면으로 대신 보여줍니다. 결과 내용을 읽습니다."),
		messages: msg("기록 표시: 확장이 대화에 남긴 기록을 대화 중간에 카드로 보여줍니다. 기록 내용을 읽습니다."),
		slots: msg("화면 영역: 헤더 아래와 입력창 위에 읽기 전용 항목을 표시합니다."),
		"composer-filter": msg("보내기 전 가공: 보내려는 메시지를 읽고, 바꾸거나 전송을 막을 수 있습니다. 입력한 내용이 확장 코드에 전달됩니다."),
		"session-labels": msg("대화 라벨: 사이드바와 대화 헤더의 제목 앞에 짧은 라벨을 붙입니다. 대화 목록을 읽지는 않습니다."),
		"account-limits": msg("계정 잔량: 확장이 읽어 온 계정별 잔량을 앱의 잔량 표시줄에 보여 줍니다. 앱의 다른 데이터는 읽지는 않습니다."),
		"composer-mentions": msg("@ 자동완성: 입력창의 @ 완성 목록과 강조를 확장이 정합니다. 입력 중인 내용은 읽지 않습니다."),
		"ui-style": msg("앱 전체 스타일: 앱 화면 전체에 CSS를 적용해 기존 디자인을 바꿉니다. 화면을 가리거나 다른 화면처럼 꾸밀 수 있습니다."),
		"ui-components": msg("앱 안에서 컴포넌트 실행(고위험): 확장의 Svelte 코드가 격리 없이 앱 안에서 실행되어 화면을 원하는 위치에 그리거나 기존 화면을 교체합니다. 대화 내용, 서버 연결 정보와 토큰 등 앱의 모든 데이터에 접근할 수 있습니다. 신뢰하는 개발자의 확장만 허용하세요."),
		workspace: msg("화면 배치: 사이드바를 열고 닫거나 너비를 바꾸고, 탭을 열고 순서를 바꾸고, 설정·대화상자를 열고, 앱 기본 명령(/new, /compact 등)을 실행합니다."),
		network: msg("인터넷 접근: 확장 코드가 인터넷의 http(s) 주소 어디로든 요청을 보내고 응답을 읽습니다. 확장이 받은 데이터를 외부로 보낼 수 있습니다. 앱의 쿠키와 서버 토큰은 함께 보내지 않습니다. 이 컴퓨터·LAN·Tailscale 주소는 따로 허용해야 합니다."),
		"network-local": msg("내부망 접근(주의): 이 컴퓨터(localhost), 같은 LAN, Tailscale 안의 기기와 서비스(공유기 관리 화면, NAS, 로컬 모델 서버 등)에 요청을 보내고 응답을 읽습니다. 인터넷 접근(network) 권한과 함께 써야 합니다."),
		"server-api": msg("서버 API 전체 사용(고위험): 연결된 pipaya 서버의 API를 사용자 권한으로 호출합니다. 대화 기록 읽기, 대화 생성·삭제, 에이전트 실행 등 사실상 앱의 전체 권한을 행사할 수 있습니다(토큰·자격증명·터미널·다른 확장 설정 등 일부 관리 경로는 추가 방어로 차단되며, 토큰 자체는 확장에 주지 않습니다)."),
		"open-url": msg("링크 열기: http(s)·mailto 주소를 시스템 브라우저나 새 탭으로 엽니다."),
		clipboard: msg("클립보드 쓰기: 확장이 정한 텍스트를 클립보드에 복사합니다."),
		http: msg("HTTP 읽기: extension이 설정한 서버 주소로 GET 요청을 보내 JSON을 읽습니다 (자격 증명 미전송)."),
	};

protectI18nKeys([
	...Object.values(permissionLabels),
	msg("격리 없이 앱 안에서 직접 실행되어 대화와 서버 토큰을 포함한 모든 데이터에 접근합니다. 신뢰하는 패키지만 켜세요."),
	msg("격리된 환경에서 실행되지만 서버 API를 사용자 권한으로 호출해 대화를 읽고 설정을 바꿀 수 있습니다. 신뢰하는 패키지만 켜세요."),
	msg("격리된 환경에서 실행되지만 안전과 자원 사용은 보장되지 않습니다. 신뢰하는 패키지만 켜세요."),
	msg("격리 없이 앱 안에서 직접 실행되어 대화와 서버 토큰을 포함한 모든 데이터에 접근합니다. 신뢰하는 확장만 허용하세요."),
	msg("화면 권한"),
	msg("기본 화면 사용 중"),
	msg("코드 변경 · 재승인 필요"),
	msg("이 확장이 화면 코드를 바꿨습니다."),
	msg("이 확장은 자기 설정 화면을 직접 그리는 코드를 가지고 있습니다."),
	msg("이 기기에서 허용"),
	msg("이 기기에서 아직 승인하지 않은 확장입니다. 권한을 확인한 뒤 직접 켜 주세요"),
	msg("다른 기기에서 켠 확장입니다. 이 기기에서 실행하려면 권한을 확인한 뒤 직접 켜 주세요."),
	msg("새 버전으로 업데이트되었습니다. 변경된 내용이나 권한을 확인한 뒤 이 기기에서 다시 켜 주세요."),
]);
