# Contributing

[English](#english) · [한국어](#한국어)

## English

### Opening an issue

Use **English or Korean**. For setup and usage questions, try the [docs](https://pipaya.app/en/w/overview) or [Discord](https://discord.gg/rn3uEghsjh). For suspected vulnerabilities, [report privately](SECURITY.md), not on Discord or in an issue.

1. [Search open and closed issues](https://github.com/dohwi/pipaya/issues?q=is%3Aissue). If the same problem is open, add new evidence there. If it returned after a fix, link the old issue and note the affected version.
2. [Choose a form](https://github.com/dohwi/pipaya/issues/new/choose). Cover one topic per issue. Name the context and the symptom or goal, e.g. **Android: draft disappears after switching sessions**.
   - **Bug:** Include the version, environment, shortest steps, expected result and actual result. If it happens intermittently, say how often.
   - **Feature:** Describe the task, what gets in the way and an example of success. Mention any workaround you tried.
   - **Documentation:** Link the page and section, then point out what is missing, unclear or incorrect.
3. Review the **public** post and attachments. Remove tokens, API keys, pairing codes and QR images, personal details and private conversations. Share only the relevant log lines, never a database or full configuration.

### Before opening a PR

- **Security issue?** [Report privately](SECURITY.md). Never post a public issue, PR or reproduction. Remove credentials, pairing codes and private data from all examples, logs and screenshots.
- Search [issues](https://github.com/dohwi/pipaya/issues) and [open PRs](https://github.com/dohwi/pipaya/pulls) first. Small fixes and docs can go straight to a PR. For a new feature, dependency, public API or breaking change, discuss the problem, proposed behavior and alternatives in an issue before coding. Explain why an extension would not suffice.
- Keep one independently testable, reversible change per PR. Leave unrelated formatting, lockfile churn, generated builds and release bumps out. Review every line, including AI-generated code; submit only work you have the right to contribute.
- If people will notice the change, add a [release note](docs/canary.md#release-notes) in the same PR. Prepend an entry to `client/release-notes.json` with a permanent, unique `id` and a short `ko` and `en` line on what changes for the user. Write both languages as you open the PR, not from commit titles, and keep the older entries.

[Support](SUPPORT.md) · [Code of conduct](CODE_OF_CONDUCT.md) · [How decisions are made](GOVERNANCE.md)

### From fork to PR

1. Fork `dohwi/pipaya`, then follow [Setup](#setup). Use a fresh branch per change, e.g. `fix/<topic>` or `docs/<topic>`.
2. Run the [checks](#checks) below. For a bug, give minimal reproduction steps and add a regression test that fails before the fix and passes after it. For new behavior, cover the normal path and a failure or boundary case. Explain if automation is impractical and provide repeatable manual steps.
3. Push your branch to your fork and open a PR **into `dohwi/pipaya:dev`**, not `main`. Link the issue if any, describe the observable change and risks, and report actual results, including skipped or failing checks. For incompatible changes include migration and rollback steps.
4. Address review comments on the same branch. Maintainers squash after CI passes; the PR title becomes the commit subject. `dev` feeds Canary; promotion to `main` is a separate [maintainer workflow](docs/canary.md#branch-flow).

### Commits and PR titles

English, Conventional Commits: `type(scope): subject` · `fix(client): restore focus after closing a dialog`

- type: `feat`, `fix`, `refactor`, `perf`, `test`, `docs`, `chore`, `ci`
- imperative, lowercase start, no trailing period, at most 72 characters
- breaking change: `feat(scope)!: subject` or a `BREAKING CHANGE:` footer

### Setup

From the parent directory, replace `YOUR-USER` with your GitHub username. Commands use a POSIX shell. Install [mise](https://mise.jdx.dev/) first; review `mise.toml` before trusting it.

```sh
git clone https://github.com/YOUR-USER/pipaya.git
cd pipaya
git remote add upstream https://github.com/dohwi/pipaya.git
git fetch upstream dev
git switch --no-track -c fix/my-change upstream/dev
mise install
(cd server && bun install --frozen-lockfile)
(cd client && bun install --frozen-lockfile)
```

Run these in **separate terminals**, each starting at the repository root. Use a disposable data directory, not a live server database. See [server configuration](server/README.md#runtime-configuration).

```sh
# Terminal 1: server (8787)
(cd server && PIPAYA_DATA_DIR="$PWD/../tmp/dev-data" bun run dev)
# Terminal 2: web client (1420)
(cd client && bun run dev)
```

### Checks

Run from the repository root. For docs alone, check the rendered pages, links, images and both languages. For code, run the affected suites below; run both for shared types or protocol changes. [CI](.github/workflows/ci.yml) also covers platform builds and dependency audits.

```sh
(cd server && bun run typecheck && bun run lint -- --error-on-warnings && bun run test)
(cd client && bun run check --fail-on-warnings && bun run test && bun run build)
python3 scripts/ui-lint.py
bun scripts/check-versions.ts
```

- **UI / integration:** after the client build, install `playwright==1.63.0` in a Python virtual environment, run `playwright install chromium`, then `python3 scripts/e2e-smoke.py`. Failures leave artifacts in `tmp/e2e/`. For visible changes include before/after screenshots at desktop and phone widths; check both themes and languages.
- **Performance:** compare work counts and timings with identical inputs and environment. Add a regression test.
- **Dependencies:** explain why existing packages are insufficient, commit the corresponding lockfile and run the affected audit from [CI](.github/workflows/ci.yml).

### Architecture: small core, open extensions

pipaya follows a **microkernel (plugin) architecture**: the server and client are a small, general core, and features for a particular purpose live in extensions. Do not add a feature to the core for one particular extension.

- **Use existing extension points first.** If hooks, tools, routes, `pi.api`, panels or the client SDK are enough, leave the core alone.
- **Open for extension, closed for modification (OCP).** If an extension point is missing, add a small, general one that at least two different extensions could use.
- **Separate mechanism from policy.** The core provides the mechanism: capabilities, validation, permissions and cleanup. The extension sets the policy: behavior, wording, look and defaults.
- **Depend in one direction.** Extensions depend on the core's public API; the core knows no particular extension. Do not branch on an extension id or add routes, settings, events or components for one extension, even under a neutral name.
- **Test and document the contract.** Test a new API with a made-up extension and describe it in `server/builtin-skills/pipaya-*-extensions`.

The automated tests mostly catch extension names. Reviewers decide whether an API is really general.

### Korean and English

Every text a person reads ships in both. In the app, write `t("한국어 원문")` and add the English to
`client/src/lib/locales/en.ts`; the client tests fail on a missing entry or Korean outside `t()`. Extensions carry
their own `descriptions` and `translations`. The full rules: [docs/i18n.md](docs/i18n.md).

### Developer documents

Start with [docs/architecture.md](docs/architecture.md): how a message travels through the app and where to make a change. Then, by area: [database](docs/database.md), [agent CLIs](docs/acp-internals.md), [subagents](docs/delegate.md), [desktop app](docs/desktop.md), [canary](docs/canary.md), [design system](docs/design-system.md), [languages](docs/i18n.md).

Update the affected document in the same pull request as the code. Describe structure, rules and reasons; leave out what the code already says, such as full lists of routes or fields.

### Releases (maintainers only)

Stable updates follow version bumps on `main` (`latest`). Canary uses opt-in builds from `dev` (`canary`). Both are rolling releases, not per-version tags. [CI and recovery](docs/canary.md#release-gates-and-recovery).

1. Branch `chore/release-X.Y.Z`, run `bun scripts/bump-version.ts X.Y.Z`, commit `chore(release): vX.Y.Z`.
2. Merge it to `main`. The *Client release* workflow (triggered by the `tauri.conf.json` change) builds every platform and updates the `latest` release.

Every release raises the version by exactly 0.0.1, regardless of the change type. PATCH only runs 0–9 and rolls over into MINOR (`0.4.8` → `0.4.9` → `0.5.0`).
Group work with a GitHub milestone named after the version, not with a long-lived version branch.

## 한국어

### 이슈 등록 방법

**한국어와 영어** 모두 가능합니다. 설치·사용 질문은 [문서](https://pipaya.app/ko/w/overview)나 [Discord](https://discord.gg/rn3uEghsjh)를 이용하세요. 취약점이 의심되면 Discord나 이슈에 올리지 말고 [비공개로 제보](SECURITY.md#한국어)하세요.

1. [닫힌 이슈까지 검색](https://github.com/dohwi/pipaya/issues?q=is%3Aissue)하세요. 같은 이슈가 열려 있다면 새로 확인한 내용을 댓글로 남기세요. 수정된 문제가 다시 발생했다면 이전 이슈 링크와 재발한 버전을 적어 주세요.
2. [양식을 선택](https://github.com/dohwi/pipaya/issues/new/choose)하고 이슈 하나에 한 주제만 담으세요. 제목에는 상황과 증상 또는 목표를 적어 주세요. 예: **Android에서 세션을 전환하면 작성 중인 메시지가 사라짐**.
   - **버그:** 버전, 사용 환경, 최소 재현 절차, 기대한 결과와 실제 결과를 적으세요. 가끔 발생하면 빈도도 알려 주세요.
   - **기능 제안:** 하려는 작업과 불편한 점, 해결됐다고 볼 수 있는 예시를 적으세요. 시도한 우회 방법이 있다면 함께 알려 주세요.
   - **문서:** 페이지 링크와 해당 단락을 짚고, 빠졌거나 이해하기 어렵거나 잘못된 내용을 알려 주세요.
3. 본문과 첨부 파일은 **공개됩니다**. 토큰, API 키, 페어링 코드와 QR 이미지, 개인정보, 비공개 대화는 지우세요. 로그는 필요한 부분만 발췌하고 DB나 설정 파일 전체는 올리지 마세요.

### PR을 열기 전에

- **보안 문제는 [비공개로 제보](SECURITY.md#한국어)하세요.** 이슈, PR, 재현 코드를 공개하지 마세요. 예시, 로그, 스크린샷에서는 인증 정보와 페어링 코드, 개인 데이터를 지우세요.
- [이슈](https://github.com/dohwi/pipaya/issues)와 [진행 중인 PR](https://github.com/dohwi/pipaya/pulls)을 먼저 검색하세요. 작은 수정과 문서 개선은 바로 PR을 열어도 됩니다. 새 기능·의존성·공개 API를 추가하거나 호환성을 깨는 경우에는 구현 전에 이슈에서 문제와 기대 동작, 대안을 논의하고 확장으로 해결하기 어려운 이유를 설명하세요.
- PR 하나에는 독립적으로 테스트하고 되돌릴 수 있는 변경 하나만 담으세요. 무관한 포맷 변경과 잠금 파일 변경, 빌드 결과물, 릴리스 버전 변경은 제외합니다. AI가 작성한 코드도 직접 검토하고 기여할 권리가 있는 내용만 제출하세요.
- 사용자가 알아차릴 변경이라면 같은 PR에 [릴리스 노트](docs/canary.md#release-notes)를 더하세요. `client/release-notes.json` 맨 앞에 영구적인 고유 `id`와 사용자에게 달라지는 점을 적은 짧은 `ko`·`en` 문장을 넣습니다. 커밋 제목을 옮겨 적지 말고 PR을 열 때 두 언어를 함께 쓰며, 이전 항목은 그대로 둡니다.

[문의](SUPPORT.md) · [행동 강령](CODE_OF_CONDUCT.md#한국어) · [운영 원칙](GOVERNANCE.md#한국어)

### 포크부터 PR까지

1. `dohwi/pipaya`를 포크하고 [설치 명령](#setup)의 `YOUR-USER`를 GitHub 사용자명으로 바꾸세요. POSIX 셸과 [mise](https://mise.jdx.dev/)를 사용하며, `mise.toml`을 확인한 뒤 신뢰하세요. 변경마다 `fix/<주제>`, `docs/<주제>`처럼 새 브랜치를 만드세요.
2. 저장소 루트에서 터미널 두 개를 열고 [실행 예시](#setup)대로 서버와 웹 클라이언트를 따로 실행하세요. 운영 DB 대신 별도 [개발 데이터 경로](server/README.ko.md#runtime-configuration)를 사용하세요.
3. [검증](#검증)을 마친 뒤 포크에 브랜치를 푸시하고 **`main`이 아닌 `dohwi/pipaya:dev`** 로 PR을 여세요. 관련 이슈가 있으면 연결하고, 달라지는 동작과 위험, 실제 검증 결과, 실패하거나 생략한 항목을 적으세요. 호환성이 깨지면 이전 방법과 되돌리는 방법도 적으세요.
4. 리뷰 의견은 같은 브랜치에 반영하세요. CI 통과 후 관리자가 squash 병합하므로 PR 제목이 커밋 제목이 됩니다. `dev`에서 카나리를 빌드하고 `main` 승격은 [별도 절차](docs/canary.md#branch-flow)를 따릅니다.

### 커밋과 PR 제목

영어, Conventional Commits: `type(scope): subject` · `fix(client): restore focus after closing a dialog`

- type: `feat`, `fix`, `refactor`, `perf`, `test`, `docs`, `chore`, `ci`
- 명령형, 소문자로 시작, 마침표 없음, 72자 이내
- 호환을 깨는 변경: `feat(scope)!: subject` 또는 `BREAKING CHANGE:` 푸터

### 검증

저장소 루트에서 [검증 명령](#checks)을 실행하세요. 문서만 바꿨다면 한·영 렌더링, 링크와 이미지를 확인하세요. 코드는 영향받는 영역을, 공통 타입이나 프로토콜 변경은 서버와 클라이언트를 모두 검사하세요. 플랫폼별 빌드와 의존성 검사도 [CI](.github/workflows/ci.yml)에서 실행합니다.

- **버그:** 최소 재현 절차와 수정 전 실패하고 수정 후 통과하는 회귀 테스트를 추가하세요. 새 동작은 정상 경로와 실패 또는 경계 조건을 검사하세요. 자동화가 어렵다면 이유와 반복 가능한 수동 검증 절차를 적으세요.
- **UI·통합:** 클라이언트 빌드 후 Python 가상 환경에 `playwright==1.63.0`을 설치하고 `playwright install chromium`, `python3 scripts/e2e-smoke.py`를 실행하세요. 실패 기록은 `tmp/e2e/`에 남습니다. 화면 변경은 데스크톱·휴대폰 너비의 전후 스크린샷을 첨부하고 두 테마와 두 언어를 확인하세요.
- **성능:** 같은 입력과 환경에서 작업 횟수와 소요 시간을 전후 비교하고 회귀 테스트를 추가하세요.
- **의존성:** 기존 패키지로 부족한 이유를 설명하고 해당 잠금 파일을 함께 커밋한 뒤 [CI](.github/workflows/ci.yml)의 해당 의존성 검사를 실행하세요.

### 아키텍처: 작은 코어, 자유로운 확장

pipaya는 **마이크로커널(플러그인) 아키텍처**를 따릅니다. 서버와 클라이언트는 작고 범용적인 코어로 유지하고, 특정 목적의 기능은 확장에서 구현합니다. 특정 확장 하나를 위한 기능은 코어에 넣지 않습니다.

- **기존 확장 지점(extension point)을 먼저 씁니다.** 훅, 도구, 라우트, `pi.api`, 패널, 클라이언트 SDK로 충분하면 코어는 건드리지 않습니다.
- **확장에는 열려 있고 수정에는 닫혀 있게 합니다(개방-폐쇄 원칙, OCP).** 확장 지점이 부족하면 서로 다른 확장 두 개 이상이 쓸 수 있는 작고 범용적인 것을 추가합니다.
- **메커니즘과 정책을 분리합니다.** 코어는 메커니즘(기능 제공, 검증, 권한, 정리)을 맡고, 정책(동작 방식, 문구, 모양, 기본값)은 확장이 정합니다.
- **의존성은 한 방향으로만 둡니다.** 확장은 코어의 공개 API에 의존하지만, 코어는 특정 확장을 알지 못합니다. 확장 ID로 분기하거나 전용 라우트, 설정, 이벤트, 컴포넌트를 만들지 않습니다. 이름만 바꾼 전용 기능도 마찬가지입니다.
- **API 계약을 테스트하고 문서화합니다.** 새 API는 가상의 확장으로 테스트하고 `server/builtin-skills/pipaya-*-extensions`에 설명을 남깁니다.

자동 테스트는 주로 확장 이름을 잡아냅니다. 실제로 범용적인지는 리뷰에서 판단합니다.

### 한국어와 영어

사람이 읽는 문구는 모두 두 언어로 냅니다. 앱에서는 `t("한국어 원문")`으로 쓰고 영어를
`client/src/lib/locales/en.ts`에 넣습니다. 번역이 빠지거나 `t()` 밖에 한국어가 있으면 클라이언트 테스트가 실패합니다.
확장은 자체 `descriptions`와 `translations`를 담습니다. 전체 규칙: [docs/i18n.md](docs/i18n.md).

### 개발 문서

[docs/architecture.md](docs/architecture.md)부터 읽으세요. 메시지가 앱을 거치는 흐름과 수정할 위치를 설명합니다. 영역별 문서: [데이터베이스](docs/database.md), [에이전트 CLI](docs/acp-internals.md), [서브에이전트](docs/delegate.md), [데스크톱 앱](docs/desktop.md), [카나리](docs/canary.md), [디자인 시스템](docs/design-system.md), [언어](docs/i18n.md).

코드를 바꾸면 같은 풀 리퀘스트에서 관련 문서도 고칩니다. 구조, 규칙, 이유를 적고 전체 라우트나 필드 목록처럼 코드에 이미 있는 내용은 옮기지 않습니다.

### 릴리스 (관리자 전용)

Stable은 `main` 버전 변경 시 `latest`로, Canary는 `dev`에서 수동 빌드 시 `canary`로 배포합니다. 둘 다 롤링 릴리스이며 버전별 태그를 만들지 않습니다. [CI와 복구 절차](docs/canary.md#release-gates-and-recovery)를 확인하세요.

1. `chore/release-X.Y.Z` 브랜치에서 `bun scripts/bump-version.ts X.Y.Z`를 실행하고 `chore(release): vX.Y.Z`로 커밋합니다.
2. `main`에 병합합니다. `tauri.conf.json` 변경으로 *Client release* 워크플로가 실행되어 모든 플랫폼을 빌드하고 `latest` 릴리스를 갱신합니다.

버전은 `0.MINOR.PATCH`(1.0 전)를 쓰지만, 릴리스마다 올리는 폭은 변경 종류와 상관없이 항상 0.0.1입니다. PATCH는 0–9만 사용합니다(`0.4.8` → `0.4.9` → `0.5.0`).
작업 묶음은 오래 가는 버전 브랜치 대신 버전 이름의 GitHub 마일스톤으로 관리합니다.
