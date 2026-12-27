import { expect, test } from "bun:test";
import { limitStatus } from "../src/components/limits/limit-status";
import { t } from "../src/lib/i18n";

test("an account that needs attention keeps its reason while the board is loading", () => {
	for (const loading of [false, true]) {
		expect(limitStatus("auth", loading)).toBe(t("로그인 필요"));
		expect(limitStatus("error", loading)).toBe(t("잔량 조회 실패"));
	}
});

test("no reading is pending or unavailable, never a zero balance", () => {
	for (const status of [undefined, "ok", "unavailable"] as const) {
		expect(limitStatus(status, true)).toBe(t("잔량 조회 중…"));
		expect(limitStatus(status, false)).toBe(t("잔량 정보 없음"));
	}
});
