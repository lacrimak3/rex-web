# Development instructions

This workspace develops `rex-web`, a pure-Go single-binary web client for Rex with embedded Ghostty WASM (`wterm`).

- Build: `CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o ~/.local/bin/rex-web .`
- Test: `go test ./...`
- Base path: `--base-path` (default `""`, e.g. `/rex`) scopes routing, redirects, cookie `Path`, and `<meta name="rex-base">`. In `internal/web/static/app.js`, never hardcode root-relative `/...` URLs or concatenate a raw base string; always build URLs via `appPath()`.

## CTM

이 프로젝트의 핵심 문서와 맥락은 CTM(`rex-web`)에 있다.
- **세션 시작 필수**: 첫 요청이 무엇이든 응답하거나 조사하기 전에 `ctm start --scope rex-web`를 먼저 실행하고 출력된 안내를 따른다.
