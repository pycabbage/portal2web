#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
cap() {
  awk -F= -v k="$1_cap" '$1 ~ "^[ \t]*" k "[ \t]*$" {
    gsub(/[ \t]/, "", $2); print $2 }' docs/loc-budget.toml
}
count() {
  local exts="$1"; shift
  local args=(); for e in $exts; do args+=(-e "$e"); done
  local total=0 n
  for d in "$@"; do
    [ -d "$d" ] || continue
    n="$(LC_ALL=C fdfind -t f "${args[@]}" . "$d" -X wc -l |
      awk 'END { print $1 + 0 }')"
    total=$((total + n))
  done
  echo "$total"
}
fail=0; total=0
while IFS='|' read -r name exts dirs; do
  a="$(count "$exts" $dirs)"; c="$(cap "$name")"
  total=$((total + a))
  if [ "$a" -gt "$c" ]; then
    echo "FAIL $name: $a > $c (over $((a - c)))"; fail=1
  else
    echo "OK   $name: $a <= $c"
  fi
done <<'EOF'
app|ts tsx css|app/src
lifter|rs|crates/lifter-core crates/lifter-cli crates/lifter-verify
verify|rs c s S mjs sh|lifter/verify
runtime|c h ts sh html mjs rs|runtime crates/run-stress
graphics|rs|crates/vcs-core crates/vcs-cli
etl|rs|crates/etl
EOF
c="$(cap total)"
if [ "$total" -gt "$c" ]; then
  echo "FAIL total: $total > $c (over $((total - c)))"; fail=1
else
  echo "OK   total: $total <= $c"
fi
exit "$fail"
