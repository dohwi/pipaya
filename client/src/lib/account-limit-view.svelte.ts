import { ApiError, type Api } from "./api";
import type { AccountLimits } from "./account-limits";
import { t } from "./i18n";
import { K, read, write } from "./persist";

/** Shared device preference; readings themselves belong only to the current server/view. */
let preference = $state<boolean | undefined>(undefined);
export const accountUsagePreference = {
	get enabled() { return preference ?? read<boolean>(K.pickerAccountLimits, false) === true; },
	set enabled(on: boolean) { preference = on; write(K.pickerAccountLimits, on); },
};

export function usageRequestProblem(e: unknown): string {
	if (e instanceof ApiError) {
		if (e.status === 404) return t("서버 업데이트 필요");
		if (e.status === 401 || e.status === 403) return t("잔량 조회 권한 없음");
		if (e.status === 0) return t("서버 연결 확인");
	}
	return t("잔량 조회 실패");
}

export function accountUsage(source: () => Api | null) {
	let readings = $state.raw(new Map<string, AccountLimits>());
	let loading = $state(false);
	let problem = $state("");
	let revision = $state(0);
	let force = false;
	$effect(() => {
		void revision;
		const api = accountUsagePreference.enabled && source();
		readings = new Map(); problem = ""; loading = !!api;
		if (!api) return;
		const controller = new AbortController();
		const refresh = force; force = false;
		void api.scoped(controller.signal).acpUsage(refresh).then(rows => {
			if (!controller.signal.aborted) readings = new Map(rows.map(q => [`acp-${q.agent}\0${q.profileId}`, q]));
		}).catch(e => {
			if (!controller.signal.aborted) problem = usageRequestProblem(e);
		}).finally(() => { if (!controller.signal.aborted) loading = false; });
		const resume = () => { if (document.visibilityState === "visible") revision++; };
		const online = () => { revision++; };
		document.addEventListener("visibilitychange", resume); window.addEventListener("online", online);
		return () => { controller.abort(); document.removeEventListener("visibilitychange", resume); window.removeEventListener("online", online); };
	});
	return { get readings() { return readings; }, get loading() { return loading; }, get problem() { return problem; }, retry: () => { force = true; revision++; } };
}
