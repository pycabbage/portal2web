#!/usr/bin/env bash
# Build lifted wasm/memory-image fixtures for CP2/CP3 tests from the vendor ELF depots.
# Runs from any cwd; outputs to OUT_DIR (default: <repo>/dist/fixtures, gitignored).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
OUT="${OUT_DIR:-$ROOT/dist/fixtures}"
LIFT_POC="${LIFT_POC:-$ROOT/lifter/target/release/lift-poc}"
BIN="$ROOT/vendor/depots/661/27196539/bin/linux32"
if [[ ! -f "$BIN/libtier0.so" ]]; then
  echo "missing vendor depot: $BIN/libtier0.so" >&2
  exit 1
fi
if [[ ! -x "$LIFT_POC" ]]; then
  cargo build --release --manifest-path "$ROOT/lifter/Cargo.toml" >&2
fi
mkdir -p "$OUT"

# libtier0: TLS thunk (host-image-once), passive-once variant, pthread_self thunk
"$LIFT_POC" "$BIN/libtier0.so" 0x1eb10 "$OUT/libtier0-tls-host.wasm" "$OUT/libtier0-tls-host.meta.json" 16 \
  --shared-memory --data-init host --memory-image-out "$OUT/libtier0-host.mem" \
  --tls-module-id 0 --tls-tp-offset -32
"$LIFT_POC" "$BIN/libtier0.so" ThreadInMainThread "$OUT/libtier0-pthread-host.wasm" "$OUT/libtier0-pthread-host.meta.json" 16 \
  --shared-memory --data-init host --memory-image-out "$OUT/libtier0-host.mem" \
  --tls-module-id 0 --tls-tp-offset -32
"$LIFT_POC" "$BIN/libtier0.so" 0x1eb10 "$OUT/libtier0-tls-passive.wasm" "$OUT/libtier0-tls-passive.meta.json" 16 \
  --shared-memory --data-init passive-once --init-flag-addr 0x70050 \
  --tls-module-id 0 --tls-tp-offset -32
# libmimalloc: non-empty .tdata TLS getter
"$LIFT_POC" "$BIN/libmimalloc.so" 0x1b280 "$OUT/libmimalloc-tls-host.wasm" "$OUT/libmimalloc-tls-host.meta.json" 16 \
  --shared-memory --data-init host --memory-image-out "$OUT/libmimalloc-host.mem" \
  --tls-module-id 0 --tls-tp-offset -16

# CP3 D3D9 frame fixture: Direct3DCreate9 + COM vtable calls through the
# 0x6d000000 external trampoline range (__p2w_external_call). Fixed section
# addresses keep g_present_params=0x22000 / g_results=0x22040 readable by the
# app fixture test.
CP3_ASM="$SCRIPT_DIR/fixtures/cp3_d3d9_frame.s"
CP3_OBJ="$OUT/cp3-d3d9-frame.o"
CP3_SO="$OUT/cp3-d3d9-frame.so"
as --32 "$CP3_ASM" -o "$CP3_OBJ"
ld -m elf_i386 -shared -z notext -Ttext=0x10000 -Tdata=0x20000 -Tbss=0x22000 "$CP3_OBJ" -o "$CP3_SO"
"$LIFT_POC" "$CP3_SO" run "$OUT/cp3-d3d9-frame.wasm" "$OUT/cp3-d3d9-frame.meta.json" 16 \
  --shared-memory --data-init host --memory-image-out "$OUT/cp3-d3d9-frame.mem" \
  --extern-base 0x6d000000 --extern-size 0x10000

# CP3 D3D9 immediate-mode draw fixture: CreateVertexBuffer/IndexBuffer/Texture/
# VertexDeclaration/Shaders + indexed DrawIndexedPrimitive through the same
# __p2w_external_call trampoline range. Fixed g_present_params=0x22000 /
# g_results=0x22040 layout; meta must have no lift traps.
DRAW_ASM="$SCRIPT_DIR/fixtures/cp3_d3d9_draw.s"
DRAW_OBJ="$OUT/cp3-d3d9-draw.o"
DRAW_SO="$OUT/cp3-d3d9-draw.so"
as --32 "$DRAW_ASM" -o "$DRAW_OBJ"
ld -m elf_i386 -shared -z notext -Ttext=0x10000 -Tdata=0x20000 -Tbss=0x22000 "$DRAW_OBJ" -o "$DRAW_SO"
"$LIFT_POC" "$DRAW_SO" run "$OUT/cp3-d3d9-draw.wasm" "$OUT/cp3-d3d9-draw.meta.json" 16 \
  --shared-memory --data-init host --memory-image-out "$OUT/cp3-d3d9-draw.mem" \
  --extern-base 0x6d000000 --extern-size 0x10000
DRAW_META="$OUT/cp3-d3d9-draw.meta.json" node --input-type=module -e '
import fs from "node:fs"
const meta = JSON.parse(fs.readFileSync(process.env.DRAW_META, "utf8"))
if (!Array.isArray(meta.traps) || meta.traps.length !== 0) {
  throw new Error("cp3-d3d9-draw has lift traps: " + JSON.stringify(meta.traps))
}
if (!(meta.used_imports ?? []).includes("Direct3DCreate9")) {
  throw new Error("cp3-d3d9-draw meta missing Direct3DCreate9 import")
}
if (!(meta.runtime_imports ?? []).includes("__p2w_external_call")) {
  throw new Error("cp3-d3d9-draw meta missing runtime import __p2w_external_call")
}
if (
  !meta.extern_range ||
  meta.extern_range.base_u32 !== 0x6d000000 ||
  meta.extern_range.size !== 0x10000
) {
  throw new Error("cp3-d3d9-draw meta missing/invalid extern_range")
}
'

# CP3 MatQueue lifted pthread fixture: matq_entry is lifted via a dead-but-
# reachable direct call from run, dispatched through p2w_invoke on a Worker
# pool thread (pthread_create/pthread_join/pthread_self runtime imports).
MATQ_ASM="$SCRIPT_DIR/fixtures/cp3_matq_frame.s"
MATQ_OBJ="$OUT/cp3-matq-frame.o"
MATQ_SO="$OUT/cp3-matq-frame.so"
as --32 "$MATQ_ASM" -o "$MATQ_OBJ"
ld -m elf_i386 -shared -z notext -Ttext=0x10000 -Tdata=0x20000 -Tbss=0x22000 "$MATQ_OBJ" -o "$MATQ_SO"
"$LIFT_POC" "$MATQ_SO" run "$OUT/cp3-matq-frame.wasm" "$OUT/cp3-matq-frame.meta.json" 32 \
  --shared-memory --data-init host --memory-image-out "$OUT/cp3-matq-frame.mem" \
  --extern-base 0x6d000000 --extern-size 0x10000
MATQ_WASM="$OUT/cp3-matq-frame.wasm" MATQ_META="$OUT/cp3-matq-frame.meta.json" node --input-type=module -e '
import fs from "node:fs"
const meta = JSON.parse(fs.readFileSync(process.env.MATQ_META, "utf8"))
const wasmExports = new Set(
  WebAssembly.Module.exports(new WebAssembly.Module(fs.readFileSync(process.env.MATQ_WASM))).map(
    (entry) => entry.name
  )
)
const usedImports = new Set(meta.used_imports ?? [])
const missingImports = ["Direct3DCreate9", "pthread_create", "pthread_join", "pthread_self"].filter(
  (name) => !usedImports.has(name)
)
if (missingImports.length > 0) {
  throw new Error("cp3-matq-frame meta missing used_imports: " + missingImports.join(","))
}
if (!(meta.runtime_imports ?? []).includes("__p2w_external_call")) {
  throw new Error("cp3-matq-frame meta missing runtime import __p2w_external_call")
}
if (!wasmExports.has("p2w_has_addr") || !wasmExports.has("p2w_invoke")) {
  throw new Error("cp3-matq-frame wasm missing p2w_has_addr/p2w_invoke exports")
}
if (
  !meta.extern_range ||
  meta.extern_range.base_u32 !== 0x6d000000 ||
  meta.extern_range.size !== 0x10000
) {
  throw new Error("cp3-matq-frame meta missing/invalid extern_range")
}
if (!Array.isArray(meta.traps) || meta.traps.length !== 0) {
  throw new Error("cp3-matq-frame has lift traps: " + JSON.stringify(meta.traps))
}
if (
  !Array.isArray(meta.lifted_functions) ||
  meta.lifted_functions.length < 2 ||
  !meta.lifted_functions.some((fn) => fn.addr !== meta.func_addr)
) {
  throw new Error("cp3-matq-frame must lift matq_entry along with run")
}
'
echo "built fixtures in $OUT"
