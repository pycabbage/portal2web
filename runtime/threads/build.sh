#!/usr/bin/env bash
# Build runtime-threads.wasm and the CP1 test module with clang + wasm-ld.
# Emscripten is intentionally not used (DR-009). zig cc can be used instead with:
#   CC="zig cc -target wasm32-freestanding" ./runtime/threads/build.sh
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

# Each module must get its own static-data/bss window because all modules
# import the same shared linear memory (host layout starts at 8 MiB).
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

# shellcheck disable=SC2086
# Runtime static data sits just below the host layout start (8 MiB) so a
# lifted module's ELF image at base 0 does not overlap runtime BSS/start data.
$CC_CMD "${COMMON_FLAGS[@]}" "${BASE_LINK_FLAGS[@]}" -Wl,--global-base=8323072 \
  -o "$OUT/runtime-threads.wasm" "$ROOT/src/runtime_threads.c"

# shellcheck disable=SC2086
$CC_CMD "${COMMON_FLAGS[@]}" "${BASE_LINK_FLAGS[@]}" -Wl,--global-base=131072 \
  -o "$OUT/p2w-test-module.wasm" "$ROOT/test/test_module.c"

ls -l "$OUT/runtime-threads.wasm" "$OUT/p2w-test-module.wasm"
