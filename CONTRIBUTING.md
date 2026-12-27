# Contributing

**English** · [한국어](#한국어)

## English

### Workflow

- One branch per change: `feat/<topic>`, `fix/<topic>`, `chore/<topic>`. Branch from `dev` and open a pull request against `dev`.
- `dev` is the integration branch and the source of canary builds. After use on canary it is promoted to `main`, which is always releasable. Only urgent fixes go straight to `main`, and are merged back into `dev`. Details: [docs/canary.md](docs/canary.md#branch-flow).
- Merge small changes often; merging a change does **not** publish anything.
- Squash-merge, so the PR title becomes the commit message.

### Commits and PR titles

English, Conventional Commits: `type(scope): subject`

- type: `feat`, `fix`, `refactor`, `perf`, `test`, `docs`, `chore`, `ci`
- imperative, lowercase start, no trailing period, at most 72 characters
- breaking change: `feat(scope)!: subject` or a `BREAKING CHANGE:` footer

### Checks

```sh
cd server && bun run typecheck && bun run lint -- --error-on-warnings && bun run test
cd client && bun run check --fail-on-warnings && bun run test && bun run build
```

Screen smoke test (real browser, starts and removes its own server): `pip install playwright==1.63.0 && playwright install chromium`, then `python3 scripts/e2e-smoke.py --build`. On failure it leaves screenshots and a console log in `tmp/e2e/`.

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

### Releases

Stable updates follow version bumps on `main` (`latest`). Canary uses opt-in builds from `dev` (`canary`). Both are rolling releases, not per-version tags. [CI and recovery](docs/canary.md#release-gates-and-recovery).

1. Branch `chore/release-X.Y.Z`, run `bun scripts/bump-version.ts X.Y.Z`, commit `chore(release): vX.Y.Z`.
2. Merge it to `main`. The *Client release* workflow (triggered by the `tauri.conf.json` change) builds every platform and updates the `latest` release.

Every release raises the version by exactly 0.0.1, regardless of the change type. PATCH only runs 0–9 and rolls over into MINOR (`0.4.8` → `0.4.9` → `0.5.0`).
Group work with a GitHub milestone named after the version, not with a long-lived version branch.

## 한국어

### 작업 방식

- 변경마다 브랜치 하나: `feat/<주제>`, `fix/<주제>`, `chore/<주제>`. `dev`에서 분기하고 `dev`를 대상으로 풀 리퀘스트를 엽니다.
- `dev`는 통합 브랜치이며 카나리 빌드에 쓰입니다. 카나리에서 써 본 뒤 `main`으로 승격하고, `main`은 언제든 릴리스할 수 있는 상태로 유지합니다. 긴급 수정만 `main`에 바로 넣고 `dev`에 역병합합니다. 자세한 내용: [docs/canary.md](docs/canary.md#branch-flow).
- 작은 변경을 자주 병합하세요. 변경을 병합하는 것만으로는 아무것도 배포되지 **않습니다**.
- Squash 병합을 하므로 PR 제목이 그대로 커밋 메시지가 됩니다.

### 커밋과 PR 제목

영어, Conventional Commits: `type(scope): subject`

- type: `feat`, `fix`, `refactor`, `perf`, `test`, `docs`, `chore`, `ci`
- 명령형, 소문자로 시작, 마침표 없음, 72자 이내
- 호환을 깨는 변경: `feat(scope)!: subject` 또는 `BREAKING CHANGE:` 푸터

### 검증

```sh
cd server && bun run typecheck && bun run lint -- --error-on-warnings && bun run test
cd client && bun run check --fail-on-warnings && bun run test && bun run build
```

화면 스모크 테스트(실제 브라우저, 서버를 스스로 띄우고 지움): `pip install playwright==1.63.0 && playwright install chromium` 후 `python3 scripts/e2e-smoke.py --build`. 실패하면 `tmp/e2e/`에 스크린샷과 콘솔 로그가 남습니다.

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

### 릴리스

Stable은 `main` 버전 변경 시 `latest`로, Canary는 `dev`에서 수동 빌드 시 `canary`로 배포합니다. 둘 다 롤링 릴리스이며 버전별 태그를 만들지 않습니다. [CI와 복구 절차](docs/canary.md#release-gates-and-recovery)를 확인하세요.

1. `chore/release-X.Y.Z` 브랜치에서 `bun scripts/bump-version.ts X.Y.Z`를 실행하고 `chore(release): vX.Y.Z`로 커밋합니다.
2. `main`에 병합합니다. `tauri.conf.json` 변경으로 *Client release* 워크플로가 실행되어 모든 플랫폼을 빌드하고 `latest` 릴리스를 갱신합니다.

버전은 `0.MINOR.PATCH`(1.0 전)를 쓰지만, 릴리스마다 올리는 폭은 변경 종류와 상관없이 항상 0.0.1입니다(`feat`가 있어도 minor를 올리지 않습니다).
작업 묶음은 오래 가는 버전 브랜치 대신 버전 이름의 GitHub 마일스톤으로 관리합니다.
