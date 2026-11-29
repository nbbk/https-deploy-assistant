#!/usr/bin/env bash
# Destructive to this tool's installation only; refuses anything except a fresh hosted CI runner.
set -Eeuo pipefail
umask 077
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted && $EUID == 0 ]] || { echo 'Requires sudo on a disposable GitHub-hosted Actions runner.' >&2; exit 2; }
[[ -d /run/systemd/system && ! -e /opt/https-assistant && ! -e /var/lib/https-assistant ]] || { echo 'Needs fresh systemd runner.' >&2; exit 2; }
ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
WORK=$(mktemp -d "${RUNNER_TEMP:?}/https-linux-smoke.XXXXXXXX")
cleanup() {
 systemctl disable --now https-assistant.service https-assistant-caddy.service >/dev/null 2>&1 || true
 rm -f /etc/systemd/system/https-assistant.service /etc/systemd/system/https-assistant-caddy.service /etc/systemd/journald@https-assistant.conf
 systemctl daemon-reload
 # Exact fresh-run-owned paths only, guarded above before any mutation.
 rm -rf -- /opt/https-assistant /var/lib/https-assistant /var/log/https-assistant "$WORK"
 userdel https-assistant >/dev/null 2>&1 || true
}
trap cleanup EXIT
cp -r "$ROOT/scripts" "$WORK/scripts"
cp "${1:?path to freshly built binary}" "$WORK/https-assistant"
(cd "$WORK" && sha256sum https-assistant > SHA256SUMS)
openssl rand -hex 32 > "$WORK/password"
chmod 600 "$WORK/password"
bash "$WORK/scripts/install.sh" --non-interactive --username ci-admin --password-file "$WORK/password"
check_login() {
 python3 - "$WORK/password" <<'PY'
import json,sys,urllib.request
password=open(sys.argv[1]).read().strip()
request=urllib.request.Request('http://127.0.0.1:9080/api/login',data=json.dumps({'username':'ci-admin','password':password}).encode(),headers={'Content-Type':'application/json','Origin':'http://127.0.0.1:9080'})
with urllib.request.urlopen(request) as response:
 assert response.status==200
 assert response.headers.get('Set-Cookie')
print('real management login passed')
PY
}
check_login
systemctl restart https-assistant-caddy.service
sleep 2
curl --fail --silent --unix-socket /run/https-assistant/caddy-admin.sock http://localhost/config/ >/dev/null
# Verify the application's access to the replaced Caddy socket too, using its own account.
runuser -u https-assistant -- curl --fail --silent --unix-socket /run/https-assistant/caddy-admin.sock http://localhost/config/ >/dev/null
systemctl restart https-assistant.service
for attempt in $(seq 1 30); do curl -fsS http://127.0.0.1:9080/api/session >/dev/null && break; sleep 1; done
check_login
bash "$WORK/scripts/install.sh" --update
check_login
systemctl is-active --quiet https-assistant.service https-assistant-caddy.service
bash "$WORK/scripts/uninstall.sh" --confirm
[[ -f /var/lib/https-assistant/data/config.json && ! -e /opt/https-assistant/bin/https-assistant ]]
if systemctl is-active --quiet https-assistant.service; then exit 1; fi
printf 'Linux native install/login/Caddy restart/app restart/update/uninstall retention: PASS\n'
