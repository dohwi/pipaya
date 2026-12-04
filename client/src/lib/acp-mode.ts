import { ApiError } from "./api";
import type { AcpState } from "./types";

export type PendingAcpMode = { modeId: string; snapshot: AcpState };

/** A newer ACP snapshot wins even if the POST has not settled yet. */
export function displayedAcpMode(acp: AcpState, pending: PendingAcpMode | null): string {
	return (pending?.snapshot === acp ? pending.modeId : acp.currentMode) ?? "";
}

export async function requestAcpMode(request: () => Promise<unknown>): Promise<"ok" | "forbidden"> {
	try {
		await request();
		return "ok";
	} catch (e) {
		if (e instanceof ApiError && e.status === 403) return "forbidden";
		throw e;
	}
}
