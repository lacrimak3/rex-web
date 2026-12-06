package rex

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"sync"
	"time"

	"github.com/coder/websocket"
)

const (
	snapshotEnvelopeLen = 10
	snapshotHeaderLen   = 10
	snapshotFinishTag   = 6
	maxSnapshotBytes    = 64 * 1024 * 1024
	maxRex1Body         = 64 * 1024
)

type StreamCallbacks struct {
	OnSnapshot func(vt []byte, cols, rows uint16)
	OnPlain    func(data []byte)
	OnRex1     func(rawJSON []byte)
	OnEnd      func(reason string)
}

type Stream struct {
	conn      *websocket.Conn
	ctx       context.Context
	cancel    context.CancelFunc
	closeOnce sync.Once
	nonce     uint64
}

func (c *Client) OpenTerminalStream(parent context.Context, sessionID, blockID string, cb StreamCallbacks) (*Stream, error) {
	raw, err := c.Call(parent, "data.connect", map[string]any{
		"session_id":  sessionID,
		"block_id":    blockID,
		"data_ref_id": "terminal",
		"subprotocol": DataSubprotocol,
	})
	if err != nil {
		return nil, fmt.Errorf("data.connect: %w", err)
	}
	var resp struct {
		Ticket string `json:"ticket"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil || len(resp.Ticket) != 22 {
		return nil, fmt.Errorf("invalid data ticket")
	}
	ticket, err := base64.RawURLEncoding.DecodeString(resp.Ticket)
	if err != nil || len(ticket) != 16 {
		return nil, fmt.Errorf("decode data ticket: %w", err)
	}

	hsCtx, hsCancel := context.WithTimeout(parent, 10*time.Second)
	defer hsCancel()

	conn, err := dialUnixWS(hsCtx, c.socketPath, "/api/data", DataSubprotocol)
	if err != nil {
		return nil, fmt.Errorf("dial rex data: %w", err)
	}
	conn.SetReadLimit(2 * 1024 * 1024)

	hello := make([]byte, 17)
	hello[0] = 0x01
	copy(hello[1:], ticket)
	if err := conn.Write(hsCtx, websocket.MessageBinary, hello); err != nil {
		conn.CloseNow()
		return nil, fmt.Errorf("write data hello: %w", err)
	}

	msgType, data, err := conn.Read(hsCtx)
	if err != nil {
		conn.CloseNow()
		return nil, fmt.Errorf("read data welcome: %w", err)
	}
	if msgType != websocket.MessageBinary || len(data) == 0 {
		conn.CloseNow()
		return nil, errors.New("bad data handshake")
	}
	if data[0] == 0x82 {
		conn.CloseNow()
		return nil, fmt.Errorf("data stream rejected (code=%d)", data[1])
	}
	if data[0] != 0x81 || len(data) != 32 {
		conn.CloseNow()
		return nil, errors.New("unexpected data welcome frame")
	}
	nonce := binary.LittleEndian.Uint64(data[24:32])
	if nonce == 0 {
		conn.CloseNow()
		return nil, errors.New("zero data nonce")
	}

	ctx, cancel := context.WithCancel(parent)
	s := &Stream{
		conn:   conn,
		ctx:    ctx,
		cancel: cancel,
		nonce:  nonce,
	}
	go s.readLoop(cb)
	return s, nil
}

func (s *Stream) Close() {
	s.closeOnce.Do(func() {
		s.cancel()
		s.conn.Close(websocket.StatusNormalClosure, "bye")
	})
}

func (s *Stream) readLoop(cb StreamCallbacks) {
	reason := "closed"
	defer func() {
		s.Close()
		if cb.OnEnd != nil {
			cb.OnEnd(reason)
		}
	}()

	var snapBuf []byte
	snapScan := 0
	snapDone := false
	splitter := NewRex1Splitter(s.nonce)

	for {
		msgType, data, err := s.conn.Read(s.ctx)
		if err != nil {
			if status := websocket.CloseStatus(err); status == 4000 {
				reason = "block_closed"
			} else if s.ctx.Err() != nil {
				reason = "closed_by_us"
			} else {
				reason = "dropped"
			}
			return
		}
		if msgType != websocket.MessageBinary || len(data) == 0 {
			continue
		}

		if !snapDone {
			snapBuf = append(snapBuf, data...)
			end, done, err := SnapshotEnd(snapBuf, &snapScan, maxSnapshotBytes)
			if err != nil {
				snapDone = true
				splitter.Feed(snapBuf, cb.OnPlain, cb.OnRex1)
				snapBuf = nil
				continue
			}
			if !done {
				continue
			}
			snapDone = true
			if cb.OnSnapshot != nil {
				if dec, derr := DecodeGhosttySnapshot(s.ctx, snapBuf[:end], 2000); derr == nil && len(dec.VT) > 0 {
					cb.OnSnapshot(dec.VT, dec.Cols, dec.Rows)
				} else if derr != nil {
					log.Printf("ghostty snapshot decode failed (len=%d): %v", end, derr)
				}
			}
			rem := snapBuf[end:]
			if len(rem) > 0 {
				splitter.Feed(rem, cb.OnPlain, cb.OnRex1)
			}
			snapBuf = nil
			continue
		}

		splitter.Feed(data, cb.OnPlain, cb.OnRex1)
	}
}

func SnapshotEnd(buf []byte, scan *int, limit int) (int, bool, error) {
	if *scan == 0 {
		if len(buf) < snapshotEnvelopeLen {
			if !bytes.HasPrefix([]byte("GHOSTSNP"), buf) {
				return 0, false, errors.New("not a ghostty snapshot")
			}
			return 0, false, nil
		}
		if string(buf[:8]) != "GHOSTSNP" {
			return 0, false, errors.New("not a ghostty snapshot")
		}
		*scan = snapshotEnvelopeLen
	}
	for *scan <= len(buf) && len(buf)-*scan >= snapshotHeaderLen {
		h := buf[*scan : *scan+snapshotHeaderLen]
		tag := binary.LittleEndian.Uint16(h[0:2])
		payload := int(binary.LittleEndian.Uint32(h[2:6]))
		recordEnd := *scan + snapshotHeaderLen + payload
		if recordEnd < *scan || recordEnd > limit {
			return 0, false, errors.New("snapshot too large")
		}
		if tag == snapshotFinishTag {
			if len(buf) >= recordEnd {
				return recordEnd, true, nil
			}
			return 0, false, nil
		}
		*scan = recordEnd
	}
	return 0, false, nil
}

type Rex1Splitter struct {
	prefix     []byte
	held       []byte
	escPending bool
}

func NewRex1Splitter(nonce uint64) *Rex1Splitter {
	return &Rex1Splitter{
		prefix: []byte(fmt.Sprintf("\x1b_rex1;%d;", nonce)),
	}
}

func (s *Rex1Splitter) Feed(data []byte, onPlain func([]byte), onMsg func([]byte)) {
	emitPlain := func(b []byte) {
		if len(b) > 0 && onPlain != nil {
			onPlain(b)
		}
	}
	pending := -1
	cand := -1
	i := 0
	for i < len(data) {
		h := len(s.held)
		if h == 0 {
			if pending < 0 {
				pending = i
			}
			idx := bytes.IndexByte(data[i:], 0x1b)
			if idx < 0 {
				break
			}
			esc := i + idx
			s.held = append(s.held, 0x1b)
			cand = esc
			i = esc + 1
			continue
		}
		b := data[i]
		if h < len(s.prefix) {
			if b == s.prefix[h] {
				s.held = append(s.held, b)
				i++
			} else {
				if cand < 0 {
					emitPlain(s.held)
				}
				s.held = s.held[:0]
				cand = -1
			}
			continue
		}
		if s.escPending {
			s.escPending = false
			if b == '\\' {
				i++
				if pending >= 0 && cand > pending {
					emitPlain(data[pending:cand])
				}
				pending = -1
				cand = -1
				body := append([]byte(nil), s.held[len(s.prefix):h-1]...)
				s.held = s.held[:0]
				if onMsg != nil {
					onMsg(body)
				}
				continue
			}
			if cand < 0 {
				emitPlain(s.held[:h-1])
				if i > 0 {
					pending = i - 1
				}
			}
			if i > 0 {
				cand = i - 1
			}
			s.held = append(s.held[:0], 0x1b)
			continue
		}
		if b == 0x1b {
			s.held = append(s.held, b)
			s.escPending = true
			i++
			continue
		}
		room := maxRex1Body - (h - len(s.prefix))
		idx := bytes.IndexByte(data[i:], 0x1b)
		runEnd := len(data)
		if idx >= 0 {
			runEnd = i + idx
		}
		if runEnd-i > room {
			if cand < 0 {
				emitPlain(s.held)
			}
			s.held = s.held[:0]
			cand = -1
			continue
		}
		s.held = append(s.held, data[i:runEnd]...)
		i = runEnd
	}
	if pending >= 0 {
		end := len(data)
		if len(s.held) > 0 && cand >= 0 {
			end = cand
		}
		if end > pending {
			emitPlain(data[pending:end])
		}
	}
}
