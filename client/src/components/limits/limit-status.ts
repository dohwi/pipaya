import type { AccountLimits } from "../../lib/account-limits";
import { t } from "../../lib/i18n";

/** No reading is different from a reading of zero. Keep account errors visible during a refresh. */
export function limitStatus(status: AccountLimits["status"] | undefined, loading: boolean) {
	if (status === "auth") return t("로그인 필요");
	if (status === "error") return t("잔량 조회 실패");
	return loading ? t("잔량 조회 중…") : t("잔량 정보 없음");
}
