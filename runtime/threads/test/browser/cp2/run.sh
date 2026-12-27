#!/usr/bin/env bash
# Build the CP2 real lifted browser harness (passive-once + libmimalloc tdata).
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../../.." && pwd)"
SITE="${SITE:-/tmp/opencode/cp2-real-verify/site}"
rm -rf "$SITE"
mkdir -p "$SITE"

bun build "$ROOT/runtime/threads/test/browser/cp2/main.ts" --outfile "$SITE/main.js" --target=browser --format=esm
bun build "$ROOT/runtime/threads/test/browser/cp2/coordinator.ts" --outfile "$SITE/coordinator.js" --target=browser --format=esm
bun build "$ROOT/app/src/runtime/browser-worker.ts" --outfile "$SITE/browser-worker.js" --target=browser --format=esm
FIXTURES="${FIXTURES:-$ROOT/dist/fixtures}"
if [[ ! -f "$FIXTURES/libtier0-tls-passive.wasm" ]]; then
  OUT_DIR="$FIXTURES" "$ROOT/lifter/verify/build_fixtures.sh"
fi
cp "$ROOT/runtime/threads/build/runtime-threads.wasm" "$SITE/"
cp "$FIXTURES/libtier0-tls-passive.wasm" "$FIXTURES/libtier0-host.mem" "$SITE/"
cp "$FIXTURES/libmimalloc-tls-host.wasm" "$FIXTURES/libmimalloc-host.mem" "$SITE/"
cp "$ROOT/runtime/threads/test/browser/cp2/index.html" "$SITE/"
bun "$ROOT/runtime/threads/test/browser/cp2/write-manifests.ts" "$SITE"
echo "built $SITE"
