import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

describe("closed chats permanent deletion", () => {
	test("resume opens the same management dialog without an immediate deletion affordance", () => {
		const commands = readFileSync(resolve(__dirname, "../src/lib/commands.ts"), "utf-8");
		const resume = commands.slice(commands.indexOf("function resume()"), commands.indexOf("function findChat()"));
		const palette = readFileSync(resolve(__dirname, "../src/components/shell/Palette.svelte"), "utf-8");
		expect(resume).toContain("app.openSessions(app.serverId)");
		expect(resume).not.toContain("app.remove(");
		expect(palette).not.toContain("ondelete");
		expect(palette).not.toContain('e.key === "Delete"');
	});

	test("server store delete cleans up all dependent tables", () => {
		const srvStoreSrc = readFileSync(resolve(__dirname, "../../server/src/store.ts"), "utf-8");
		const srvDbSrc = readFileSync(resolve(__dirname, "../../server/src/db.ts"), "utf-8");
		expect(srvStoreSrc).toContain("DELETE FROM sessions WHERE id = $id");
		expect(srvDbSrc).toMatch(/CREATE TABLE IF NOT EXISTS messages[\s\S]*?REFERENCES sessions\(id\) ON DELETE CASCADE/);
		expect(srvDbSrc).toMatch(/CREATE TABLE IF NOT EXISTS session_contexts[\s\S]*?REFERENCES sessions\(id\) ON DELETE CASCADE/);
		expect(srvDbSrc).toMatch(/CREATE TABLE IF NOT EXISTS events[\s\S]*?REFERENCES sessions\(id\) ON DELETE CASCADE/);
	});

	test("SessionsDialog and SessionsPanel manage only closed chats and confirm permanent deletion", () => {
		const dlgSrc = readFileSync(resolve(__dirname, "../src/components/agent/SessionsDialog.svelte"), "utf-8");
		const panelSrc = readFileSync(resolve(__dirname, "../src/components/agent/SessionsPanel.svelte"), "utf-8");
		expect(dlgSrc).toContain('t("닫은 대화 목록")');
		expect(panelSrc).toContain("api.allSessions(true)");
		expect(panelSrc).not.toContain("api.allSessions()");
		expect(panelSrc).not.toContain("대화 닫기");
		expect(panelSrc).not.toContain('t("닫음")');
		expect(panelSrc).toContain('t("다시 열기")');
		expect(panelSrc).toContain('t("{n}개 영구 삭제"');
		expect(panelSrc).toContain("<ConfirmButton");
	});
});
