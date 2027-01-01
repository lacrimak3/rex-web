package web

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
)

func TestBasePathRoutingAndAuth(t *testing.T) {
	for _, invalid := range []string{"/rex?x=1", "/rex/../x", "/rex/."} {
		if _, err := NormalizeBasePath(invalid); err == nil {
			t.Fatalf("NormalizeBasePath(%q) expected error", invalid)
		}
	}

	cases := []struct {
		name      string
		configBP  string
		wantBase  string
		wantSlash string
	}{
		{"root", "", "", "/"},
		{"subpath", "/rex/", "/rex", "/rex/"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := NewServer(Config{
				Token:        "secret-token",
				AllowedHosts: []string{"selfserver.tail9377b.ts.net"},
				BasePath:     tc.configBP,
			})
			h := srv.Handler()

			req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:7696"+tc.wantSlash, nil)
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != http.StatusSeeOther || rec.Header().Get("Location") != tc.wantBase+"/login" {
				t.Fatalf("unauthed root: status=%d location=%q", rec.Code, rec.Header().Get("Location"))
			}

			req = httptest.NewRequest(http.MethodGet, "http://127.0.0.1:7696"+tc.wantBase+"/login", nil)
			rec = httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `action="`+tc.wantBase+`/login"`) {
				t.Fatalf("login page status=%d", rec.Code)
			}
			if got := rec.Header().Get("Referrer-Policy"); got != "same-origin" {
				t.Fatalf("login Referrer-Policy=%q, want same-origin", got)
			}

			form := url.Values{"token": {"secret-token"}}
			req = httptest.NewRequest(http.MethodPost, "http://127.0.0.1:7696"+tc.wantBase+"/login", strings.NewReader(form.Encode()))
			req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
			req.Header.Set("Origin", "https://selfserver.tail9377b.ts.net")
			req.Header.Set("X-Forwarded-Proto", "https")
			rec = httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != http.StatusSeeOther || rec.Header().Get("Location") != tc.wantSlash {
				t.Fatalf("login post: status=%d location=%q", rec.Code, rec.Header().Get("Location"))
			}
			cookies := rec.Result().Cookies()
			if len(cookies) != 1 || cookies[0].Name != cookieName || cookies[0].Path != tc.wantSlash || !cookies[0].Secure {
				t.Fatalf("unexpected cookies: %+v", cookies)
			}

			req = httptest.NewRequest(http.MethodGet, "http://127.0.0.1:7696"+tc.wantSlash, nil)
			req.Header.Set("X-RexWeb-Token", "secret-token")
			rec = httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != http.StatusOK {
				t.Fatalf("authed root status=%d", rec.Code)
			}
			body := rec.Body.String()
			for _, want := range []string{
				`<meta name="rex-base" content="` + tc.wantBase + `">`,
				`href="` + tc.wantBase + `/vendor/wterm.css"`,
				`href="` + tc.wantBase + `/app.css"`,
				`src="` + tc.wantBase + `/vendor/wterm.js"`,
				`src="` + tc.wantBase + `/app.js"`,
			} {
				if !strings.Contains(body, want) {
					t.Fatalf("index missing %s:\n%s", want, body)
				}
			}

			req = httptest.NewRequest(http.MethodGet, "http://127.0.0.1:7696"+tc.wantBase+"/app.js", nil)
			req.Header.Set("X-RexWeb-Token", "secret-token")
			rec = httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != http.StatusOK {
				t.Fatalf("authed app.js status=%d", rec.Code)
			}
		})
	}

	sub := NewServer(Config{Token: "secret-token", BasePath: "/rex"}).Handler()

	req := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:7696/rex?token=secret-token", nil)
	rec := httptest.NewRecorder()
	sub.ServeHTTP(rec, req)
	if rec.Code != http.StatusPermanentRedirect || rec.Header().Get("Location") != "/rex/?token=secret-token" {
		t.Fatalf("/rex?token redirect: status=%d location=%q", rec.Code, rec.Header().Get("Location"))
	}

	req = httptest.NewRequest(http.MethodGet, "http://127.0.0.1:7696/rex//", nil)
	rec = httptest.NewRecorder()
	sub.ServeHTTP(rec, req)
	if rec.Code != http.StatusMovedPermanently || rec.Header().Get("Location") != "/rex/" {
		t.Fatalf("/rex// canonical redirect: status=%d location=%q", rec.Code, rec.Header().Get("Location"))
	}

	for _, bad := range []string{"/", "/login", "/ws", "/rex2/"} {
		req = httptest.NewRequest(http.MethodGet, "http://127.0.0.1:7696"+bad, nil)
		rec = httptest.NewRecorder()
		sub.ServeHTTP(rec, req)
		if rec.Code != http.StatusNotFound {
			t.Fatalf("%s status=%d, want 404", bad, rec.Code)
		}
	}
}

func TestFileTransferEndpointsValidation(t *testing.T) {
	srv := NewServer(Config{
		Token:        "secret-token",
		AllowedHosts: []string{"example.test"},
		BasePath:     "/rex",
	})
	h := srv.Handler()

	// Out-of-base-path should 404.
	req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:7696/api/upload", nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("root /api/upload with basepath status=%d, want 404", rec.Code)
	}

	// Method checks.
	req = httptest.NewRequest(http.MethodGet, "http://127.0.0.1:7696/rex/api/upload", nil)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("GET /rex/api/upload status=%d, want 405", rec.Code)
	}

	req = httptest.NewRequest(http.MethodPost, "http://127.0.0.1:7696/rex/api/download", nil)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("POST /rex/api/download status=%d, want 405", rec.Code)
	}

	// Auth checks.
	req = httptest.NewRequest(http.MethodPost, "http://127.0.0.1:7696/rex/api/upload", strings.NewReader("hi"))
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("unauthed upload status=%d, want 401", rec.Code)
	}

	req = httptest.NewRequest(http.MethodGet, "http://127.0.0.1:7696/rex/api/download", nil)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("unauthed download status=%d, want 401", rec.Code)
	}

	// Origin check on upload.
	req = httptest.NewRequest(http.MethodPost, "http://127.0.0.1:7696/rex/api/upload?session_id=s&block_id=b&name=a.txt", strings.NewReader("hi"))
	req.Header.Set("X-RexWeb-Token", "secret-token")
	req.Header.Set("Origin", "https://evil.example")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("bad origin upload status=%d, want 403", rec.Code)
	}

	// Missing required params.
	req = httptest.NewRequest(http.MethodPost, "http://127.0.0.1:7696/rex/api/upload?session_id=s", strings.NewReader("hi"))
	req.Header.Set("X-RexWeb-Token", "secret-token")
	req.Header.Set("Origin", "https://example.test")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("missing upload params status=%d, want 400", rec.Code)
	}

	// Invalid batch index/count.
	req = httptest.NewRequest(http.MethodPost, "http://127.0.0.1:7696/rex/api/upload?session_id=s&block_id=b&name=a.txt&batch=abc&index=2&count=2", strings.NewReader("hi"))
	req.Header.Set("X-RexWeb-Token", "secret-token")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("invalid batch params status=%d, want 400", rec.Code)
	}

	// Missing download params.
	req = httptest.NewRequest(http.MethodGet, "http://127.0.0.1:7696/rex/api/download?session_id=s&block_id=b", nil)
	req.Header.Set("X-RexWeb-Token", "secret-token")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("missing download path status=%d, want 400", rec.Code)
	}

	// /api/hosts requires auth.
	req = httptest.NewRequest(http.MethodGet, "http://127.0.0.1:7696/rex/api/hosts", nil)
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("unauthed /api/hosts status=%d, want 401", rec.Code)
	}

	// /api/hosts with auth returns at least local even when socket is unavailable.
	req = httptest.NewRequest(http.MethodGet, "http://127.0.0.1:7696/rex/api/hosts", nil)
	req.Header.Set("X-RexWeb-Token", "secret-token")
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"local":true`) {
		t.Fatalf("authed /api/hosts status=%d body=%q", rec.Code, rec.Body.String())
	}
}
