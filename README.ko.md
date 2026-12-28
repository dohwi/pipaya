# pipaya · 내 서버에서 함께 일하는 코딩 에이전트

[English](README.md) · [설치](https://pipaya.app/ko/w/installation) · [빠른 시작](https://pipaya.app/ko/w/quick-start) · [문서](https://pipaya.app/ko/w/overview) · [Discord](https://discord.gg/rn3uEghsjh)

여러 코딩 에이전트를 나란히 띄워 구현과 테스트를 나눠 맡기세요. 코드 변경 사항은 데스크톱이나 휴대폰에서 확인할 수 있습니다.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/team-ko-dark.webp" />
  <img src=".github/assets/team-ko-light.webp" alt="하루가 할인 쿠폰을 추가하고 미나가 중복 할인이 적용되지 않는지 테스트하는 분할 화면" width="100%" />
</picture>

**CLI에서도 pipaya 도구를 쓰세요.** pipaya에서 Antigravity CLI(`agy`)로 대화를 열고 “쿠폰이 두 번 적용되지 않는지 미나에게 테스트를 맡겨 줘”라고 해 보세요. pipaya는 대화별로 MCP를 통해 도구를 제공합니다. `agy`는 [`peer`](https://pipaya.app/ko/w/orchestration)로 미나의 대화에 요청을 보낼 수 있습니다.

**설정도 대화로 바꾸세요.** “지금 쓰는 테마를 확인하고 다크 모드로 바꿔 줘”라고 요청하면 `agy`가 `app_settings`로 기기의 현재 설정을 확인하고 변경합니다.

**서버 간에 스킬과 MCP 설정을 동기화하세요.** 노트북에서 고친 스킬을 데스크톱에서도 쓸 수 있습니다. [Server Sync 확장](https://github.com/dohwi/pipaya-extensions/tree/main/server-sync)을 설치하면 pipaya 서버 간에 스킬과 공용 HTTP(S) MCP 서버 설정을 골라 동기화할 수 있습니다. 인증 정보는 기본적으로 각 서버에 남습니다.

Windows와 macOS 앱에는 서버가 포함되어 있습니다. Android나 웹에서 쓰거나 여러 기기를 한 서버에 연결하려면 [설치 안내](https://pipaya.app/ko/w/installation)를 참고하세요.

**서버를 인터넷에 직접 공개하지 마세요.** 서버 토큰은 관리자 권한을 부여하고, API 키는 암호화 없이 저장되며, 셸 명령은 샌드박스 없이 실행됩니다. [보안 안내 및 비공개 제보](SECURITY.md#한국어)

[기여 안내](CONTRIBUTING.md#한국어) · [릴리스](https://github.com/dohwi/pipaya/releases/latest) · [MIT 라이선스](LICENSE)
