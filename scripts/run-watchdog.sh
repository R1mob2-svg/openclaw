#!/bin/sh
# Fixed, read-only BGHL health probe. No model, customer dispatch or repair action.
set -eu
url='https://bghl-owner-chat-runtime-sandbox.up.railway.app/health'
check() {
  body="$(curl --silent --show-error --fail --max-time 8 --connect-timeout 3 --max-filesize 65536 --proto '=https' "$url" 2>/dev/null)" || return 1
  printf '%s' "$body" | node -e 'let s=""; process.stdin.on("data",c=>s+=c); process.stdin.on("end",()=>{try{const v=JSON.parse(s);process.exit(v && v.ok===true ? 0 : 1)}catch{process.exit(1)}})' >/dev/null 2>&1
}
if check; then exit 0; fi
sleep 2
if check; then exit 0; fi
printf '%s\n' 'BGHL_HEALTH_PROBE_FAILED_TWICE' >&2
exit 1
