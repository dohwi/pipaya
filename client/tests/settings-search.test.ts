import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { setLang } from "../src/lib/i18n";
import { SETTINGS_TABS, isModelsSub, matches, modelConnectionTab, nextSearchHit, offlineTab, queryWords, resolveSettingsTab, searchSettings, shownModelsSub, type ShortcutEntry } from "../src/lib/settings-search";
import { toolLabel, toolTooltip } from "../src/lib/tool-settings";
import { focusTargets } from "../src/lib/settings-focus";
import { keyAccounts, oauthAccounts } from "../src/lib/pi-sdk";
import type { ProviderInfo } from "../src/lib/types";

beforeEach(() => setLang("ko"));
afterAll(() => setLang("en"));

const keys: ShortcutEntry[] = [{ id: "newChat", label: "새 대화", combo: "Mod+N", shown: "Ctrl+N" }];
const find = (q: string, hasServer = true) => searchSettings(queryWords(q), { hasServer, shortcuts: keys });

describe("query words", () => {
	test("split on whitespace and ignore case", () => {
		expect(queryWords("  Dark   Theme ")).toEqual(["dark", "theme"]);
		expect(queryWords("   ")).toEqual([]);
	});
	test("every word has to match", () => {
		expect(matches(["dark", "theme"], "Theme: dark mode")).toBe(true);
		expect(matches(["dark", "font"], "Theme: dark mode")).toBe(false);
	});
});

describe("settings search", () => {
	test("an empty query finds nothing", () => {
		expect(find("")).toEqual([]);
	});
	test("a server section is found by its name and opens that tab", () => {
		const hit = find("백업").find((h) => h.key === "tab:backup");
		expect(hit?.target).toEqual({ tab: "backup" });
	});
	test("the CLI mode picker is discoverable under chat settings", () => {
		for (const q of ["수정 자동 승인", "accept edits"]) expect(find(q).find(h => h.title === "CLI 권한 모드")?.target.tab).toBe("sessions");
	});
	test("the voice fields are found by their own words", () => {
		expect(find("whisper").some((h) => h.target.tab === "sessions" && h.target.sub === "voice")).toBe(true);
		expect(find("받아쓰기").some((h) => h.target.tab === "sessions" && h.target.sub === "voice")).toBe(true);
	});
	test("a loose setting is found by an English keyword and opens the tab that holds it", () => {
		const hit = find("zoom").find((h) => h.key.startsWith("item:"));
		expect(hit).toMatchObject({ title: "화면 배율", target: { tab: "general" } });
	});
	test("mobile hold-to-queue setting is searchable in Korean and English", () => {
		for (const q of ["대기열", "follow-up", "길게", "hold queue"]) {
			expect(find(q).some((h) => h.title === "길게 눌러 바로 대기열에 넣기" && h.target.tab === "general"), q).toBe(true);
		}
	});
	test("session open, input key, hover card, and reduced motion UX settings are searchable", () => {
		const cases: [string, string[]][] = [
			["@멘션 클릭", ["멘션", "mention modal", "태그 클릭"]],
			["그래프에서 대화 클릭", ["그래프", "graph modal", "세션 카드", "대화 카드"]],
			["알림 미리보기", ["알림 내용", "잠금 화면", "notification previews"]],
			["완료 알림 클릭", ["완료 알림", "toast notice", "토스트"]],
			["멘션 미리 보기 카드", ["호버", "hover preview", "미리보기 카드"]],
			["보내기 키", ["보내기 키", "ctrl+enter", "send key"]],
			["실행 중 보내기", ["실행 중", "running enter", "steer queue"]],
			["새 채팅 효과", ["배경 효과", "seasonal"]],
			["출력 속도 표시", ["output speed", "푸터 평균"]],
			["동작 줄이기", ["동작 줄이기", "reduced motion", "애니메이션"]],
		];
		for (const [title, queries] of cases) {
			for (const q of queries) {
				expect(find(q).some((h) => h.title === title && h.target.tab === "general"), `${title}: ${q}`).toBe(true);
			}
		}
	});
	test("device-scoped extension settings live in general and server-scoped notification policy lives in sessions", () => {
		for (const q of ["안전 모드", "safe mode", "extensions off"]) {
			expect(find(q, false).some((h) => h.title === "안전 모드" && h.target.tab === "general"), q).toBe(true);
		}
		for (const q of ["화면 확장 업데이트", "trust update"]) {
			expect(find(q, false).some((h) => h.title === "화면 확장 업데이트 자동 유지" && h.target.tab === "general"), q).toBe(true);
		}
		for (const q of ["마켓플레이스", "marketplace"]) {
			expect(find(q, true).some((h) => h.title === "확장 마켓플레이스" && h.target.tab === "srvext"), q).toBe(true);
		}
		for (const q of ["에이전트 간 대화", "quiet peers"]) {
			expect(find(q, true).some((h) => h.title === "에이전트 간 대화는 알림 안 함" && h.target.tab === "sessions"), q).toBe(true);
			expect(find(q, false).some((h) => h.title === "에이전트 간 대화는 알림 안 함"), `${q} no-server`).toBe(false);
		}
		for (const q of ["폰으로 다시 알림", "escalate"]) {
			expect(find(q, true).some((h) => h.title === "폰으로 다시 알림" && h.target.tab === "sessions"), q).toBe(true);
			expect(find(q, false).some((h) => h.title === "폰으로 다시 알림"), `${q} no-server`).toBe(false);
		}
	});

	test("subagent delegation is found by its name, in English, and by its old name", () => {
		for (const q of ["서브에이전트", "subagent", "delegate", "도우미"]) expect(find(q).some((h) => h.target.tab === "tools"), q).toBe(true);
	});
	test("a tool is found by Korean name, id or legacy wording and jumps to its row", () => {
		for (const q of ["다른 세션 관리", "PEER", "메시지·읽기", "manage other sessions"]) {
			expect(find(q).find((h) => h.key === "tool:peer")).toMatchObject({ title: "다른 세션 관리", target: { tab: "tools", tool: "peer" } });
		}
		expect(find("bash")[0]?.key).toBe("tool:bash");
		expect(find("셸 명령 실행").find((h) => h.key === "tool:bash")?.target.tool).toBe("bash");
		expect(focusTargets({ kind: "tool", name: "bash" })).toEqual({ want: ['[data-tool="bash"]'], fallback: '[data-focus="tools"]' });
		setLang("en");
		expect(find("manage other sessions").some((h) => h.key === "tool:peer")).toBe(true);
		expect(find("다른 세션 관리").some((h) => h.key === "tool:peer")).toBe(true);
	});
	test("the selected server's catalog includes extensions and excludes unavailable tools", () => {
		const tools = { locked: ["read"], toggleable: ["peer", "ext:lookup", "read"] };
		const toolHits = (q: string, serverOnline = true) => searchSettings(queryWords(q), { hasServer: true, serverOnline, shortcuts: [], tools }).filter((h) => h.key.startsWith("tool:"));
		expect(toolHits("ext:lookup")).toMatchObject([{ title: "ext:lookup", target: { tab: "tools", tool: "ext:lookup" } }]);
		expect(toolHits("read").filter((h) => h.key === "tool:read")).toHaveLength(1);
		expect(toolHits("schedule")).toEqual([]);
		expect(toolHits("peer", false)).toEqual([]);
		expect(find("peer", false).some((h) => h.key === "tool:peer")).toBe(false);
	});
	test("guard, devices, and prompt templates are searchable and route to their sub-tabs", () => {
		for (const q of ["명령 보호", "guard", "rm", "wipefs", "force push", "재부팅", "원격 스크립트", "차단"])
			expect(find(q).some((h) => h.target.tab === "tools" && h.target.sub === "guard"), q).toBe(true);
		for (const q of ["프롬프트 템플릿", "template", "/prompt:"])
			expect(find(q).some((h) => h.target.tab === "sessions" && h.target.sub === "templates"), q).toBe(true);
		for (const q of ["기본 시스템 프롬프트", "system prompt"])
			expect(find(q).some((h) => h.title === "기본 시스템 프롬프트" && h.target.tab === "sessions" && !h.target.sub), q).toBe(true);
		for (const q of ["접속 기기", "qr", "phone", "페어링"])
			expect(find(q).some((h) => h.target.tab === "info" && h.target.sub === "devices"), q).toBe(true);
	});
	test("a shortcut is found by its keys and hands its name to the shortcut list as a filter", () => {
		const hit = find("ctrl+n").find((h) => h.key === "key:newChat");
		expect(hit).toMatchObject({ combo: "Ctrl+N", target: { tab: "keys", keyFilter: "새 대화" } });
	});
	test("server sections are left out when there is no server", () => {
		expect(find("에이전트", false).some((h) => h.key === "tab:tools")).toBe(false);
		expect(find("에이전트", true).some((h) => h.key === "tab:tools")).toBe(true);
	});
});

describe("tabs and tool labels", () => {
	test("tab ids are unique", () => {
		const ids = SETTINGS_TABS.map((x) => x.id);
		expect(new Set(ids).size).toBe(ids.length);
	});
	test("the nav groups: 이 기기 is first and backup stays with device settings", () => {
		const flags = SETTINGS_TABS.map((x) => x.server);
		expect(SETTINGS_TABS[0]).toMatchObject({ id: "general", label: "이 기기", server: false });
		expect(flags.indexOf(true)).toBe(3);
		expect(SETTINGS_TABS.at(-1)?.id).toBe("info");
		expect(SETTINGS_TABS.filter((x) => !x.server).map((x) => x.id)).toEqual(["general", "keys", "backup"]);
	});
	test("settings and shortcut hits land on common sections whatever server is chosen", () => {
		expect(find("zoom").find((h) => h.key.startsWith("item:"))?.where).toBe("이 기기 · 화면");
		expect(find("ctrl+n", false).find((h) => h.key === "key:newChat")?.target.tab).toBe("keys");
	});
	test("tool names are short and full descriptions remain in tooltips", () => {
		expect(toolLabel("bash")).toBe("셸 명령 실행");
		expect(toolLabel("bash_job")).toBe("백그라운드 작업");
		expect(toolLabel("glob")).toBe("파일 경로 검색");
		expect(toolLabel("mcp")).toBe("MCP 서버 관리");
		expect(toolTooltip("mcp")).toBe("MCP 서버 조회·추가·변경·삭제 (mcp)");
		expect(toolLabel("my-ext-tool")).toBe("my-ext-tool");
		expect(toolTooltip("my-ext-tool")).toBe("my-ext-tool");
	});
	test("the sections stay compact (3 common + 7 server) in grouped mental-model order", () => {
		const ids = SETTINGS_TABS.map((x) => x.id);
		expect(ids).toEqual(["general", "keys", "backup", "sessions", "schedules", "models", "tools", "mcp", "srvext", "info"]);
	});
});

describe("offline server", () => {
	test("only the info section of a server stays searchable (and not its online-only devices sub-tab)", () => {
		const hits = (q: string) => searchSettings(queryWords(q), { hasServer: true, serverOnline: false, shortcuts: keys });
		expect(hits("서버").map((h) => h.target.tab)).toContain("info");
		expect(hits("페어링").some((h) => h.target.sub === "devices")).toBe(false);
		expect(hits("에이전트").map((h) => h.target.tab)).not.toContain("tools");
		expect(hits("자동 삭제").map((h) => h.target.tab)).not.toContain("sessions");
		expect(hits("quiet peers").map((h) => h.target.tab)).not.toContain("sessions");
		expect(hits("안전 모드").map((h) => h.target.tab)).toContain("general");
	});
});

describe("모델 sub-tabs", () => {
	test("deep links land on the default models, PI SDK, API or one CLI's accounts", () => {
		expect(resolveSettingsTab("defaults")).toEqual({ tab: "models", sub: "defaults" });
		expect(resolveSettingsTab("pisdk")).toEqual({ tab: "models", sub: "pisdk" });
		expect(resolveSettingsTab("api")).toEqual({ tab: "models", sub: "api" });
		expect(resolveSettingsTab("acp")).toEqual({ tab: "models", sub: "acp" });
		expect(resolveSettingsTab("acp:codex")).toEqual({ tab: "models", sub: "acp:codex" });
		expect(resolveSettingsTab("agent")).toEqual({ tab: "models" });
		expect(resolveSettingsTab("acp:Bad Id")).toEqual({ tab: "general" });
		expect(isModelsSub("acp:agy")).toBe(true);
		expect(resolveSettingsTab("acp:copilot")).toEqual({ tab: "models", sub: "acp:copilot" });
		expect(isModelsSub("acp:")).toBe(false);
		expect(isModelsSub(undefined)).toBe(false);
	});
	test("all CLI deep links land on the unified acp tab, falling back to API only when the server offers no CLIs", () => {
		expect(shownModelsSub("acp:codex", null)).toBe("acp");
		expect(shownModelsSub("acp:codex", ["claude", "codex", "agy"])).toBe("acp");
		expect(shownModelsSub("acp:gone", ["claude"])).toBe("acp");
		expect(shownModelsSub("acp:codex", [])).toBe("api");
		expect(shownModelsSub("acp", null)).toBe("acp");
		expect(shownModelsSub("acp", ["claude", "codex"])).toBe("acp");
		expect(shownModelsSub("acp", [])).toBe("api");
		expect(shownModelsSub("pisdk", [])).toBe("pisdk");
	});
	test("search finds the PI SDK sign-ins and the agent CLI accounts on their own tabs", () => {
		for (const q of ["oauth", "pi sdk", "구독 로그인"]) expect(find(q).some((h) => h.target.tab === "models" && h.target.sub === "pisdk"), q).toBe(true);
		for (const q of ["agy", "codex", "copilot", "코파일럿", "모델 숨기기"]) expect(find(q).some((h) => h.target.tab === "models" && h.target.sub === "acp"), q).toBe(true);
		for (const q of ["opencode", "pi coding"]) expect(find(q).some((h) => h.target.sub === "acp"), q).toBe(false);
		expect(find("fallback").find((h) => h.title === "폴백 모델")?.target).toEqual({ tab: "models", sub: "defaults" });
		for (const q of ["시스템 모델", "이미지 모델", "컨텍스트 압축 모델", "새 대화 기본 모델"]) expect(find(q).find((h) => h.title === q)?.target, q).toEqual({ tab: "models", sub: "defaults" });
		expect(find("모델 연결").find((h) => h.title === "모델 연결")?.target).toEqual({ tab: "models", sub: "api" });
	});
});

describe("PI SDK and API lists", () => {
	const p = (id: string, extra: Partial<ProviderInfo>): ProviderInfo => ({ id, name: id, configured: true, storedCredential: null, builtin: true, loginMethods: ["oauth"], ...extra });
	test("subscription sign-ins on PI SDK, keys on API, endpoints on neither", () => {
		const list = [p("b", { storedCredential: "oauth", accountEmail: "me@x.com" }), p("a", { storedCredential: "oauth" }), p("c", { storedCredential: "api_key" }), p("d", {}), p("e", { loginMethods: ["api_key"] }), p("own", { builtin: false, storedCredential: "api_key" })];
		const { signedIn, available } = oauthAccounts(list);
		expect(signedIn.map((x) => x.id)).toEqual(["a", "b"]);
		expect(available.map((x) => x.id)).toEqual(["c", "d"]);
		expect(keyAccounts(list).map((x) => x.id)).toEqual(["c"]);
	});
});

describe("offlineTab", () => {
	test("a server section gives way to info while offline and comes back once online", () => {
		const off = offlineTab({ tab: "models", parked: null, online: false });
		expect(off).toEqual({ tab: "info", parked: "models" });
		expect(offlineTab({ ...off, online: false })).toEqual(off);
		expect(offlineTab({ ...off, online: true })).toEqual({ tab: "models", parked: null });
	});
	test("a section picked meanwhile wins; common sections and info are left alone", () => {
		expect(offlineTab({ tab: "general", parked: "models", online: true })).toEqual({ tab: "general", parked: null });
		expect(offlineTab({ tab: "general", parked: null, online: false })).toEqual({ tab: "general", parked: null });
		expect(offlineTab({ tab: "info", parked: null, online: false })).toEqual({ tab: "info", parked: null });
		expect(offlineTab({ tab: "info", parked: null, online: true })).toEqual({ tab: "info", parked: null });
	});
});


test("search result arrows wrap and recover when a result disappears", () => {
	const hits = find("기본 모델");
	expect(hits.length).toBeGreaterThan(1);
	expect(nextSearchHit(hits, hits[0]!.key, -1)).toBe(hits.at(-1));
	expect(nextSearchHit(hits, hits.at(-1)!.key, 1)).toBe(hits[0]);
	expect(nextSearchHit(hits, "removed", 1)).toBe(hits[0]);
	expect(nextSearchHit([], "removed", -1)).toBeUndefined();
});

test("device transfer opens the matching backup format without a server", () => {
	expect(find("clipboard", false).find(h => h.title === "기기 설정 이전")?.target).toEqual({ tab: "backup", sub: "transfer" });
});

test("connection management uses the selected provider and its stored credential", () => {
	const providers = [
		{ id: "oauth", builtin: true, storedCredential: "oauth" },
		{ id: "key", builtin: true, storedCredential: "api_key" },
	] as const;
	expect(modelConnectionTab("acp-codex", providers)).toBe("acp:codex");
	expect(modelConnectionTab("acp", providers)).toBe("acp");
	expect(modelConnectionTab("oauth", providers)).toBe("pisdk");
	expect(modelConnectionTab("key", providers)).toBe("api");
	expect(modelConnectionTab(undefined, providers)).toBe("api");
});


test("the legacy device heading finds direct rows, not a phantom parent", () => {
	for (const query of ["내 설정", "이 기기"]) {
		const hits = find(query, false);
		expect(hits.map(h => h.key)).not.toContain("tab:general");
		expect(hits.filter(h => h.key.startsWith("sub:general:")).map(h => h.target.sub)).toEqual(["display", "input", "notifications", "advanced"]);
	}
});

test("device settings do not advertise a built-in sync server", () => {
	for (const query of ["공유 서버", "기기 설정 동기화", "sync server", "sync preferences"]) {
		expect(find(query).some(hit => hit.target.tab === "general")).toBe(false);
	}
});

test("visible settings titles outrank matches in descriptions", () => {
	expect(find("한도 알림")[0]?.title).toBe("잔량 부족 알림");
	const hits = find("알림", true);
	expect(hits[0]?.key).toBe("sub:general:notifications");
	expect(hits.findIndex(h => h.title === "알림음")).toBeLessThan(hits.findIndex(h => h.key === "tab:sessions"));
});

test("search and deep links select the same device section", () => {
	for (const [query, section] of [["zoom", "display"], ["terminal", "input"], ["알림음", "notifications"], ["안전 모드", "advanced"], ["업데이트 알림", "advanced"]] as const) {
		const hit = find(query, false).find(h => h.key.startsWith("item:"));
		expect(hit?.target).toEqual({ tab: "general", sub: section });
		expect(resolveSettingsTab(section)).toEqual(hit!.target);
	}
	for (const q of ["새 대화 기본 연결", "retention", "알림", "화면"]) {
		const keys = find(q).map(h => h.key);
		expect(new Set(keys).size).toBe(keys.length);
	}
});
