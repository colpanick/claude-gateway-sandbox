#!/usr/bin/env bash
# Complete the sandbox Gateway -> Dex device authorization using curl.
# Run on the EC2 workstation while Claude Code is waiting for device approval.
set -euo pipefail
umask 077

GATEWAY='https://gateway.sandbox.internal'
DEX='https://dex.sandbox.internal'
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"; unset DEX_PASSWORD' EXIT
COOKIE="$WORK/cookies.txt"
: > "$COOKIE"

fail() { printf 'Error: %s\n' "$*" >&2; exit 1; }
location() { sed -n '/^[Ll]ocation:/ { s/^[^:]*:[[:space:]]*//; s/\r$//; p; }' "$1" | tail -n 1; }

printf 'Device code (from Claude Code): '
IFS= read -r DEVICE_CODE
[[ -n "$DEVICE_CODE" ]] || fail 'Device code is required.'
printf 'Dex email: '
IFS= read -r DEX_EMAIL
[[ -n "$DEX_EMAIL" ]] || fail 'Email is required.'
IFS= read -r -s -p 'Dex password: ' DEX_PASSWORD
printf '\n'
[[ -n "$DEX_PASSWORD" ]] || fail 'Password is required.'

# Do not use -L on the device-code POST. Capture the redirect and its session cookie.
curl -k --noproxy '*' --fail-with-body -sS \
  -b "$COOKIE" -c "$COOKIE" -D "$WORK/gateway.headers" -o "$WORK/gateway.body" \
  -H "Origin: $GATEWAY" \
  --data-urlencode "user_code=$DEVICE_CODE" "$GATEWAY/device" \
  || fail 'Gateway device-code submission failed.'
AUTH_URL=$(location "$WORK/gateway.headers")
[[ "$AUTH_URL" == "$DEX/auth?"* ]] || fail 'Gateway did not redirect to Dex authorization. Check device code and Gateway logs.'

# GET the Dex authorization page and retain cookies. It may redirect to the local login page.
curl -k --noproxy '*' --fail-with-body -sS -L --max-redirs 5 \
  -b "$COOKIE" -c "$COOKIE" -o "$WORK/dex-login.html" "$AUTH_URL" \
  || fail 'Could not load Dex login page.'

# Read the live form action, including its per-session state, rather than hardcoding it.
ACTION=$(grep -oE '<form[^>]*method="post"[^>]*action="[^"]+"' "$WORK/dex-login.html" \
  | head -n 1 | sed -E 's/.*action="([^"]+)"/\1/' | sed 's/\&amp;/\&/g')
[[ "$ACTION" == /auth/local/login\?* ]] || fail 'Could not find the expected Dex local login form.'

# Read password from stdin so it is not included in curl's command-line arguments.
printf '%s' "$DEX_PASSWORD" | curl -k --noproxy '*' --fail-with-body -sS \
  -b "$COOKIE" -c "$COOKIE" -D "$WORK/dex.headers" -o "$WORK/dex.body" \
  -H "Origin: $DEX" \
  --data-urlencode "login=$DEX_EMAIL" --data-urlencode 'password@-' \
  "$DEX$ACTION" || fail 'Dex login request failed.'
unset DEX_PASSWORD
CALLBACK_URL=$(location "$WORK/dex.headers")
[[ "$CALLBACK_URL" == "$GATEWAY/oauth/callback?"* ]] || fail 'Dex did not redirect to the Gateway callback. Check credentials and Dex response.'

# Complete the OIDC authorization-code callback with the Gateway's device cookie.
curl -k --noproxy '*' --fail-with-body -sS -L --max-redirs 5 \
  -b "$COOKIE" -c "$COOKIE" -D "$WORK/callback.headers" \
  -o "$WORK/callback.html" "$CALLBACK_URL" \
  || fail 'Gateway OAuth callback failed. Check Gateway logs.'

printf '\nGateway callback completed. Check Claude Code for login success.\n'
printf 'If Claude Code is still waiting, check the Gateway device authorization logs.\n'
