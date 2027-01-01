package web

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io/fs"
	"log"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"rex-web/internal/rex"
	"rex-web/internal/web/static"
)

const cookieName = "rexweb-token"

type Config struct {
	RexSocket    string
	Token        string
	AllowedHosts []string
	BasePath     string
	ClientLabel  string
}

type Server struct {
	cfg       Config
	basePath  string
	indexHTML []byte
	staticH   http.Handler

	clientsMu sync.RWMutex
	clients   map[string]*rex.Client
}

func NormalizeBasePath(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed == "/" {
		return "", nil
	}
	if strings.ContainsAny(trimmed, "?#\\ \t\r\n\"'<>") || strings.Contains(trimmed, "//") {
		return "", errors.New("invalid base path")
	}
	if !strings.HasPrefix(trimmed, "/") {
		trimmed = "/" + trimmed
	}
	trimmed = strings.TrimRight(trimmed, "/")
	for _, seg := range strings.Split(trimmed[1:], "/") {
		if seg == "." || seg == ".." {
			return "", errors.New("invalid base path")
		}
	}
	return trimmed, nil
}

func renderIndexHTML(raw []byte, base string) []byte {
	doc := string(raw)
	escaped := html.EscapeString(base)
	meta := `<meta name="rex-base" content="` + escaped + `">`
	if strings.Contains(doc, "</head>") {
		doc = strings.Replace(doc, "</head>", "  "+meta+"\n</head>", 1)
	}
	replacements := [][2]string{
		{`href="vendor/wterm.css"`, `href="` + escaped + `/vendor/wterm.css"`},
		{`href="app.css"`, `href="` + escaped + `/app.css"`},
		{`src="boot.js"`, `src="` + escaped + `/boot.js"`},
		{`src="vendor/wterm.js"`, `src="` + escaped + `/vendor/wterm.js"`},
		{`src="app.js"`, `src="` + escaped + `/app.js"`},
	}
	for _, pair := range replacements {
		doc = strings.ReplaceAll(doc, pair[0], pair[1])
	}
	return []byte(doc)
}

func NewServer(cfg Config) *Server {
	base, err := NormalizeBasePath(cfg.BasePath)
	if err != nil {
		panic(err)
	}
	sub, err := fs.Sub(static.FS, ".")
	if err != nil {
		panic(err)
	}
	rawIndex, err := fs.ReadFile(sub, "index.html")
	if err != nil {
		panic(err)
	}
	return &Server{
		cfg:       cfg,
		basePath:  base,
		indexHTML: renderIndexHTML(rawIndex, base),
		staticH:   http.FileServer(http.FS(sub)),
		clients:   make(map[string]*rex.Client),
	}
}

func (s *Server) appPath(sub string) string {
	if sub == "" || sub == "/" {
		return s.basePath + "/"
	}
	if !strings.HasPrefix(sub, "/") {
		sub = "/" + sub
	}
	return s.basePath + sub
}

func (s *Server) redirect(w http.ResponseWriter, r *http.Request, sub string, keepQuery bool, code int) {
	target := s.appPath(sub)
	if keepQuery && r.URL.RawQuery != "" {
		target += "?" + r.URL.RawQuery
	}
	http.Redirect(w, r, target, code)
}

func (s *Server) dispatch(w http.ResponseWriter, r *http.Request) {
	relPath := r.URL.Path
	if s.basePath != "" {
		if relPath == s.basePath {
			s.redirect(w, r, "/", true, http.StatusPermanentRedirect)
			return
		}
		trimmed, ok := strings.CutPrefix(relPath, s.basePath+"/")
		if !ok {
			http.NotFound(w, r)
			return
		}
		relPath = "/" + trimmed
	}
	cleaned := path.Clean(relPath)
	if strings.HasSuffix(relPath, "/") && cleaned != "/" {
		cleaned += "/"
	}
	if cleaned != relPath {
		s.redirect(w, r, cleaned, true, http.StatusMovedPermanently)
		return
	}
	r2 := r.Clone(r.Context())
	r2.URL.Path = relPath
	switch relPath {
	case "/login":
		s.handleLogin(w, r2)
	case "/ws":
		s.handleWS(w, r2)
	case "/api/hosts":
		s.handleHosts(w, r2)
	case "/api/upload":
		s.handleUpload(w, r2)
	case "/api/download":
		s.handleDownload(w, r2)
	default:
		s.handleStatic(w, r2)
	}
}

type hostSessionSummary struct {
	SessionID string `json:"session_id"`
	Label     string `json:"label"`
}

type hostInfo struct {
	Label       string               `json:"label"`
	DisplayName string               `json:"display_name"`
	Local       bool                 `json:"local,omitempty"`
	Endpoints   []string             `json:"endpoints,omitempty"`
	Online      bool                 `json:"online"`
	Sessions    []hostSessionSummary `json:"sessions"`
}

func (s *Server) fetchHostSessions(ctx context.Context, endpoints []string) ([]hostSessionSummary, bool) {
	qCtx, cancel := context.WithTimeout(ctx, 2500*time.Millisecond)
	defer cancel()

	label := s.cfg.ClientLabel
	if label == "" {
		label = "rex-web-hosts"
	}
	c, err := rex.ConnectAny(qCtx, endpoints, label)
	if err != nil {
		return nil, false
	}
	defer c.Close()

	raw, err := c.Call(qCtx, "session.list", map[string]any{})
	if err != nil {
		return nil, true
	}
	var resp struct {
		Sessions []hostSessionSummary `json:"sessions"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil {
		return nil, true
	}
	if resp.Sessions == nil {
		return []hostSessionSummary{}, true
	}
	return resp.Sessions, true
}

func (s *Server) listRemoteHosts(ctx context.Context) ([]rex.HostEntry, error) {
	qCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()

	label := s.cfg.ClientLabel
	if label == "" {
		label = "rex-web-hosts"
	}
	c, err := rex.Connect(qCtx, s.cfg.RexSocket, label)
	if err != nil {
		return nil, err
	}
	defer c.Close()
	return c.ListHosts(qCtx)
}

func (s *Server) resolveHostEndpoints(ctx context.Context, hostLabel string) (string, []string, error) {
	h := strings.TrimSpace(hostLabel)
	if h == "" || strings.EqualFold(h, "local") {
		return "local", []string{s.cfg.RexSocket}, nil
	}
	remotes, err := s.listRemoteHosts(ctx)
	if err != nil {
		return "", nil, fmt.Errorf("load rex hosts: %w", err)
	}
	for _, r := range remotes {
		if strings.EqualFold(r.Label, h) {
			if len(r.Endpoints) == 0 {
				return "", nil, fmt.Errorf("host %q has no endpoints", r.Label)
			}
			return r.Label, r.Endpoints, nil
		}
	}
	return "", nil, fmt.Errorf("unknown host %q", h)
}

func (s *Server) handleHosts(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !s.isAuthed(r) {
		writeJSONError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	localName := "local"
	if hn, err := os.Hostname(); err == nil && strings.TrimSpace(hn) != "" {
		localName = strings.TrimSpace(hn)
	}
	out := []hostInfo{{
		Label:       "local",
		DisplayName: localName,
		Local:       true,
		Sessions:    []hostSessionSummary{},
	}}
	remotes, err := s.listRemoteHosts(r.Context())
	if err == nil {
		for _, h := range remotes {
			if strings.TrimSpace(h.Label) == "" || len(h.Endpoints) == 0 {
				continue
			}
			out = append(out, hostInfo{
				Label:       h.Label,
				DisplayName: h.Label,
				Endpoints:   h.Endpoints,
				Sessions:    []hostSessionSummary{},
			})
		}
	} else {
		log.Printf("listRemoteHosts failed: %v", err)
	}

	var wg sync.WaitGroup
	for i := range out {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			eps := out[idx].Endpoints
			if out[idx].Local {
				eps = []string{s.cfg.RexSocket}
			}
			sessions, online := s.fetchHostSessions(r.Context(), eps)
			out[idx].Online = online
			if sessions != nil {
				out[idx].Sessions = sessions
			}
		}(i)
	}
	wg.Wait()

	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(map[string]any{"hosts": out})
}

func (s *Server) acquireRexClient(ctx context.Context, clientID, sessionID, hostLabel string) (*rex.Client, func(), error) {
	if clientID != "" {
		s.clientsMu.RLock()
		c := s.clients[clientID]
		s.clientsMu.RUnlock()
		if c != nil {
			select {
			case <-c.Done():
			default:
				return c, func() {}, nil
			}
		}
	}
	_, endpoints, err := s.resolveHostEndpoints(ctx, hostLabel)
	if err != nil {
		return nil, nil, err
	}
	label := s.cfg.ClientLabel
	if label == "" {
		label = "rex-web-xfer"
	}
	c, err := rex.ConnectAny(ctx, endpoints, label)
	if err != nil {
		return nil, nil, err
	}
	if _, err := c.Call(ctx, "session.attach", map[string]any{"session_id": sessionID}); err != nil {
		c.Close()
		return nil, nil, err
	}
	return c, c.Close, nil
}

func writeJSONError(w http.ResponseWriter, status int, msg string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{"error": msg})
}

func (s *Server) handleUpload(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !s.isAuthed(r) {
		writeJSONError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	if !s.originAllowed(r) {
		writeJSONError(w, http.StatusForbidden, "forbidden origin")
		return
	}

	q := r.URL.Query()
	sessionID := strings.TrimSpace(q.Get("session_id"))
	blockID := strings.TrimSpace(q.Get("block_id"))
	clientID := strings.TrimSpace(q.Get("client_id"))
	hostLabel := strings.TrimSpace(q.Get("host"))
	name := strings.TrimSpace(q.Get("name"))
	if sessionID == "" || blockID == "" || name == "" {
		writeJSONError(w, http.StatusBadRequest, "missing session_id, block_id, or name")
		return
	}

	size := r.ContentLength
	if rawSize := strings.TrimSpace(q.Get("size")); rawSize != "" {
		parsed, err := strconv.ParseInt(rawSize, 10, 64)
		if err != nil || parsed < 0 {
			writeJSONError(w, http.StatusBadRequest, "invalid size")
			return
		}
		size = parsed
	}
	if size < 0 {
		writeJSONError(w, http.StatusBadRequest, "missing content length or size")
		return
	}

	opts := rex.TerminalUploadOptions{
		Name:  name,
		Size:  size,
		Batch: strings.TrimSpace(q.Get("batch")),
	}
	if opts.Batch != "" {
		idx, err1 := strconv.Atoi(q.Get("index"))
		cnt, err2 := strconv.Atoi(q.Get("count"))
		if err1 != nil || err2 != nil || idx < 0 || cnt <= 0 || idx >= cnt {
			writeJSONError(w, http.StatusBadRequest, "invalid batch index/count")
			return
		}
		opts.Index = idx
		opts.Count = cnt
	}

	rexClient, cleanup, err := s.acquireRexClient(r.Context(), clientID, sessionID, hostLabel)
	if err != nil {
		writeJSONError(w, http.StatusBadGateway, err.Error())
		return
	}
	defer cleanup()

	if err := rexClient.UploadTerminalFile(r.Context(), sessionID, blockID, opts, r.Body); err != nil {
		writeJSONError(w, http.StatusBadGateway, err.Error())
		return
	}

	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "name": name, "size": size})
}

func (s *Server) handleDownload(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !s.isAuthed(r) {
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}

	q := r.URL.Query()
	sessionID := strings.TrimSpace(q.Get("session_id"))
	blockID := strings.TrimSpace(q.Get("block_id"))
	clientID := strings.TrimSpace(q.Get("client_id"))
	hostLabel := strings.TrimSpace(q.Get("host"))
	filePath := strings.TrimSpace(q.Get("path"))
	if sessionID == "" || blockID == "" || filePath == "" {
		http.Error(w, "missing session_id, block_id, or path", http.StatusBadRequest)
		return
	}

	rexClient, cleanup, err := s.acquireRexClient(r.Context(), clientID, sessionID, hostLabel)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	defer cleanup()

	info, err := rexClient.BeginTerminalDownload(r.Context(), sessionID, blockID, filePath)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}

	fname := info.Name
	if fname == "" {
		fname = path.Base(filePath)
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": fname}))
	w.Header().Set("Cache-Control", "no-store")

	if err := rexClient.StreamBytesDownload(r.Context(), info.Ticket, w); err != nil {
		log.Printf("download stream %q failed: %v", filePath, err)
	}
}

func (s *Server) Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "same-origin")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Content-Security-Policy",
			"default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss:; img-src 'self' data:; font-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'")
		s.dispatch(w, r)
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
		Path:     s.appPath("/"),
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
			s.redirect(w, r, "/", false, http.StatusSeeOther)
			return
		}
		log.Printf("login failed: invalid token from %s", r.RemoteAddr)
		errMsg = `<p style="margin:0;color:#f87171;font-size:13px">토큰이 올바르지 않습니다.</p>`
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusUnauthorized)
	} else {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
	}
	fmt.Fprintf(w, `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>rex-web login</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0d1016;color:#e6edf3;font-family:system-ui,sans-serif}form{width:min(360px,90vw);background:#161b22;border:1px solid #30363d;border-radius:12px;padding:24px;display:grid;gap:12px}h1{margin:0;font-size:18px}input{padding:10px 12px;border-radius:8px;border:1px solid #30363d;background:#0d1117;color:#e6edf3;font-size:14px}button{padding:10px;border:0;border-radius:8px;background:#2f81f7;color:#fff;font-weight:600;cursor:pointer}</style></head><body><form method="post" action="%s"><h1>rex-web 인증</h1>%s<input name="token" type="password" placeholder="토큰 또는 접속 URL 붙여넣기" autofocus required><button type="submit">접속</button></form></body></html>`, html.EscapeString(s.appPath("/login")), errMsg)
}

func (s *Server) handleStatic(w http.ResponseWriter, r *http.Request) {
	if q := r.URL.Query().Get("token"); q != "" && s.tokenMatch(q) {
		s.setTokenCookie(w, r)
		s.redirect(w, r, r.URL.Path, false, http.StatusSeeOther)
		return
	}
	if !s.isAuthed(r) {
		s.redirect(w, r, "/login", false, http.StatusSeeOther)
		return
	}
	if r.URL.Path == "/index.html" {
		s.redirect(w, r, "/", false, http.StatusMovedPermanently)
		return
	}
	if r.URL.Path == "/" {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		http.ServeContent(w, r, "index.html", time.Time{}, bytes.NewReader(s.indexHTML))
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

	hostParam := strings.TrimSpace(r.URL.Query().Get("host"))
	resolvedHost, endpoints, err := s.resolveHostEndpoints(ctx, hostParam)
	if err != nil {
		log.Printf("rex host resolve failed (host=%q): %v", hostParam, err)
		b, _ := json.Marshal(map[string]any{"t": "error", "message": err.Error()})
		_ = wsConn.Write(ctx, websocket.MessageText, b)
		return
	}

	rexClient, err := rex.ConnectAny(ctx, endpoints, label)
	if err != nil {
		log.Printf("rex connect failed (host=%q): %v", resolvedHost, err)
		b, _ := json.Marshal(map[string]any{"t": "error", "message": err.Error()})
		_ = wsConn.Write(ctx, websocket.MessageText, b)
		return
	}
	s.clientsMu.Lock()
	s.clients[rexClient.ClientID] = rexClient
	s.clientsMu.Unlock()
	defer func() {
		s.clientsMu.Lock()
		delete(s.clients, rexClient.ClientID)
		s.clientsMu.Unlock()
		rexClient.Close()
	}()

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
		"host":      resolvedHost,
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
				st, err := rexClient.OpenTerminalStream(ctx, m.SessionID, m.BlockID, rex.StreamCallbacks{
					OnSnapshot: func(vt []byte, cols, rows uint16) {
						sendJSON(map[string]any{
							"t":        "stream_data",
							"block_id": m.BlockID,
							"data":     base64.StdEncoding.EncodeToString(vt),
							"snapshot": true,
							"cols":     cols,
							"rows":     rows,
						})
					},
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
