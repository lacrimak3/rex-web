# rex-web

Rex 서버에 연결해 브라우저에서 세션·탭·분할 패인을 제어하는 순수 Go 단일 바이너리 웹 클라이언트입니다.

## 주요 기능

- **1:1 네이티브 Rex 클라이언트**: 브라우저 접속 1개마다 독립된 Rex `app` 클라이언트로 연결되어 멀티 기기 소유권(`own_block`), 리사이즈, `rex client ls` 표시가 그대로 동작합니다.
- **Ghostty WASM 터미널**: `@wterm/dom`과 `@wterm/ghostty`(`ghostty-vt.wasm`)를 바이너리에 내장(`//go:embed`)해 외부 CDN 없이 동작합니다.
- **세션·탭·분할 패인 UI**:
  - 세션 생성·이름 변경·삭제
  - 탭(윈도우) 생성·더블클릭 이름 변경·닫기, 열린 포트(`:PORT`) 표시
  - 좌/우·상/하 분할 패인 렌더링, 경계 드래그 리사이즈, 패인 줌·닫기
  - 에이전트 `program_status`(OSC 7501) 상태 표시(`working`, `blocked`, `done`, `error`) 및 브라우저 알림
  - 읽기 전용(관찰) 모드 토글
- **보안**: 기본 `127.0.0.1` 루프백 바인드, 토큰 인증(`HttpOnly; SameSite=Strict` 쿠키), `Origin` 검증, CSP 헤더 적용, 외부 네트워크 통신 없음.

## 빌드 및 실행

```sh
CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o ~/.local/bin/rex-web .
rex-web
```

실행 시 출력되는 `http://127.0.0.1:7696/?token=<토큰>` 주소로 접속하거나, `/login` 화면에 토큰을 붙여넣어 인증합니다.

### 고정 토큰으로 실행

```sh
mkdir -p -m 700 ~/.config/rex-web
openssl rand -hex 24 > ~/.config/rex-web/token
chmod 600 ~/.config/rex-web/token

rex-web --listen 127.0.0.1:7696 --token-file ~/.config/rex-web/token
```

### 주요 옵션

| 옵션 | 기본값 | 설명 |
|---|---|---|
| `--listen` | `127.0.0.1:7696` | HTTP 리슨 주소 (외부 접속 허용 시 `0.0.0.0:7696`) |
| `--rex-socket` | 자동 탐지 | Rex 서버 Unix 소켓 경로 |
| `--token` | 랜덤 생성 | 인증 토큰 직접 지정 |
| `--token-file` | 없음 | 인증 토큰 파일 경로 |
| `--allow-host` | 없음 | 리버스 프록시/Tailscale 등 추가 허용 `Origin` 호스트(쉼표 구분) |
| `--base-path` | 없음 (`/`) | 리버스 프록시 서브패스 접두사 (예: `/rex`). 라우팅·리다이렉트·쿠키 `Path`·정적 에셋·WS 경로에 적용 |
| `--client-label` | `web-<hostname>` | `rex client ls`에 표시될 클라이언트 라벨 |

## 단축키

- `Alt+1..9`: 탭 전환
- `Alt+T`: 새 탭 열기
- `Alt+D`: 오른쪽으로 패인 분할
- `Alt+Shift+D`: 아래로 패인 분할
- `Alt+Z`: 포커스 패인 줌 / 복원
- `Alt+W`: 포커스 패인 닫기

## 테스트

```sh
go test ./...
```
