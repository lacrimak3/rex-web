package rex

import (
	"bytes"
	"encoding/binary"
	"testing"
)

func TestRex1Splitter(t *testing.T) {
	sp := NewRex1Splitter(42)
	var plain bytes.Buffer
	var msgs []string
	input := []byte("hello \x1b[32mworld\x1b[0m\x1b_rex1;42;{\"type\":\"resize\",\"cols\":80}\x1b\\after\x1b_rex1;99;{\"fake\":true}\x1b\\!")
	for i := 0; i < len(input); i += 3 {
		end := i + 3
		if end > len(input) {
			end = len(input)
		}
		sp.Feed(input[i:end], func(b []byte) { plain.Write(b) }, func(m []byte) { msgs = append(msgs, string(m)) })
	}
	if len(msgs) != 1 || msgs[0] != `{"type":"resize","cols":80}` {
		t.Fatalf("unexpected msgs: %v", msgs)
	}
	wantPlain := "hello \x1b[32mworld\x1b[0mafter\x1b_rex1;99;{\"fake\":true}\x1b\\!"
	if plain.String() != wantPlain {
		t.Fatalf("plain mismatch:\ngot:  %q\nwant: %q", plain.String(), wantPlain)
	}
}

func TestSnapshotEnd(t *testing.T) {
	var buf bytes.Buffer
	buf.WriteString("GHOSTSNP")
	buf.Write([]byte{0, 1})
	hdr := make([]byte, 10)
	binary.LittleEndian.PutUint16(hdr[0:2], 1)
	binary.LittleEndian.PutUint32(hdr[2:6], 4)
	buf.Write(hdr)
	buf.Write([]byte("abcd"))
	fin := make([]byte, 10)
	binary.LittleEndian.PutUint16(fin[0:2], snapshotFinishTag)
	binary.LittleEndian.PutUint32(fin[2:6], 0)
	buf.Write(fin)
	buf.WriteString("LIVE")

	scan := 0
	end, done, err := SnapshotEnd(buf.Bytes(), &scan, 1024)
	if err != nil || !done {
		t.Fatalf("expected done, got err=%v done=%v", err, done)
	}
	if string(buf.Bytes()[end:]) != "LIVE" {
		t.Fatalf("unexpected remainder: %q", string(buf.Bytes()[end:]))
	}
}

func TestParseEndpoint(t *testing.T) {
	cases := []struct {
		raw      string
		path     string
		wantUnix string
		wantWS   string
		wantErr  bool
	}{
		{"/run/user/1000/rex/server.sock", "/api/control", "/run/user/1000/rex/server.sock", "", false},
		{"unix:///tmp/rex.sock", "/api/data", "/tmp/rex.sock", "", false},
		{"http://desktop:7297", "/api/control", "", "ws://desktop:7297/api/control", false},
		{"https://studio.tail.ts.net", "/api/data", "", "wss://studio.tail.ts.net/api/data", false},
		{"desktop", "/api/control", "", "ws://desktop:7297/api/control", false},
		{"100.104.48.106:7297", "/api/control", "", "ws://100.104.48.106:7297/api/control", false},
		{"", "/api/control", "", "", true},
		{"ftp://desktop:7297", "/api/control", "", "", true},
	}
	for _, tc := range cases {
		u, w, err := parseEndpoint(tc.raw, tc.path)
		if tc.wantErr {
			if err == nil {
				t.Fatalf("parseEndpoint(%q): expected error, got unix=%q ws=%q", tc.raw, u, w)
			}
			continue
		}
		if err != nil {
			t.Fatalf("parseEndpoint(%q): unexpected error: %v", tc.raw, err)
		}
		if u != tc.wantUnix || w != tc.wantWS {
			t.Fatalf("parseEndpoint(%q) = (%q, %q), want (%q, %q)", tc.raw, u, w, tc.wantUnix, tc.wantWS)
		}
	}
}
