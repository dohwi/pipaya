import { expect, test } from "bun:test";
import { acpModeText, displayedAcpMode, requestAcpMode } from "../src/lib/acp-mode";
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

test("known CLI modes get the app's words; an unknown one keeps the CLI's", () => {
	const tr = (k: string) => `T(${k})`;
	expect(acpModeText({ id: "default", name: "Default", description: "Ask before edits and commands, per your permission settings." }, tr))
		.toEqual({ name: "T(기본)", description: "T(수정과 명령 전에 물어봅니다)" });
	expect(acpModeText({ id: "pipaya-collab:plan", name: "Plan" }, tr).name).toBe("T(계획)");
	expect(acpModeText({ id: "agent-full-access", name: "Full access", elevated: true }, tr).name).toBe("T(전체 접근)");
	expect(acpModeText({ id: "profile:ci", name: "ci", description: "CI profile" }, tr)).toEqual({ name: "ci", description: "CI profile" });
	expect(acpModeText({ id: "custom", name: "Custom" }, tr)).toEqual({ name: "Custom", description: "" });
	// an inherited object key is not a known mode
	expect(acpModeText({ id: "constructor", name: "Ctor" }, tr)).toEqual({ name: "Ctor", description: "" });
});
