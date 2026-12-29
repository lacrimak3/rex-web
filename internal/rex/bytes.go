package rex

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"time"

	"github.com/coder/websocket"
)

const (
	BytesSubprotocol = "rex.data.bytes.v1"
	bytesChunkSize   = 64 * 1024
)

func newUUIDv4() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%08x-%04x-%04x-%04x-%012x",
		b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

func dialBytesStream(ctx context.Context, socketPath, ticketB64 string) (*websocket.Conn, error) {
	if len(ticketB64) != 22 {
		return nil, errors.New("invalid data ticket length")
	}
	ticket, err := base64.RawURLEncoding.DecodeString(ticketB64)
	if err != nil || len(ticket) != 16 {
		return nil, fmt.Errorf("decode data ticket: %w", err)
	}

	hsCtx, hsCancel := context.WithTimeout(ctx, 10*time.Second)
	defer hsCancel()

	conn, err := dialUnixWS(hsCtx, socketPath, "/api/data", BytesSubprotocol)
	if err != nil {
		return nil, fmt.Errorf("dial rex bytes data: %w", err)
	}
	conn.SetReadLimit(2 * 1024 * 1024)

	hello := make([]byte, 17)
	hello[0] = 0x01
	copy(hello[1:], ticket)
	if err := conn.Write(hsCtx, websocket.MessageBinary, hello); err != nil {
		conn.CloseNow()
		return nil, fmt.Errorf("write bytes hello: %w", err)
	}

	msgType, data, err := conn.Read(hsCtx)
	if err != nil {
		conn.CloseNow()
		return nil, fmt.Errorf("read bytes welcome: %w", err)
	}
	if msgType != websocket.MessageBinary || len(data) == 0 {
		conn.CloseNow()
		return nil, errors.New("bad bytes handshake")
	}
	if data[0] == 0x82 {
		code := byte(0)
		if len(data) > 1 {
			code = data[1]
		}
		conn.CloseNow()
		return nil, fmt.Errorf("bytes stream rejected (code=%d)", code)
	}
	if data[0] != 0x81 || len(data) != 32 {
		conn.CloseNow()
		return nil, errors.New("unexpected bytes welcome frame")
	}
	return conn, nil
}

type TerminalUploadOptions struct {
	Name  string
	Size  int64
	Batch string
	Index int
	Count int
}

func (c *Client) UploadTerminalFile(ctx context.Context, sessionID, blockID string, opts TerminalUploadOptions, r io.Reader) error {
	if opts.Name == "" {
		return errors.New("missing file name")
	}
	if opts.Size < 0 {
		return errors.New("invalid file size")
	}
	args := map[string]any{
		"ref":  "upload:" + newUUIDv4(),
		"name": opts.Name,
		"size": opts.Size,
	}
	if opts.Batch != "" {
		args["batch"] = opts.Batch
		args["index"] = opts.Index
		args["count"] = opts.Count
	}

	raw, err := c.BlockMethod(ctx, sessionID, blockID, "upload_begin", args)
	if err != nil {
		return fmt.Errorf("upload_begin: %w", err)
	}
	var resp struct {
		Ticket string `json:"ticket"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil {
		return fmt.Errorf("decode upload_begin: %w", err)
	}

	conn, err := dialBytesStream(ctx, c.socketPath, resp.Ticket)
	if err != nil {
		return err
	}
	defer conn.CloseNow()

	buf := make([]byte, bytesChunkSize)
	for {
		n, rerr := r.Read(buf)
		if n > 0 {
			if err := conn.Write(ctx, websocket.MessageBinary, buf[:n]); err != nil {
				return fmt.Errorf("write upload chunk: %w", err)
			}
		}
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			return fmt.Errorf("read upload body: %w", rerr)
		}
	}

	// Half-close the bytes stream with an empty binary frame.
	if err := conn.Write(ctx, websocket.MessageBinary, []byte{}); err != nil {
		return fmt.Errorf("half-close upload stream: %w", err)
	}

	for {
		_, _, err := conn.Read(ctx)
		if err != nil {
			if websocket.CloseStatus(err) == websocket.StatusNormalClosure {
				return nil
			}
			return fmt.Errorf("upload stream failed (status=%d): %w", websocket.CloseStatus(err), err)
		}
	}
}

type TerminalDownloadInfo struct {
	Name       string `json:"name"`
	Path       string `json:"path"`
	Size       int64  `json:"size"`
	ModifiedAt string `json:"modified_at"`
	Ticket     string `json:"ticket"`
}

func (c *Client) BeginTerminalDownload(ctx context.Context, sessionID, blockID, filePath string) (*TerminalDownloadInfo, error) {
	if filePath == "" {
		return nil, errors.New("missing file path")
	}
	raw, err := c.BlockMethod(ctx, sessionID, blockID, "download_begin", map[string]any{
		"ref":  "download:" + newUUIDv4(),
		"path": filePath,
	})
	if err != nil {
		return nil, fmt.Errorf("download_begin: %w", err)
	}
	var info TerminalDownloadInfo
	if err := json.Unmarshal(raw, &info); err != nil {
		return nil, fmt.Errorf("decode download_begin: %w", err)
	}
	if info.Ticket == "" {
		return nil, errors.New("download_begin returned no ticket")
	}
	return &info, nil
}

func (c *Client) StreamBytesDownload(ctx context.Context, ticketB64 string, w io.Writer) error {
	conn, err := dialBytesStream(ctx, c.socketPath, ticketB64)
	if err != nil {
		return err
	}
	defer conn.CloseNow()

	eof := false
	for {
		msgType, data, err := conn.Read(ctx)
		if err != nil {
			if websocket.CloseStatus(err) == websocket.StatusNormalClosure {
				return nil
			}
			return fmt.Errorf("download stream failed (status=%d): %w", websocket.CloseStatus(err), err)
		}
		if msgType != websocket.MessageBinary {
			continue
		}
		if len(data) == 0 {
			eof = true
			continue
		}
		if !eof {
			if _, werr := w.Write(data); werr != nil {
				return werr
			}
		}
	}
}
