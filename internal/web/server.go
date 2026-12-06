package web

import (
	"context"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io/fs"
	"log"
	"net/http"
	"net/url"
	"strings"
	"sync"

	"github.com/coder/websocket"
	"rex-web/internal/rex"
	"rex-web/internal/web/static"
)

const cookieName = "rexweb-token"

type Config struct {
	RexSocket    string
	Token        string
	AllowedHosts []string
	ClientLabel  string
}

type Server struct {
	cfg     Config
	staticH http.Handler
}

func NewServer(cfg Config) *Server {
	sub, err := fs.Sub(static.FS, ".")
	if err != nil {
		panic(err)
	}
	return &Server{
		cfg:     cfg,
		staticH: http.FileServer(http.FS(sub)),
	}
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/login", s.handleLogin)
	mux.HandleFunc("/ws", s.handleWS)
	mux.HandleFunc("/", s.handleStatic)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Content-Security-Policy",
			"default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss:; img-src 'self' data:; font-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'")
		mux.ServeHTTP(w, r)
	})
}

func (s *Server) tokenMatch(got string) bool {
	if s.cfg.Token == "" {
		return true
	}
	return len(got) == len(s.cfg.Token) && subtle.ConstantTimeCompare([]byte(got), []byte(s.cfg.Token)) == 1
}

func (s *Server) isAuthed(r *http.Request) bool {
	if s.cfg.Token == "" {
		return true
	}
	if c, err := r.Cookie(cookieName); err == nil && s.tokenMatch(c.Value) {
		return true
	}
	if h := r.Header.Get("X-RexWeb-Token"); s.tokenMatch(h) {
		return true
	}
	return false
}

func (s *Server) setTokenCookie(w http.ResponseWriter, r *http.Request) {
	http.SetCookie(w, &http.Cookie{
		Name:     cookieName,
		Value:    s.cfg.Token,
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteStrictMode,
		Secure:   r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https"),
	})
}

func (s *Server) originAllowed(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	if origin == "" {
		return true
	}
	u, err := url.Parse(origin)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return false
	}
	reqHost := r.Host
	if strings.EqualFold(u.Host, reqHost) {
		return true
	}
	for _, ah := range s.cfg.AllowedHosts {
		if strings.EqualFold(u.Host, ah) || strings.EqualFold(u.Hostname(), ah) {
			return true
		}
	}
	return false
}

func extractToken(raw string) string {
	t := strings.TrimSpace(raw)
	if u, err := url.Parse(t); err == nil && u.RawQuery != "" {
		if q := u.Query().Get("token"); q != "" {
			return strings.TrimSpace(q)
		}
	}
	if idx := strings.Index(t, "token="); idx >= 0 {
		t = t[idx+len("token="):]
		if amp := strings.IndexByte(t, '&'); amp >= 0 {
			t = t[:amp]
		}
		return strings.TrimSpace(t)
	}
	return t
}

func (s *Server) handleLogin(w http.ResponseWriter, r *http.Request) {
	errMsg := ""
	if r.Method == http.MethodPost {
		if !s.originAllowed(r) {
			log.Printf("login rejected: origin=%q host=%q", r.Header.Get("Origin"), r.Host)
			http.Error(w, "forbidden origin", http.StatusForbidden)
			return
		}
		if err := r.ParseForm(); err == nil && s.tokenMatch(extractToken(r.FormValue("token"))) {
			s.setTokenCookie(w, r)
			http.Redirect(w, r, "/", http.StatusSeeOther)
			return
		}
		log.Printf("login failed: invalid token from %s", r.RemoteAddr)
		errMsg = `<p style="margin:0;color:#f87171;font-size:13px">토큰이 올바르지 않습니다.</p>`
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusUnauthorized)
	} else {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
	}
	fmt.Fprintf(w, `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>rex-web login</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0d1016;color:#e6edf3;font-family:system-ui,sans-serif}form{width:min(360px,90vw);background:#161b22;border:1px solid #30363d;border-radius:12px;padding:24px;display:grid;gap:12px}h1{margin:0;font-size:18px}input{padding:10px 12px;border-radius:8px;border:1px solid #30363d;background:#0d1117;color:#e6edf3;font-size:14px}button{padding:10px;border:0;border-radius:8px;background:#2f81f7;color:#fff;font-weight:600;cursor:pointer}</style></head><body><form method="post" action="/login"><h1>rex-web 인증</h1>%s<input name="token" type="password" placeholder="토큰 또는 접속 URL 붙여넣기" autofocus required><button type="submit">접속</button></form></body></html>`, errMsg)
}

func (s *Server) handleStatic(w http.ResponseWriter, r *http.Request) {
	if q := r.URL.Query().Get("token"); q != "" && s.tokenMatch(q) {
		s.setTokenCookie(w, r)
		http.Redirect(w, r, r.URL.Path, http.StatusSeeOther)
		return
	}
	if !s.isAuthed(r) {
		http.Redirect(w, r, "/login", http.StatusSeeOther)
		return
	}
	if strings.HasSuffix(r.URL.Path, ".wasm") {
		w.Header().Set("Content-Type", "application/wasm")
	}
	s.staticH.ServeHTTP(w, r)
}

type wsInMsg struct {
	T         string          `json:"t"`
	ID        string          `json:"id,omitempty"`
	Method    string          `json:"method,omitempty"`
	Payload   json.RawMessage `json:"payload,omitempty"`
	SessionID string          `json:"session_id,omitempty"`
	BlockID   string          `json:"block_id,omitempty"`
	Data      string          `json:"data,omitempty"`
}

func (s *Server) handleWS(w http.ResponseWriter, r *http.Request) {
	if !s.isAuthed(r) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	if !s.originAllowed(r) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}

	wsConn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		InsecureSkipVerify: true,
	})
	if err != nil {
		return
	}
	wsConn.SetReadLimit(4 * 1024 * 1024)
	defer wsConn.Close(websocket.StatusNormalClosure, "bye")

	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()

	label := strings.TrimSpace(r.URL.Query().Get("label"))
	if label == "" {
		label = s.cfg.ClientLabel
	}
	if label == "" {
		label = "browser"
	}

	rexClient, err := rex.Connect(ctx, s.cfg.RexSocket, label)
	if err != nil {
		log.Printf("rex connect failed: %v", err)
		b, _ := json.Marshal(map[string]any{"t": "error", "message": err.Error()})
		_ = wsConn.Write(ctx, websocket.MessageText, b)
		return
	}
	defer rexClient.Close()

	var writeMu sync.Mutex
	sendJSON := func(v any) {
		b, err := json.Marshal(v)
		if err != nil {
			return
		}
		writeMu.Lock()
		_ = wsConn.Write(ctx, websocket.MessageText, b)
		writeMu.Unlock()
	}

	sendJSON(map[string]any{
		"t":         "ready",
		"client_id": rexClient.ClientID,
		"revision":  rexClient.Revision,
		"label":     label,
	})

	var streamsMu sync.Mutex
	streams := make(map[string]*rex.Stream)
	closeStream := func(blockID string) {
		streamsMu.Lock()
		st := streams[blockID]
		delete(streams, blockID)
		streamsMu.Unlock()
		if st != nil {
			st.Close()
		}
	}
	defer func() {
		streamsMu.Lock()
		for id, st := range streams {
			st.Close()
			delete(streams, id)
		}
		streamsMu.Unlock()
	}()

	type writeReq struct {
		sessionID string
		blockID   string
		data      string
	}
	writeCh := make(chan writeReq, 512)
	go func() {
		for {
			select {
			case wr := <-writeCh:
				_, err := rexClient.BlockMethod(ctx, wr.sessionID, wr.blockID, "write", map[string]any{
					"data": wr.data,
				})
				if err != nil {
					sendJSON(map[string]any{"t": "write_err", "block_id": wr.blockID, "error": err.Error()})
				}
			case <-ctx.Done():
				return
			}
		}
	}()

	go func() {
		for {
			select {
			case ev := <-rexClient.Events():
				if ev.Dropped {
					sendJSON(map[string]any{"t": "events_dropped", "seq": ev.Seq})
				} else {
					sendJSON(map[string]any{"t": "event", "event": ev.Raw})
				}
			case <-rexClient.Done():
				sendJSON(map[string]any{"t": "rex_disconnected"})
				cancel()
				return
			case <-ctx.Done():
				return
			}
		}
	}()

	for {
		msgType, data, err := wsConn.Read(ctx)
		if err != nil {
			return
		}
		if msgType != websocket.MessageText {
			continue
		}
		var msg wsInMsg
		if err := json.Unmarshal(data, &msg); err != nil {
			continue
		}

		switch msg.T {
		case "rpc":
			go func(m wsInMsg) {
				var payload any
				if len(m.Payload) > 0 && string(m.Payload) != "null" {
					payload = m.Payload
				}
				res, err := rexClient.Call(ctx, m.Method, payload)
				if err != nil {
					sendJSON(map[string]any{"t": "rpc_res", "id": m.ID, "error": err.Error()})
					return
				}
				sendJSON(map[string]any{"t": "rpc_res", "id": m.ID, "payload": res})
			}(msg)

		case "write":
			select {
			case writeCh <- writeReq{sessionID: msg.SessionID, blockID: msg.BlockID, data: msg.Data}:
			default:
			}

		case "open_stream":
			go func(m wsInMsg) {
				closeStream(m.BlockID)
				if snapRaw, err := rexClient.BlockMethod(ctx, m.SessionID, m.BlockID, "format", map[string]any{
					"format": "vt",
				}); err == nil {
					var fmtRes struct {
						Content string `json:"content"`
						Text    string `json:"text"`
					}
					if json.Unmarshal(snapRaw, &fmtRes) == nil {
						snap := fmtRes.Content
						if snap == "" {
							snap = fmtRes.Text
						}
						snap = strings.TrimRight(snap, "\r\n")
						if snap != "" {
							sendJSON(map[string]any{
								"t":        "stream_data",
								"block_id": m.BlockID,
								"data":     base64.StdEncoding.EncodeToString([]byte(snap)),
								"snapshot": true,
							})
						}
					}
				}
				st, err := rexClient.OpenTerminalStream(ctx, m.SessionID, m.BlockID, rex.StreamCallbacks{
					OnPlain: func(b []byte) {
						sendJSON(map[string]any{
							"t":        "stream_data",
							"block_id": m.BlockID,
							"data":     base64.StdEncoding.EncodeToString(b),
						})
					},
					OnRex1: func(raw []byte) {
						sendJSON(map[string]any{
							"t":        "stream_rex1",
							"block_id": m.BlockID,
							"msg":      json.RawMessage(raw),
						})
					},
					OnEnd: func(reason string) {
						sendJSON(map[string]any{
							"t":        "stream_end",
							"block_id": m.BlockID,
							"reason":   reason,
						})
					},
				})
				if err != nil {
					sendJSON(map[string]any{"t": "stream_err", "block_id": m.BlockID, "error": err.Error()})
					return
				}
				streamsMu.Lock()
				if prev := streams[m.BlockID]; prev != nil {
					prev.Close()
				}
				streams[m.BlockID] = st
				streamsMu.Unlock()
			}(msg)

		case "close_stream":
			closeStream(msg.BlockID)
		}
	}
}
