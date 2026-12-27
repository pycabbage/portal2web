#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT="${OUT_DIR:-$ROOT/build}"
CC_CMD="${CC:-clang}"
mkdir -p "$OUT"
COMMON_FLAGS=(
  -nostdlib -O2 -matomics -mbulk-memory -fno-builtin
  -I "$ROOT/include"
)
if [[ "$CC_CMD" == clang* ]]; then
  COMMON_FLAGS=(--target=wasm32 "${COMMON_FLAGS[@]}")
fi
BASE_LINK_FLAGS=(
  -Wl,--no-entry
  -Wl,--import-memory
  -Wl,--shared-memory
  -Wl,--initial-memory=8388608
  -Wl,--max-memory=2147483648
  -Wl,--export=__stack_pointer
  -Wl,--export-dynamic
  -Wl,-z,stack-size=16384
)
$CC_CMD "${COMMON_FLAGS[@]}" "${BASE_LINK_FLAGS[@]}" -Wl,--global-base=8323072 \
  -o "$OUT/runtime-threads.wasm" "$ROOT/src/runtime_threads.c"
$CC_CMD "${COMMON_FLAGS[@]}" "${BASE_LINK_FLAGS[@]}" -Wl,--global-base=131072 \
  -o "$OUT/p2w-test-module.wasm" "$ROOT/test/test_module.c"
# Add esp alias export to the test module for worker dispatch compatibility.
node "$ROOT/test/patch-wasm.mjs" "$OUT/p2w-test-module.wasm"
ls -l "$OUT/runtime-threads.wasm" "$OUT/p2w-test-module.wasm"
