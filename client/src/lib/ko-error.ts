import { getLang, msg } from "./i18n";

// Only translate recognized diagnostics at display time. Never rewrite stored logs or tool results.
const phrases = new Map<string, string>([
	["prompt is too long", msg("입력 내용이 너무 깁니다")],
	["upstream stream closed with zero output", msg("모델이 응답을 보내기 전에 연결이 종료되었습니다")],
	["unexpected eof", msg("데이터가 끝나기 전에 연결이 끊겼습니다")],
	["broken pipe", msg("데이터를 보내는 중 연결이 끊겼습니다")],
	["context deadline exceeded", msg("처리 제한 시간이 초과되었습니다")],
	["no route to host", msg("호스트에 연결할 경로가 없습니다")],
	["network request failed", msg("네트워크 요청에 실패했습니다")],
	["load failed", msg("불러오지 못했습니다")],
	["request aborted", msg("요청이 취소되었습니다")],
	["timeout", msg("시간이 초과되었습니다")],
	["invalid request", msg("요청이 올바르지 않습니다")],
	["host not found", msg("호스트를 찾을 수 없습니다")],
	["bad request", msg("잘못된 요청입니다")],
	["unauthorized", msg("인증이 필요합니다")],
	["forbidden", msg("접근이 거부되었습니다")],
	["not found", msg("요청한 대상을 찾을 수 없습니다")],
	["request timeout", msg("요청 시간이 초과되었습니다")],
	["conflict", msg("요청이 현재 상태와 충돌합니다")],
	["payload too large", msg("요청 데이터가 너무 큽니다")],
	["request entity too large", msg("요청 본문이 너무 큽니다")],
	["unprocessable entity", msg("요청 내용을 처리할 수 없습니다")],
	["too many requests", msg("요청이 너무 많습니다. 잠시 후 다시 시도하세요")],
	["internal server error", msg("서버 내부 오류가 발생했습니다")],
	["bad gateway", msg("게이트웨이가 잘못된 응답을 받았습니다")],
	["service unavailable", msg("현재 서비스를 이용할 수 없습니다")],
	["gateway timeout", msg("게이트웨이 응답 시간이 초과되었습니다")],
	["overloaded", msg("서버에 요청이 몰리고 있습니다")],
	["rate limit exceeded", msg("요청 한도를 초과했습니다")],
	["usage limit exceeded", msg("사용량 한도를 초과했습니다")],
	["invalid api key", msg("API 키가 올바르지 않습니다")],
	["invalid token", msg("인증 토큰이 올바르지 않습니다")],
	["context length exceeded", msg("컨텍스트 길이 제한을 초과했습니다")],
	["model not found", msg("모델을 찾을 수 없습니다")],
	["request timed out", msg("요청을 기다리는 시간이 초과되었습니다")],
	["connection error", msg("연결 오류가 발생했습니다")],
	["connection refused", msg("연결이 거부되었습니다")],
	["connection reset by peer", msg("상대 서버가 연결을 끊었습니다")],
	["connection timed out", msg("연결 시간이 초과되었습니다")],
	["network is unreachable", msg("네트워크에 연결할 수 없습니다")],
	["failed to fetch", msg("서버 응답을 가져올 수 없습니다")],
	["fetch failed", msg("서버 요청에 실패했습니다")],
	["socket hang up", msg("소켓 연결이 끊겼습니다")],
	["stream disconnected before completion", msg("응답이 끝나기 전에 연결이 끊겼습니다")],
	["the operation was aborted", msg("작업이 취소되었습니다")],
	["permission denied", msg("접근 권한이 없습니다")],
	["operation not permitted", msg("허용되지 않는 작업입니다")],
	["no such file or directory", msg("파일이나 폴더가 없습니다")],
	["not a directory", msg("폴더가 아닙니다")],
	["is a directory", msg("파일이 아닌 폴더입니다")],
	["file exists", msg("파일이 이미 있습니다")],
	["no space left on device", msg("저장 공간이 부족합니다")],
	["too many open files", msg("열려 있는 파일이 너무 많습니다")],
	["folder unavailable", msg("폴더를 사용할 수 없습니다")],
	["name already exists", msg("이미 사용 중인 이름입니다")],
	["entry changed", msg("항목이 변경되었습니다")],
	["the session home is outside the workspace", msg("대화 홈이 작업 공간 밖에 있습니다")],
	["the session is working; move it after it finishes", msg("작업을 마친 뒤 폴더를 옮기세요")],
	["the cli working folder changed; reopen the session", msg("CLI 작업 폴더가 변경되었습니다. 대화를 다시 여세요")],
	["working folder changed; reopen the folder menu", msg("작업 폴더가 변경되었습니다. 폴더 메뉴를 다시 여세요")],
	["session changed or is busy; inspect again when idle", msg("대화가 변경되었거나 작업 중입니다. 작업이 끝나면 다시 확인하세요")],
	["leave elevated cli mode before changing its home", msg("대화 홈을 변경하기 전에 CLI의 권한 상승 모드를 종료하세요")],
	["cannot safely reopen this cli conversation in another folder", msg("다른 폴더에서 이 CLI 대화를 안전하게 다시 열 수 없습니다")],
	["use the real working folder path before changing home", msg("홈을 변경하려면 실제 작업 폴더 경로를 사용하세요")],
	["cwd is not a directory", msg("작업 경로가 폴더가 아닙니다")],
	["session is closed; resume it first (patch closed=false)", msg("닫힌 대화입니다. 먼저 대화를 다시 여세요 (PATCH closed=false)")],
	["oldtext was not found in the file", msg("파일에서 oldText와 일치하는 내용을 찾지 못했습니다")],
]);

// For bare codes and structured provider payloads, add a summary without parsing or dropping the payload.
const codes = new Map<string, string>([
	["400", "bad request"],
	["401", "unauthorized"],
	["403", "forbidden"],
	["404", "not found"],
	["408", "request timeout"],
	["409", "conflict"],
	["413", "payload too large"],
	["422", "unprocessable entity"],
	["429", "too many requests"],
	["500", "internal server error"],
	["502", "bad gateway"],
	["503", "service unavailable"],
	["504", "gateway timeout"],
	["529", "overloaded"],
	["invalid_request_error", "invalid request"],
	["rate_limit_error", "rate limit exceeded"],
	["EPIPE", "broken pipe"],
	["ECONNREFUSED", "connection refused"],
	["ECONNRESET", "connection reset by peer"],
	["ETIMEDOUT", "connection timed out"],
	["ENOTFOUND", "host not found"],
	["ENETUNREACH", "network is unreachable"],
	["ENOENT", "no such file or directory"],
	["EACCES", "permission denied"],
	["EPERM", "operation not permitted"],
	["ENOTDIR", "not a directory"],
	["EISDIR", "is a directory"],
	["EEXIST", "file exists"],
	["ENOSPC", "no space left on device"],
	["EMFILE", "too many open files"],
]);

export function localizeError(raw: string): string {
	if (!raw || getLang() !== "ko") return raw;
	const path = /^(.+) (is not a folder|is outside the workspace this server may use|is not a regular file)$/.exec(raw);
	if (path) {
		const reason = path[2] === "is not a folder" ? msg("폴더가 아닙니다")
			: path[2] === "is not a regular file" ? msg("일반 파일이 아닙니다") : msg("서버에서 허용한 작업 공간 밖의 경로입니다");
		return `${reason}: ${path[1]}`;
	}
	const prefix = /^(?:(?:Error|TypeError|read|write): )?(?:(?:HTTP |connect |read |write |getaddrinfo )?(\d{3}|E[A-Z]+|[a-z]+_[a-z_]+)\b[: ]*)?/.exec(raw)!;
	const detail = raw.slice(prefix[0].length);
	const head = detail.split(/[:,.\n]/, 1)[0];
	const translated = phrases.get(head.toLowerCase());
	if (translated) return prefix[0] + translated + detail.slice(head.length);
	const reason = codes.get(prefix[1]);
	if (reason && !/[가-힣]/.test(detail)) return `${phrases.get(reason)} (${raw})`; // i18n-ok: avoid double translation
	return raw;
}
