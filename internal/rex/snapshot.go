package rex

import (
	"context"
	_ "embed"
	"encoding/binary"
	"errors"
	"fmt"
	"sync"

	"github.com/tetratelabs/wazero"
	"github.com/tetratelabs/wazero/imports/wasi_snapshot_preview1"
)

//go:embed ghostty_snap.wasm
var ghosttySnapWasm []byte

type DecodedSnapshot struct {
	VT   []byte
	Cols uint16
	Rows uint16
}

var (
	wasmOnce     sync.Once
	wasmRuntime  wazero.Runtime
	wasmCompiled wazero.CompiledModule
	wasmInitErr  error
)

func initSnapWasm() error {
	wasmOnce.Do(func() {
		ctx := context.Background()
		wasmRuntime = wazero.NewRuntime(ctx)
		if _, err := wasi_snapshot_preview1.Instantiate(ctx, wasmRuntime); err != nil {
			wasmInitErr = fmt.Errorf("wasi init: %w", err)
			return
		}
		wasmCompiled, wasmInitErr = wasmRuntime.CompileModule(ctx, ghosttySnapWasm)
	})
	return wasmInitErr
}

func DecodeGhosttySnapshot(ctx context.Context, snap []byte, historyRows uint32) (*DecodedSnapshot, error) {
	if err := initSnapWasm(); err != nil {
		return nil, err
	}
	if len(snap) == 0 {
		return nil, errors.New("empty snapshot")
	}

	mod, err := wasmRuntime.InstantiateModule(ctx, wasmCompiled, wazero.NewModuleConfig().WithName(""))
	if err != nil {
		return nil, fmt.Errorf("instantiate ghostty_snap: %w", err)
	}
	defer mod.Close(ctx)

	allocFn := mod.ExportedFunction("alloc")
	deallocFn := mod.ExportedFunction("dealloc")
	decodeFn := mod.ExportedFunction("decode_snapshot")
	resPtrFn := mod.ExportedFunction("get_result_ptr")
	resLenFn := mod.ExportedFunction("get_result_len")
	if allocFn == nil || decodeFn == nil || resPtrFn == nil || resLenFn == nil {
		return nil, errors.New("ghostty_snap exports missing")
	}

	res, err := allocFn.Call(ctx, uint64(len(snap)))
	if err != nil || len(res) == 0 || res[0] == 0 {
		return nil, fmt.Errorf("wasm alloc failed: %w", err)
	}
	inPtr := uint32(res[0])
	defer func() {
		if deallocFn != nil {
			_, _ = deallocFn.Call(ctx, uint64(inPtr), uint64(len(snap)))
		}
	}()

	if !mod.Memory().Write(inPtr, snap) {
		return nil, errors.New("wasm memory write out of range")
	}

	decRes, err := decodeFn.Call(ctx, uint64(inPtr), uint64(len(snap)), uint64(historyRows))
	if err != nil {
		return nil, fmt.Errorf("wasm decode_snapshot: %w", err)
	}
	if len(decRes) == 0 || decRes[0] != 0 {
		return nil, fmt.Errorf("ghostty snapshot decode error code %d", decRes[0])
	}

	ptrRes, err := resPtrFn.Call(ctx)
	if err != nil || len(ptrRes) == 0 {
		return nil, errors.New("get_result_ptr failed")
	}
	lenRes, err := resLenFn.Call(ctx)
	if err != nil || len(lenRes) == 0 {
		return nil, errors.New("get_result_len failed")
	}
	outPtr := uint32(ptrRes[0])
	outLen := uint32(lenRes[0])
	if outLen < 4 {
		return nil, errors.New("decoded snapshot too short")
	}

	raw, ok := mod.Memory().Read(outPtr, outLen)
	if !ok {
		return nil, errors.New("wasm memory read out of range")
	}
	cols := binary.LittleEndian.Uint16(raw[0:2])
	rows := binary.LittleEndian.Uint16(raw[2:4])
	vt := append([]byte(nil), raw[4:]...)
	return &DecodedSnapshot{VT: vt, Cols: cols, Rows: rows}, nil
}
