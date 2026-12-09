# Development instructions

This workspace develops `rex-web`, a pure-Go single-binary web client for Rex with embedded Ghostty WASM (`wterm`).

- Build: `CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o ~/.local/bin/rex-web .`
- Test: `go test ./...`
- Base path: `--base-path` (default `""`, e.g. `/rex`) scopes routing, redirects, cookie `Path`, and `<meta name="rex-base">`. In `internal/web/static/app.js`, never hardcode root-relative `/...` URLs or concatenate a raw base string; always build URLs via `appPath()`.
