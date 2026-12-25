#!/usr/bin/env bash
# Called after fast-forwarding to the approved revision and switching Web.
set -euo pipefail
css=runtime-design-system.css
tmp=$(mktemp -d)
trap 'rm -f "$tmp/headers" "$tmp/direct" "$tmp/proxy"; rmdir "$tmp"' EXIT
curl -fsS --max-time 20 "http://127.0.0.1:3000/$css" -o "$tmp/direct"
curl -fsS --max-time 20 --resolve erp.eggslao.com:443:127.0.0.1 \
  -D "$tmp/headers" -o "$tmp/proxy" "https://erp.eggslao.com/$css"
tr -d '\r' < "$tmp/headers" | grep -Eix 'X-RDS-Source:[[:space:]]*web-image[[:space:]]*'
test -s "apps/web/public/$css"
expected=$(sha256sum "apps/web/public/$css" | cut -d' ' -f1)
test "$(sha256sum "$tmp/direct" | cut -d' ' -f1)" = "$expected"
test "$(sha256sum "$tmp/proxy" | cut -d' ' -f1)" = "$expected"
