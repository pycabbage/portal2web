#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
OUT="${OUT_DIR:-$ROOT/dist/fixtures}"
LIFT_POC="${LIFT_POC:-$ROOT/target/release/lift-poc}"
BIN="$ROOT/vendor/depots/661/27196539/bin/linux32"
if [[ ! -f "$BIN/libtier0.so" ]]; then
  echo "missing vendor depot: $BIN/libtier0.so" >&2
  exit 1
fi
if [[ ! -x "$LIFT_POC" ]]; then
  cargo build --release --manifest-path "$ROOT/Cargo.toml" >&2
fi
mkdir -p "$OUT"
cd "$ROOT"

tier() { # sym out data-init [extra args...]
  local sym="$1" out="$2" init="$3"; shift 3
  "$LIFT_POC" "$BIN/libtier0.so" "$sym" "$OUT/$out.wasm" \
    "$OUT/$out.meta.json" 16 --shared-memory --data-init "$init" "$@"
}
TLS=(--tls-module-id 0 --tls-tp-offset -32)
IMG=(--memory-image-out "$OUT/libtier0-host.mem")
tier 0x1eb10 libtier0-tls-host host "${IMG[@]}" "${TLS[@]}"
tier ThreadInMainThread libtier0-pthread-host host \
  "${IMG[@]}" "${TLS[@]}"
tier 0x1eb10 libtier0-tls-passive passive-once \
  --init-flag-addr 0x70050 "${TLS[@]}"
"$LIFT_POC" "$BIN/libmimalloc.so" 0x1b280 \
  "$OUT/libmimalloc-tls-host.wasm" \
  "$OUT/libmimalloc-tls-host.meta.json" 16 --shared-memory \
  --data-init host --memory-image-out "$OUT/libmimalloc-host.mem" \
  --tls-module-id 0 --tls-tp-offset -16

build_asm() { # name entry pages
  local name="$1" entry="$2" pages="$3"
  local base="$OUT/$name" src="lifter/verify/fixtures/${name//-/_}.s"
  as --32 "$src" -o "$base.o"
  ld -m elf_i386 -shared -z notext -Ttext=0x10000 -Tdata=0x20000 \
    -Tbss=0x22000 "$base.o" -o "$base.so"
  "$LIFT_POC" "$base.so" "$entry" "$base.wasm" "$base.meta.json" \
    "$pages" --shared-memory --data-init host \
    --memory-image-out "$base.mem" --extern-base 0x6d000000 \
    --extern-size 0x10000
}
build_asm cp3-d3d9-frame run 16
build_asm cp3-d3d9-draw run 16
build_asm cp3-matq-frame run 32
node "$SCRIPT_DIR/meta_check.mts" draw "$OUT/cp3-d3d9-draw"
node "$SCRIPT_DIR/meta_check.mts" matq "$OUT/cp3-matq-frame"
echo "built fixtures in $OUT"
