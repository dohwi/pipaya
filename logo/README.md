# pipaya logo

## 공개 브랜드 / Public brand

- [Stable 펠트 마크 / Stable felt mark](felt/stable-mark.png): 초록 잎과 노란 열매가 있는 투명 PNG. 공개 문서·프로필에는 이 마크나 원본을 축소한 이미지를 사용한다.
- [Stable 펠트 타일 / Stable felt tile](felt/stable-tile.png): 크림 바탕이 필요한 곳에 사용하는 정사각형 원본. 주황 잎의 Canary는 프리릴리스 전용이다.
- [영문](../README.md)·[한국어](../README.ko.md) README의 라이트·다크 배너는 기존 SVG URL을 유지한다. `python3 logo/build_banners.py` (Pillow)로 배너에 축소한 마크를 삽입한다. GitHub에서 외부 파일 없이 렌더링되며, `--check`로 배너가 최신인지 확인할 수 있다.
- [공식 문서 사이트](https://pipaya.dohwi.com/en)는 별도 저장소에서 같은 Stable 원본의 문서용 이미지를 사용한다.

## 벡터와 이전 시안

pi agent + papaya. 파파야 나무 줄기가 얼굴이고, 잎 5장과 열매 2개가 달려 있다. 128 그리드의 평면 기하 도형이다.

```
logo/
├─ index.html   미리보기 (표정 8종 · 깜빡임 · 다크/라이트 · 앱 아이콘 타일)
├─ build.py     svg/ 생성기 (기하의 기준)
├─ build_wordmark.py  앱 워드마크 윤곽선 생성기 (JetBrains Mono 600 → client/src/lib/wordmark-path.ts)
└─ svg/
   ├─ pipaya.svg · pipaya-light.svg          투톤 (다크/라이트 배경용)
   ├─ pipaya-mono.svg                        단색, currentColor
   ├─ pipaya-animated.svg · -mono-animated   눈 깜빡임 (3초, 0.8s/1.9s 두 번)
   ├─ app-icon.svg                           1024×1024 앱 아이콘 마스터
   └─ faces/<표정>.svg · <표정>-mono.svg     표정 8종
```

표정: block · slit · pixel · happy · focus · curious · wink · sleepy
(표정 시안용이다. 앱에서는 눈 없는 `PipayaMark`를 쓰며 `client/src/lib/faces.ts`는 삭제했다. `at` 오프셋 없이 눈 영역 중심을 항상 줄기 중심에 맞춘다.)

## 다시 만들기

```
python3 logo/build.py
```

기하를 바꿀 땐 `build.py`와 `index.html` 두 곳을 같이 고친다.

## 미리보기

```
cd logo && python3 -m http.server 4747 --bind 0.0.0.0
```

## 앱 적용 상태 (정사각 크라운 마크)

- 마크 기하의 기준은 `build_mark.py`. 양쪽 잎을 수평 아래로 늘어뜨려 크라운을 1:1에 가깝게 만들고 열매를 키웠다.
- 출시용 양모 펠트 원본은 `felt/{stable,canary}-{tile,mark}.png`다. Stable은 초록 잎·노란 열매, Canary는 주황 잎·노란 열매다. 둘 다 크림 타일, 갈색 줄기, 링 없는 열매를 사용한다.
- `color` 로고(사이드바·레일·온보딩·빈 화면 마크), 웹 파비콘·Apple Touch·웹 알림은 빌드의 `VITE_PIPAYA_CHANNEL`로 `client/public/brand/{stable,canary}/`에서 선택한다. 기능 아이콘·워드마크는 기존 단색 SVG를 유지한다. 현재 웹 매니페스트나 서비스 워커는 없다.
- Windows 앱·바로가기·작업표시줄은 같은 PE 아이콘 그룹을 사용한다. `icon.ico`는 투명 여백을 덧붙이지 않고 마스터에서 직접 만든 16/20/22/24/32/40/48/64/128/256px 프레임이다. NSIS 설치/제거 EXE용 `installer.ico`는 별도 DIB 프레임이며, 릴리스에서 앱과 설치 EXE 리소스를 실제로 읽어 검사한다.
- `icon.icns`는 Apple 템플릿대로 1024px 캔버스 안 824px 연속 곡률 타일(반지름 185.4)을 완전 불투명으로 채운다. 펠트 마스터는 alpha가 약 251이라 그대로 쓰면 macOS 26이 회색 판에 가둔다. Linux는 투명 PNG를, iOS·Apple Touch는 시스템 마스킹용 불투명 캔버스를 사용한다. `release-config.ts`와 `prepare-android.ts`가 채널별 네이티브 세트를 고른다. 현재 공개 릴리스 타깃은 Windows·macOS·Android다.
- Android adaptive 전경은 투명 마크를 66dp 안전 원 안에 배치한다. 레거시·원형 런처와 시스템 시작 화면은 런처 아이콘을 사용한다. 상태 표시줄 알림 아이콘은 투명 마크의 알파에서 만든 단색 실루엣이다.
- 트레이(메뉴 막대) 아이콘 `src-tauri/icons/tray/`도 같은 실루엣이며 두 채널이 함께 쓴다. Windows는 16/20/24/32px, macOS는 44px(22pt @2x) 한 장이고, 색은 앱이 상태에 따라 칠한다(`src-tauri/src/tray.rs`).

### 다시 만들기

```
python3 client/scripts/make-icons.py        # Pillow + client의 Bun 의존성 필요. stable/canary를 인자로 주면 한 채널만 생성
python3 client/scripts/check-icon-assets.py  # 크기·투명도·원본 일치·adaptive 안전 영역 검증
python3 logo/build_mark.py                   # SVG 문서/기존 단색 참조용. 펠트 원본은 덮어쓰지 않음
```

`build.py`(표정 시안), `build_papaya.py`, `build_small.py`는 이전 시안 생성기 (`svg/papaya/`, `svg/small/`, `papaya.html`, `small.html`).

## 앱 안의 로고

앱은 마크와 워드마크를 확장이 바꿀 수 없게 그린다(`client/src/lib/pipaya-logo.ts`). 워드마크는 폰트가 아니라 윤곽선이라, 폰트나 글자 간격을 바꾸면 `python3 logo/build_wordmark.py`로 다시 만든다.
