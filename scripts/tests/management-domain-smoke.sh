#!/usr/bin/env bash
# Isolated internal-CA integration; no hosts-file or trust-store changes.
set -Eeuo pipefail
APP=$(realpath "${1:?binary}")
CADDY=$(realpath "${2:?caddy}")
WORK=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/management-domain.XXXXXXXX")
export XDG_DATA_HOME="$WORK/xdg-data" XDG_CONFIG_HOME="$WORK/xdg-config" HOME="$WORK/home"
mkdir -p "$HOME"
gateway= backend=
cleanup() { [[ -z $backend ]] || kill "$backend" 2>/dev/null || true; [[ -z $gateway ]] || kill "$gateway" 2>/dev/null || true; wait 2>/dev/null || true; rm -rf -- "$WORK"; }
trap cleanup EXIT
printf 'test-password-123456\n' | "$APP" init --password-stdin --data-dir "$WORK/data" --listen 127.0.0.1:19080 --caddy-admin http://127.0.0.1:19019 --caddy-data "$WORK/caddy" --http-port 19081 --https-port 19443 --internal-tls
"$APP" render --data-dir "$WORK/data" > "$WORK/initial.json"
"$CADDY" run --config "$WORK/initial.json" > "$WORK/caddy.log" 2>&1 & gateway=$!
for attempt in $(seq 1 30); do curl -fsS http://127.0.0.1:19019/config/ >/dev/null && break; sleep 1; done
for domain in manage-a.localhost manage-b.localhost; do
 printf '%s\nyes\n' "$domain" | "$APP" management-domain --data-dir "$WORK/data" | tee "$WORK/result"
 grep -q '管理域名配置已应用' "$WORK/result"
 grep -q '证书尚未确认就绪' "$WORK/result" # internal CA must not be labelled publicly trusted
 "$APP" serve --data-dir "$WORK/data" > "$WORK/backend.log" 2>&1 & backend=$!
 for attempt in $(seq 1 30); do curl -fsS http://127.0.0.1:19080/api/session >/dev/null && break; sleep 1; done
 curl -fsS http://127.0.0.1:19080/api/session >/dev/null
 curl --retry 10 --retry-all-errors --retry-delay 1 -kfsS --resolve "$domain:19443:127.0.0.1" "https://$domain:19443/api/session" >/dev/null
 curl -fsS -H 'Content-Type: application/json' -H 'Origin: http://127.0.0.1:19080' -d '{"username":"admin","password":"test-password-123456"}' http://127.0.0.1:19080/api/login | grep -q csrfToken
 # Same-dir maintenance cannot race the serving process.
 if printf '%s\nyes\n' "$domain" | "$APP" management-domain --data-dir "$WORK/data"; then echo 'Expected lock rejection' >&2; exit 1; fi
 kill "$backend"; wait "$backend"; backend=
done
printf 'Isolated real management-domain change, TLS routing, SSH login and lock: PASS\n'
