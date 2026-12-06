package rex

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
)

const (
	ControlSubprotocol = "rex.control.v1"
	DataSubprotocol    = "rex.data.terminal.v1"
	APIMinRevision     = 18
	APIMaxRevision     = 31
)

type RPCError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
	Status  int    `json:"status"`
}

func (e *RPCError) Error() string {
	return fmt.Sprintf("rex rpc %s (%d): %s", e.Code, e.Status, e.Message)
}

type Event struct {
	Seq     uint64          `json:"seq"`
	Raw     json.RawMessage `json:"raw"`
	Type    string          `json:"type,omitempty"`
	Dropped bool            `json:"dropped,omitempty"`
}

type Client struct {
	socketPath string
	label      string
	conn       *websocket.Conn
	ctx        context.Context
	cancel     context.CancelFunc

	writeMu   sync.Mutex
	pendingMu sync.Mutex
	pending   map[string]chan rpcResult
	nextID    atomic.Uint64

	events    chan Event
	closeOnce sync.Once
	closed    chan struct{}

	ClientID string
	Revision int
}

type rpcResult struct {
	payload json.RawMessage
	err     error
}

func DiscoverSocket(explicit string) (string, error) {
	if explicit != "" {
		if _, err := os.Stat(explicit); err != nil {
			return "", fmt.Errorf("rex socket %s: %w", explicit, err)
		}
		return explicit, nil
	}
	var candidates []string
	if xdg := os.Getenv("XDG_RUNTIME_DIR"); xdg != "" {
		candidates = append(candidates, filepath.Join(xdg, "rex", "server.sock"))
	}
	candidates = append(candidates, fmt.Sprintf("/run/user/%d/rex/server.sock", os.Getuid()))
	if home, err := os.UserHomeDir(); err == nil {
		candidates = append(candidates,
			filepath.Join(home, "Library", "Application Support", "com.superlogical.rex", "server.sock"),
			filepath.Join(home, ".local", "state", "rex", "server.sock"),
		)
	}
	for _, p := range candidates {
		if _, err := os.Stat(p); err == nil {
			return p, nil
		}
	}
	return "", errors.New("rex server socket not found (pass --rex-socket)")
}

func dialUnixWS(ctx context.Context, socketPath, path, subprotocol string) (*websocket.Conn, error) {
	dialer := &net.Dialer{Timeout: 10 * time.Second}
	httpClient := &http.Client{
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return dialer.DialContext(ctx, "unix", socketPath)
			},
		},
	}
	conn, _, err := websocket.Dial(ctx, "ws://localhost"+path, &websocket.DialOptions{
		HTTPClient:   httpClient,
		Subprotocols: []string{subprotocol},
	})
	if err != nil {
		return nil, err
	}
	conn.SetReadLimit(16 * 1024 * 1024)
	return conn, nil
}

func Connect(parent context.Context, socketPath, clientLabel string) (*Client, error) {
	hsCtx, hsCancel := context.WithTimeout(parent, 10*time.Second)
	defer hsCancel()

	conn, err := dialUnixWS(hsCtx, socketPath, "/api/control", ControlSubprotocol)
	if err != nil {
		return nil, fmt.Errorf("dial rex control: %w", err)
	}

	hello := map[string]any{
		"type":             "hello",
		"api_revision":     APIMaxRevision,
		"api_min_revision": APIMinRevision,
		"client": map[string]any{
			"kind":     "app",
			"platform": "web",
			"name":     "rex-web",
			"version":  "0.1.0",
		},
	}
	if clientLabel != "" {
		hello["client"].(map[string]any)["label"] = clientLabel
	}
	hb, err := json.Marshal(hello)
	if err != nil {
		conn.CloseNow()
		return nil, err
	}
	if err := conn.Write(hsCtx, websocket.MessageText, hb); err != nil {
		conn.CloseNow()
		return nil, fmt.Errorf("write hello: %w", err)
	}

	msgType, data, err := conn.Read(hsCtx)
	if err != nil {
		conn.CloseNow()
		return nil, fmt.Errorf("read welcome: %w", err)
	}
	if msgType != websocket.MessageText {
		conn.CloseNow()
		return nil, errors.New("unexpected binary welcome")
	}

	var welcome struct {
		Type        string `json:"type"`
		Protocol    string `json:"protocol"`
		APIRevision int    `json:"api_revision"`
		Client      struct {
			ClientID string `json:"client_id"`
		} `json:"client"`
	}
	if err := json.Unmarshal(data, &welcome); err != nil || welcome.Type != "welcome" {
		conn.CloseNow()
		return nil, fmt.Errorf("invalid welcome: %s", string(data))
	}

	ctx, cancel := context.WithCancel(parent)
	c := &Client{
		socketPath: socketPath,
		label:      clientLabel,
		conn:       conn,
		ctx:        ctx,
		cancel:     cancel,
		pending:    make(map[string]chan rpcResult),
		events:     make(chan Event, 256),
		closed:     make(chan struct{}),
		ClientID:   welcome.Client.ClientID,
		Revision:   welcome.APIRevision,
	}
	go c.readLoop()
	return c, nil
}

func (c *Client) SocketPath() string { return c.socketPath }
func (c *Client) Events() <-chan Event { return c.events }
func (c *Client) Done() <-chan struct{} { return c.closed }

func (c *Client) Close() {
	c.closeOnce.Do(func() {
		c.cancel()
		c.conn.Close(websocket.StatusNormalClosure, "bye")
		c.failAllPending(errors.New("rex control closed"))
		close(c.closed)
	})
}

func (c *Client) failAllPending(err error) {
	c.pendingMu.Lock()
	defer c.pendingMu.Unlock()
	for id, ch := range c.pending {
		select {
		case ch <- rpcResult{err: err}:
		default:
		}
		delete(c.pending, id)
	}
}

func (c *Client) readLoop() {
	defer c.Close()
	for {
		msgType, data, err := c.conn.Read(c.ctx)
		if err != nil {
			return
		}
		if msgType != websocket.MessageText {
			continue
		}
		var env struct {
			Type    string          `json:"type"`
			ID      string          `json:"id"`
			Seq     uint64          `json:"seq"`
			Payload json.RawMessage `json:"payload"`
			Error   *RPCError       `json:"error"`
		}
		if err := json.Unmarshal(data, &env); err != nil {
			continue
		}
		switch env.Type {
		case "response":
			c.pendingMu.Lock()
			ch := c.pending[env.ID]
			delete(c.pending, env.ID)
			c.pendingMu.Unlock()
			if ch != nil {
				if env.Error != nil {
					ch <- rpcResult{err: env.Error}
				} else {
					ch <- rpcResult{payload: env.Payload}
				}
			}
		case "event":
			ev := Event{Seq: env.Seq, Raw: append(json.RawMessage(nil), data...)}
			select {
			case c.events <- ev:
			default:
				select {
				case <-c.events:
				default:
				}
				select {
				case c.events <- Event{Seq: env.Seq, Dropped: true}:
				default:
				}
			}
		}
	}
}

func (c *Client) Call(ctx context.Context, method string, payload any) (json.RawMessage, error) {
	id := strconv.FormatUint(c.nextID.Add(1), 10)
	req := map[string]any{
		"type":   "request",
		"id":     id,
		"method": method,
	}
	if payload != nil {
		req["payload"] = payload
	}
	b, err := json.Marshal(req)
	if err != nil {
		return nil, err
	}

	ch := make(chan rpcResult, 1)
	c.pendingMu.Lock()
	select {
	case <-c.closed:
		c.pendingMu.Unlock()
		return nil, errors.New("rex control closed")
	default:
		c.pending[id] = ch
	}
	c.pendingMu.Unlock()

	callCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()

	c.writeMu.Lock()
	err = c.conn.Write(callCtx, websocket.MessageText, b)
	c.writeMu.Unlock()
	if err != nil {
		c.pendingMu.Lock()
		delete(c.pending, id)
		c.pendingMu.Unlock()
		return nil, err
	}

	select {
	case res := <-ch:
		return res.payload, res.err
	case <-callCtx.Done():
		c.pendingMu.Lock()
		delete(c.pending, id)
		c.pendingMu.Unlock()
		return nil, callCtx.Err()
	case <-c.closed:
		return nil, errors.New("rex control closed")
	}
}

func (c *Client) BlockMethod(ctx context.Context, sessionID, blockID, method string, args any) (json.RawMessage, error) {
	p := map[string]any{
		"session_id": sessionID,
		"block_id":   blockID,
		"method":     method,
	}
	if args != nil {
		p["args"] = args
	}
	return c.Call(ctx, "block.method", p)
}
