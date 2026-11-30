# Security Policy

**English** · [한국어](#한국어)

## English

### Reporting a vulnerability

Please **do not open a public issue** for a security problem.
Report it privately through GitHub: **Security → Report a vulnerability** on this repository
(<https://github.com/dohwi/pipaya/security/advisories/new>).

Include the affected version or commit, steps to reproduce, and the impact you observed.

### Supported versions

Only the latest commit on `main` and the newest stable release (`latest`) receive fixes.

### Threat model

- The bearer token is an **administrator credential**. Anyone holding it can run commands as the server user through the agent tools. Expose the server only on a private network (for example Tailscale) or behind HTTPS; it listens on loopback unless `PIPAYA_HOST` says otherwise. Wrong tokens are throttled per address (20 different ones a minute), which slows guessing but does not replace a strong token.
- Pairing a phone by QR gives that phone **its own token** (stored only as a hash), not the administrator token. A paired device cannot pair other devices, manage tokens, install/remove server extensions or modify/delete their settings (declared non-secret schema fields remain readable with `secret` fields masked; schemaless server-extension settings are hidden), reconfigure MCP servers via the HTTP API, or update the server, and the administrator can revoke one device at a time (Settings → Devices), which also closes its open connections; a device that has not connected for 90 days (`PIPAYA_DEVICE_TOKEN_IDLE_DAYS`) is revoked by itself. That is a limit on the API, **not on the machine**: a paired device can still run the agent's tools (including `bash` and, unless switched off in Settings → Tools, `mcp`) and open terminals as the server user, so it can read whatever that user can, the administrator token file included. Pair only devices you would hand the server to.
- The `bash` tool and the other tools run without asking and are **not sandboxed**. File tools and file previews are not confined to the working directory either: any path the server user can reach is reachable. The `mcp` tool can also add, change, or remove MCP servers on the server (you can switch it off in Settings → Tools). Run the server in the Docker sandbox (`compose.yaml`) or under a dedicated user if the model or its inputs are not fully trusted. The container limits the damage but is not a complete boundary: it can still reach the network and fully controls its mounted workspace. `PIPAYA_RESTRICT_WORKSPACE=1` keeps the folder picker, session folders and terminals inside `PIPAYA_WORKSPACE`, but it is a convenience, not a boundary: the agent's tools still reach every path the server user can.
- Updates: the desktop app verifies a signature on what it downloads. The server's self-update follows the `latest` tag, and only installs a commit that lies on the protected `main` branch, so moving the tag alone cannot ship other code. That rests on GitHub and on the branch protection of this repository; it is not a signature, and a compromise of `main` itself is not covered.
- Model API keys are stored **unencrypted** in `pipaya.db`. Protect the data directory (`~/.pipaya`, mode `0700`) and its backups.
- Model connection URLs and voice transcription/realtime endpoints are fetched by the server, including private-network addresses. Stored API keys are pinned to the origin they were saved with so changing an endpoint's origin or probing another origin will not forward an existing key. Register only endpoints you trust.
- Client extensions run in an isolated Worker without network access and communicate through permission-checked messages; an extension that you approve for a permission can use that permission. `server-api` is a high-risk capability: because it can create and message sessions (which run un-sandboxed agent tools), treat it as full user access. As defense in depth, Worker calls via `server-api` carry `X-Pipaya-Extension` (and are also filtered client-side) to block direct access to token/device management, provider/voice credentials, arbitrary file/workspace endpoints, terminals, command-guard/question approvals, stream tickets, MCP configuration, and other extensions' settings or packages.
- An extension's own requests (`network`) reach public addresses only; this machine, the LAN and the tailnet need the separate `network-local` permission, redirects are checked hop by hop (stripping authorization headers across origins), and `http`/`http-write` bind `httpToken` to the user-entered `httpOrigin` (with no hidden or default `httpOrigin`). Only the URL is checked, so a public name that resolves to a private address is not caught.
- Server extensions run trusted code in the server process (`pi.api.request` runs as admin by default for background tasks; `registerMethod` and `ui.onEvent` receive `caller` and can pass `{ as: caller }` to delegate caller permissions).
- The installed client extensions and their on/off states are shared through the server, but a device never starts an extension until the user switched it on **on that device**. Once approved on a given server, Worker-only extensions resume automatically across updates for any already-approved permissions (including `server-api`) without re-approval (which also allows a server with write access to replace or downgrade them within those permissions). Extensions with `ui-components` or `ui-style` — as well as server extension own-page UIs (`own-ui`) — run inside the app (where `ui-components` and `own-ui` can read its data, server tokens included) and require re-approval on every update unless you opt into the device-local auto-keep setting: approve them only from authors you trust.
- The API is plain HTTP. On a network you do not fully control, bind the server to a private interface only (for example `PIPAYA_HOST=<tailscale IP>`) or put it behind HTTPS.

## 한국어

### 취약점 제보

보안 문제는 **공개 이슈로 올리지 마세요.**
이 저장소의 **Security → Report a vulnerability**
(<https://github.com/dohwi/pipaya/security/advisories/new>)로 비공개 제보해 주세요.

영향받는 버전 또는 커밋, 재현 절차, 확인한 영향을 함께 적어 주세요.

### 지원 범위

`main`의 최신 커밋과 최신 정식 릴리스(`latest`)만 수정 대상입니다.

### 위협 모델

- Bearer 토큰은 **관리자 자격 증명**입니다. 토큰을 가진 사람은 에이전트 도구를 통해 서버 사용자 권한으로 명령을 실행할 수 있습니다. 사설 네트워크(예: Tailscale) 또는 HTTPS 뒤에서만 노출하세요. `PIPAYA_HOST`를 지정하지 않으면 루프백에서만 수신합니다. 잘못된 토큰은 주소별로 제한되지만(1분에 서로 다른 20개) 추측을 늦출 뿐 강한 토큰을 대신하지는 않습니다.
- QR로 연결한 휴대폰은 관리자 토큰이 아닌 **기기 전용 토큰**(해시만 저장)을 받습니다. 연결된 기기는 다른 기기 연결, 토큰 관리, 서버 확장 설치·삭제 및 서버 확장 설정 변경·삭제(선언된 스키마의 공개 필드는 `secret`이 마스킹된 읽기 전용으로 조회 가능하며, 스키마 없는 서버 확장 설정은 노출되지 않음), HTTP API를 통한 MCP 서버 설정 변경, 서버 업데이트를 할 수 없고, 관리자는 기기별로 접속을 취소할 수 있으며(설정 → 기기) 그 기기의 열린 연결도 함께 끊깁니다. 90일 동안 접속하지 않은 기기(`PIPAYA_DEVICE_TOKEN_IDLE_DAYS`)는 자동으로 취소됩니다. 다만 이것은 API에 대한 제한이지 **컴퓨터에 대한 제한이 아닙니다**. 연결된 기기도 서버 사용자 권한으로 에이전트 도구(`bash`와 설정 → 도구에서 끄지 않은 경우 `mcp` 포함)를 실행하고 터미널을 열 수 있으므로, 관리자 토큰 파일을 포함해 그 사용자가 읽을 수 있는 것은 모두 읽을 수 있습니다. 서버를 맡겨도 되는 기기만 연결하세요.
- `bash` 도구를 비롯한 모든 도구는 묻지 않고 실행되며 **샌드박스되지 않습니다**. 파일 도구와 파일 미리보기도 작업 폴더 안으로 제한되지 않아, 서버 사용자가 접근할 수 있는 모든 경로에 접근할 수 있습니다. `mcp` 도구로 서버의 MCP 서버를 추가·변경·삭제할 수도 있으며, 원치 않으면 설정 → 도구에서 끌 수 있습니다. 모델이나 입력을 완전히 신뢰할 수 없다면 Docker 샌드박스(`compose.yaml`)나 전용 사용자로 서버를 실행하세요. 컨테이너는 피해 범위를 줄일 뿐 완전한 경계가 아닙니다. 네트워크에는 여전히 접근할 수 있고, 마운트된 작업 폴더는 완전히 제어합니다. `PIPAYA_RESTRICT_WORKSPACE=1`은 폴더 선택기, 세션 작업 폴더, 터미널을 `PIPAYA_WORKSPACE` 안으로 제한하는 편의 기능일 뿐 보안 경계가 아닙니다. 에이전트 도구는 여전히 서버 사용자가 접근할 수 있는 모든 경로에 접근합니다.
- 업데이트: 데스크톱 앱은 내려받은 파일의 서명을 검증합니다. 서버의 자체 업데이트는 `latest` 태그를 따르되, 보호된 `main` 브랜치 위에 있는 커밋만 설치하므로 태그만 옮겨서는 다른 코드를 배포할 수 없습니다. 이는 GitHub와 이 저장소의 브랜치 보호에 기대는 것이며 서명이 아닙니다. `main` 자체가 침해된 경우는 막지 못합니다.
- 모델 API 키는 `pipaya.db`에 **암호화되지 않은 채** 저장됩니다. 데이터 디렉터리(`~/.pipaya`, `0700`)와 백업을 보호하세요.
- 모델 연결 URL과 음성 전사·실시간 엔드포인트는 사설 네트워크 주소를 포함해 서버가 직접 요청합니다. 저장된 API 키는 저장 당시 origin에 묶이므로, 엔드포인트 origin을 바꾸거나 다른 origin을 시험할 때 기존 키가 전송되지 않습니다. 신뢰하는 엔드포인트만 등록하세요.
- 클라이언트 확장은 네트워크가 차단된 격리 Worker에서 실행되고 권한이 검사되는 메시지로만 통신합니다. 사용자가 승인한 권한은 확장이 그대로 사용할 수 있습니다. 특히 `server-api`는 세션을 만들고 메시지를 보내 샌드박스되지 않은 에이전트 도구를 실행할 수 있으므로 사실상 전체 사용자 권한에 해당하는 고위험 권한입니다. 심층 방어로 `server-api` 요청에는 클라이언트 필터와 `X-Pipaya-Extension` 헤더가 적용되어 기기·토큰 관리, 모델·음성 자격증명, 임의 파일·워크스페이스 읽기/쓰기, 터미널, 가드·질문 승인, 스트림 티켓, MCP 설정, 다른 확장 설정·패키지에 대한 직접 호출이 차단됩니다.
- 확장이 직접 보내는 요청(`network`)은 공개 주소에만 닿습니다. 이 컴퓨터, LAN, Tailscale 주소에는 별도의 `network-local` 권한이 필요하고, 리디렉션도 단계마다 검사하며 다른 origin으로 넘어갈 때 인증 헤더를 제거합니다. `http`·`http-write`는 사용자가 직접 입력한 `httpOrigin`에만 `httpToken`을 결합합니다(기본값·조건부 숨김 불가). 다만 URL만 검사하므로, 공개 도메인이 사설 주소로 연결되는 경우까지는 막지 못합니다.
- 서버 확장은 서버 프로세스 안에서 신뢰 코드로 실행됩니다(`pi.api.request`는 백그라운드 작업을 위해 기본 관리자 권한으로 동작하며, `registerMethod`와 `ui.onEvent`는 `caller`를 받아 `{ as: caller }`로 호출자 권한을 위임할 수 있습니다).
- 설치된 클라이언트 확장 목록과 켜짐 상태는 서버를 통해 공유되지만, 각 기기는 **그 기기에서** 사용자가 직접 켠 적이 없는 확장은 자동으로 실행하지 않습니다. 특정 서버에서 한 번 승인한 Worker 전용 확장은 `server-api`를 포함해 이미 승인된 권한 범위 안에서의 업데이트에서 다시 묻지 않고 자동으로 재개됩니다(따라서 쓰기 권한이 있는 서버가 그 권한 범위 안에서 코드를 교체하거나 다운그레이드할 수 있습니다). `ui-components`·`ui-style` 권한 확장과 서버 확장 자체 화면(`own-ui`)은 앱 안에서 실행되며(`ui-components`·`own-ui`는 서버 토큰을 포함한 앱 데이터에 접근 가능), 기기별 자동 유지 설정을 켜지 않는 한 업데이트마다 다시 승인해야 하므로 신뢰하는 개발자의 확장만 승인하세요.
- API는 평문 HTTP입니다. 완전히 통제하지 않는 네트워크에서는 사설 인터페이스에만 바인드하거나(예: `PIPAYA_HOST=<Tailscale IP>`) HTTPS 뒤에 두세요.
