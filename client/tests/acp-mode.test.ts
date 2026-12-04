import { expect, test } from "bun:test";
import { displayedAcpMode, requestAcpMode } from "../src/lib/acp-mode";
import { ApiError } from "../src/lib/api";
import type { AcpState } from "../src/lib/types";

const initial: AcpState = { modes: [], commands: [], plan: [], currentMode: "default" };

test("shows the requested mode until newer ACP state overrides it or the request rolls back", () => {
	const pending = { modeId: "plan", snapshot: initial };
	expect(displayedAcpMode(initial, pending)).toBe("plan");
	expect(displayedAcpMode({ ...initial, currentMode: "acceptEdits" }, pending)).toBe("acceptEdits");
	expect(displayedAcpMode(initial, null)).toBe("default");
});

test("distinguishes admin-only mode changes from other request failures", async () => {
	expect(await requestAcpMode(async () => ({ ok: true }))).toBe("ok");
	expect(await requestAcpMode(async () => { throw new ApiError(403, "forbidden", "admin only"); })).toBe("forbidden");
	await expect(requestAcpMode(async () => { throw new ApiError(409, "conflict", "closed"); })).rejects.toThrow("closed");
});
