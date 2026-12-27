#!/usr/bin/env bash
# Build the browser smoke harness into an output directory (default /tmp/opencode/runtime-browser-smoke/site).
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)"
SITE="${SITE:-/tmp/opencode/runtime-browser-smoke/site}"
mkdir -p "$SITE"

"$ROOT/runtime/threads/build.sh"
bun build "$ROOT/runtime/threads/test/browser/main.ts" --outfile "$SITE/main.js" --target=browser --format=esm
bun build "$ROOT/runtime/threads/test/browser/coordinator.ts" --outfile "$SITE/coordinator.js" --target=browser --format=esm
bun build "$ROOT/app/src/runtime/browser-worker.ts" --outfile "$SITE/browser-worker.js" --target=browser --format=esm
cp "$ROOT/runtime/threads/build/runtime-threads.wasm" "$ROOT/runtime/threads/build/p2w-test-module.wasm" "$SITE/"
cp "$ROOT/runtime/threads/test/browser/index.html" "$SITE/"
echo "built $SITE"
