# 도구 로고 파일 · Tool icons

서버가 읽는 위치에 정사각형 PNG를 두면 목록(40px)과 대화의 도구 호출(16px)에 같은 그림이 표시됩니다. 권장 크기는 128×128, 최대 512×512·64 KiB입니다. PNG가 없거나 잘못됐으면 목록에서는 이름에 어울리는 기본 아이콘(없으면 첫 글자)을, 대화에서는 종류별 선 아이콘을 씁니다. 서브에이전트는 모델 로고가 먼저입니다. MCP 서버·스킬·서브에이전트는 상세 화면의 아이콘을 눌러 기본 아이콘, 글자·이모지, 이미지로 바꿀 수 있습니다. 고른 결과는 아래 위치에 PNG로 저장되고, 자동을 고르면 그 파일을 지웁니다. 내장 스킬은 바꿀 수 없습니다. 에이전트는 `server_settings`의 `icons`로 기본 아이콘이나 이미지를 고르고, 사이드바는 `sidebar set_icon`을 씁니다. 예전 기기별 선택값은 읽거나 삭제하지 않습니다.

| 대상 / Source | 경로 / PNG path |
| --- | --- |
| 사이드바 폴더·프로젝트 / Sidebar folder or project | `<folder>/.agents/icon.png` (Git 저장소는 메인 체크아웃 / main checkout of a repository) |
| 서브에이전트 / Role | `.agents/subagents/review/icon.png` next to `SUBAGENT.md` (project or home); legacy `review.md` uses `review.png` |
| 스킬 / Skill | `icon.png` next to `SKILL.md` |
| 서버 확장 / Server extension | `icon.png` in the extension root, or `notes.png` next to a standalone `notes.ts` |
| MCP | `<dataDir>/icons/mcp/<server-name>.png` (one per server) |
| 내장 도구 / Built-in tool | `<dataDir>/icons/tools/<tool-name>.png`, e.g. `bash.png` |
| 클라이언트 확장 / Client extension | `<dataDir>/icons/client/<id>.png`, otherwise its server companion's icon |

`<dataDir>`는 해당 서버의 데이터 폴더입니다(기본 `~/.pipaya`, 카나리 등 별도 설치는 다를 수 있음). `<dataDir>/icons` 아래의 변경은 자동으로 반영됩니다. 다른 위치의 파일은 서버 확장에서 `pi.ui?.invalidateIcons?.()`를 호출해 갱신할 수 있습니다. 자동 감시가 지원되지 않으면 목록을 새로고침하세요. 역할 이름이 같으면 현재 프로젝트에서 실제로 선택된 역할을 따릅니다. 다른 폴더로 옮기거나 이름을 바꿀 때 파일도 함께 옮기세요. 기존 대화도 현재 파일을 사용합니다. 여러 도구의 묶음은 요약 아이콘을 유지하고, 펼치면 각각의 로고가 보입니다.

사이드바 폴더 아이콘은 앱이나 `sidebar` 도구로 고른 아이콘 → `.agents/icon.png` → 저장소에서 찾은 로고 → 이름 첫 글자 순으로 표시합니다. 이 파일만 10 MB까지 받고 서버가 128px로 줄입니다. 직접 묶은 프로젝트는 자기 폴더가 없어 파일을 쓰지 않습니다.

In the app, open an MCP server, skill or subagent role and click its icon to choose a built-in shape, a letter or emoji, or a picture. The choice is saved as the PNG in the table; "Auto" removes that file. Built-in skills cannot be changed. Agents choose a built-in shape or a picture with `server_settings` → `icons`, and with `sidebar set_icon` for the sidebar. Without a file, lists show a shape that fits the name (else its first letter; a role shows its model logo first) and chats keep the line glyph. The built-in shapes come from [Lucide](../client/public/licenses/lucide.txt).

You can also place a PNG in the server-side location above. Changes under `<dataDir>/icons` refresh connected clients automatically. A server extension can call `pi.ui?.invalidateIcons?.()` after changing files elsewhere. Reload the list if the platform cannot watch a directory. The catalog is limited to 2 MiB of image bytes per workspace. Missing or invalid images and older servers fall back to standard glyphs. No external image fetches. Mixed tool groups keep their summary glyph; individual calls and single-tool summaries use the applicable image.

A sidebar folder shows the icon chosen in the app or with the `sidebar` tool, then `.agents/icon.png`, then a logo found in the repository, then the first letter of its name. Only this file may be up to 10 MB; the server shrinks it to 128px. Hand-made projects have no folder of their own, so they do not use a file.
