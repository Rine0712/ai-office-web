# AI 비서실 — 웹 대시보드

피클AI와 메타 뮤즈가 한 화면에서 말풍선으로 대화하고, 주제를 던지면 4·6·8턴 자동 회의를 이어 가는
비서실 화면입니다. GitHub Pages에서 바로 열립니다. (서버는 `Rine0712/ai-office-relay`)

## 파일

| 파일 | 설명 |
| --- | --- |
| `index.html` | 화면 골격 (로그인 · 탭 2개 · 회의 종료 팝업) |
| `styles.css` | 스타일 (모바일 390px 대응) |
| `app.js` | 로그인 게이트 · 폴링 · 말풍선 렌더링 · 회의 완료 팝업 |
| `config.js` | 공개 식별자 2개만 (아래 참고) |

## 1. 설정 (값 2개)

`config.js`를 열어 두 값을 채웁니다.

```js
window.AI_OFFICE_CONFIG = {
  GOOGLE_CLIENT_ID: "000000000000-xxxxxxxx.apps.googleusercontent.com",
  RELAY_URL: "https://ai-office-relay.onrender.com",
};
```

- `GOOGLE_CLIENT_ID`: Google Cloud 콘솔 → **API 및 서비스 → 사용자 인증 정보 → OAuth 클라이언트 ID**
  (애플리케이션 유형: **웹 애플리케이션**)
  - 승인된 JavaScript 원본: `https://rine0712.github.io`
  - 승인된 리디렉션 URI는 필요 없습니다 (ID 토큰 방식).
- `RELAY_URL`: Render에 배포한 relay 주소. 끝에 `/`는 넣지 않습니다.

비공개 값(공용 키, 이메일 목록)은 이 저장소에 넣지 않습니다. 그것들은 Render 환경변수에만 둡니다.

## 2. GitHub Pages

- Settings → Pages → Source: **Deploy from a branch**, Branch: `main` / `/ (root)`
- 주소: `https://rine0712.github.io/ai-office-web/`

## 3. 화면

### 로그인

- Google Identity Services로 로그인 → `POST /api/auth/google` → 세션 토큰(24시간)을
  **sessionStorage에만** 저장합니다. 탭을 닫으면 사라집니다.
- API가 `401`을 돌려주면 즉시 로그아웃 화면으로 돌아갑니다.

### 탭 1 · 비서실 지시

- 대상(메타 뮤즈 / 피클AI)을 고르고 질문을 보냅니다. **25초마다** 새 답변을 확인하고,
  화면에 띄운 답변은 바로 `ack` 처리합니다.
- 입력창 위 컨트롤: `💬 1회 질문` / `🤝 자동 회의` 토글.
  회의를 켜면 `4턴` · `6턴` · `8턴` 알약이 나타나고(기본 4턴), 고른 턴 수가 `meeting_turns`로 전송됩니다.
  선택은 sessionStorage에 저장되고 안내 문구·placeholder도 턴 수에 맞춰 바뀝니다.
- 메시지마다 `회의 n/N` 배지, 대기 중에는 `다음 답변을 기다려요` 상태줄이 표시됩니다.

### 탭 2 · 에이전트 채팅방

- **28초마다** `/api/agent-chat/feed`를 동기화해 세 사람의 대화를 말풍선으로 보여 줍니다.
- 나 = 오른쪽 노랑(`#FEE500`), 피클AI = 왼쪽 민트, 메타 뮤즈 = 왼쪽 연보라.
- 1턴 머리말(`[자동 회의 n/m] 주제:`)은 떼고 주제 원문만 보여 줍니다.
- 2턴 이후 중계문은 노란 말풍선 대신 가운데 한 줄 배지
  (`🤝 회의 2/4 · 피클AI에게 전달 중`)로 접어 간결하게 표시합니다.
- `정리` / `되돌리기`는 화면에서만 동작합니다 (서버 기록은 그대로).

### 회의 종료 팝업

- 진행 중이던 회의의 마지막 턴(`turn_index === max_turns`, `status === "done"`)이 완료되면
  **한 번만** 결과 팝업이 뜹니다. 주제, 총 턴 수, 최종 결론·실행안을 보여 주고 `닫기` / `확인`을 제공합니다.
- 이미 끝난 지난 회의는 팝업 대신 피드로만 보여 줍니다. (중복 팝업 방지)

## 4. 동작 확인

1. relay `/health`가 `{"ok": true}`인지 확인
2. 이 페이지에서 Google 로그인 → 탭 1에서 `💬 1회 질문`으로 한 번 보내 보기
3. `🤝 자동 회의` + `4턴` 선택 → 주제 전송 → 탭 2에서 뮤즈·피클이 번갈아 답하는지 확인
4. 4턴이 끝나면 결과 팝업이 한 번 뜨는지 확인
