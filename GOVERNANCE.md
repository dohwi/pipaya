# Maintainer guide · 운영 원칙

[English](#english) · [한국어](#한국어) · [Support / 문의](SUPPORT.md) · [Conduct / 행동 강령](CODE_OF_CONDUCT.md)

## English

[@dohwi](https://github.com/dohwi) makes the final decisions on scope, merges and releases. Anyone can propose changes or review a PR. For contentious decisions, summarize alternatives, trade-offs and the reason in the issue or PR. Keep security and conduct reports private. A label, reaction or milestone is not a delivery promise.

### Triage

1. Route suspected vulnerabilities to [private reporting](SECURITY.md). If secrets are exposed, avoid quoting them, restrict exposure and ask the owner to revoke and replace them immediately. Redaction alone is not enough.
2. Prioritize data loss, widespread outages and regressions over enhancements. Classify by `bug`, `enhancement` or `documentation`; add `accessibility` where relevant. Use `question` to flag the specific information needed to proceed.
3. Link duplicates to the canonical issue before closing. Explain `wontfix` with the scope decision or alternative. Do not close solely for inactivity. Reconsider when new evidence changes the diagnosis.
4. Use `help wanted` for scoped work that is ready to take and `good first issue` only with a starting point and a verification step. Contributors can comment before starting to avoid overlapping work. Use version milestones for planned batches.

### Review and release

- Follow [Contributing](CONTRIBUTING.md). `CODEOWNERS` requests review from the owner on others’ PRs. It is not an approval requirement. For owner-authored changes, record verification and risks in the PR; seek independent review for security, permissions, data migrations and release infrastructure.
- Inspect the final diff and CI results, including dependency updates. Do not run untrusted PR code with secrets. Resolve blocking comments before squash-merging into `dev`. Investigate failed checks before retrying; do not bypass them. A passing check alone is not acceptance.
- Enable Dependabot alerts and keep secret scanning, push protection and private vulnerability reporting on. Verify [branch gates and recovery](docs/canary.md#release-gates-and-recovery) against live settings before promotion. Do not require checks that the target workflow cannot emit or block the ordinary merge-back to `dev`.
- Follow [branch flow](docs/canary.md#branch-flow). A `dev` merge is not a stable release. Promote only on request; merge `main` back into `dev` after promotion or a direct stable fix. For a regression, link the affected change and use a tested revert or fix PR, never rewrite shared history.

## 한국어

[@dohwi](https://github.com/dohwi)가 프로젝트 범위, 병합, 릴리스를 최종 결정합니다. 누구나 변경을 제안하거나 PR을 리뷰할 수 있습니다. 이견이 있으면 대안과 장단점, 결정 이유를 이슈나 PR에 남깁니다. 보안·행동 강령 신고는 비공개로 처리합니다. 라벨, 반응 수, 마일스톤은 출시 약속이 아닙니다.

### 이슈 분류

1. 취약점이 의심되면 [비공개 제보](SECURITY.md#한국어)로 안내합니다. 인증 정보가 노출됐다면 인용하지 말고 노출을 제한한 뒤 소유자에게 즉시 폐기·재발급을 요청합니다. 가리는 것만으로는 부족합니다.
2. 기능 개선보다 데이터 손실, 광범위한 장애, 회귀를 우선합니다. `bug`, `enhancement`, `documentation`으로 분류하고 접근성 문제에는 `accessibility`를 추가합니다. 정보가 부족하면 `question`을 붙이고 필요한 내용을 구체적으로 묻습니다.
3. 중복은 대표 이슈를 연결한 뒤 닫습니다. `wontfix`는 범위에서 제외한 이유나 대안을 설명합니다. 오래됐다는 이유만으로 닫지 않으며, 판단을 바꿀 근거가 생기면 다시 검토합니다.
4. 바로 맡을 수 있게 범위가 정해지면 `help wanted`, 시작 위치와 검증 방법까지 안내할 수 있으면 `good first issue`를 붙입니다. 중복 작업을 피하려면 시작 전에 댓글로 알리세요. 계획한 작업은 버전별 마일스톤으로 묶습니다.

### 리뷰와 릴리스

- [기여 안내](CONTRIBUTING.md#한국어)를 따릅니다. `CODEOWNERS`는 다른 사람의 PR에 소유자 리뷰를 요청하며 승인을 강제하지 않습니다. 소유자가 직접 작성한 PR에도 검증 결과와 위험을 남기고 보안·권한·데이터 마이그레이션·릴리스 인프라 변경은 독립 리뷰를 요청합니다.
- 의존성 업데이트도 최종 변경 내용과 CI 결과를 확인합니다. 신뢰하지 않는 PR 코드를 비밀 값에 접근할 수 있는 환경에서 실행하지 않습니다. 병합을 막는 지적을 해결하고 `dev`에 스쿼시 병합합니다. 실패 원인을 확인한 뒤 재시도하고 검사를 우회하지 않습니다. CI 통과만으로 병합을 결정하지 않습니다.
- Dependabot 알림, 비밀 값 검사, 푸시 보호, 비공개 취약점 제보를 켜 둡니다. 승격 전 [브랜치 검사와 복구 절차](docs/canary.md#release-gates-and-recovery)를 실제 설정과 대조합니다. 대상 워크플로가 생성하지 못하는 검사를 강제하거나 `dev`로 일반 역병합하는 경로를 막지 않습니다.
- [브랜치 흐름](docs/canary.md#branch-flow)을 따릅니다. `dev` 병합은 정식 배포가 아닙니다. 요청이 있을 때만 승격하고 승격이나 정식판 직접 수정 후에는 `main`을 `dev`로 역병합합니다. 회귀가 발생하면 원인 변경을 연결하고 검증한 되돌리기 또는 수정 PR로 처리합니다. 공유 이력은 다시 쓰지 않습니다.
