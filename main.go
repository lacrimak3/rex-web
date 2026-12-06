package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"rex-web/internal/rex"
	"rex-web/internal/web"
)

func main() {
	listenAddr := flag.String("listen", "127.0.0.1:7696", "HTTP listen address (default loopback only)")
	rexSocket := flag.String("rex-socket", "", "Rex server Unix socket path (auto-detected if empty)")
	tokenFlag := flag.String("token", "", "Shared auth token (random token generated if empty)")
	tokenFile := flag.String("token-file", "", "Path to file containing auth token")
	allowHosts := flag.String("allow-host", "", "Comma-separated extra allowed Origin hosts (for reverse proxy/Tailscale)")
	basePathFlag := flag.String("base-path", "", "URL base path prefix (e.g. /rex)")
	clientLabel := flag.String("client-label", "", "Default Rex client label shown in rex client ls")
	flag.Parse()

	basePath, err := web.NormalizeBasePath(*basePathFlag)
	if err != nil {
		log.Fatalf("rex-web: invalid --base-path: %v", err)
	}

	sock, err := rex.DiscoverSocket(*rexSocket)
	if err != nil {
		log.Fatalf("rex-web: %v", err)
	}

	token := strings.TrimSpace(*tokenFlag)
	if *tokenFile != "" {
		b, err := os.ReadFile(*tokenFile)
		if err != nil {
			log.Fatalf("rex-web: read token-file: %v", err)
		}
		token = strings.TrimSpace(string(b))
	}
	generated := false
	if token == "" {
		buf := make([]byte, 24)
		if _, err := rand.Read(buf); err != nil {
			log.Fatalf("rex-web: rand token: %v", err)
		}
		token = hex.EncodeToString(buf)
		generated = true
	}

	label := strings.TrimSpace(*clientLabel)
	if label == "" {
		if hn, err := os.Hostname(); err == nil && hn != "" {
			label = "web-" + hn
		} else {
			label = "rex-web"
		}
	}

	var allowed []string
	for _, h := range strings.Split(*allowHosts, ",") {
		h = strings.TrimSpace(h)
		if h != "" {
			allowed = append(allowed, h)
		}
	}

	srv := web.NewServer(web.Config{
		RexSocket:    sock,
		Token:        token,
		AllowedHosts: allowed,
		BasePath:     basePath,
		ClientLabel:  label,
	})

	httpSrv := &http.Server{
		Addr:              *listenAddr,
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}

	go func() {
		sigCh := make(chan os.Signal, 1)
		signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
		<-sigCh
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = httpSrv.Shutdown(ctx)
	}()

	fmt.Printf("rex-web: connected to Rex socket %s\n", sock)
	if generated {
		fmt.Printf("rex-web: open http://%s%s/?token=%s\n", *listenAddr, basePath, token)
	} else {
		fmt.Printf("rex-web: listening on http://%s%s/\n", *listenAddr, basePath)
	}

	if err := httpSrv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Fatalf("rex-web: listen: %v", err)
	}
}
