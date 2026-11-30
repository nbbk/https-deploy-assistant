#!/usr/bin/env bash
# Changes tool-owned paths and shared directory modes; requires a fresh hosted CI runner.
set -Eeuo pipefail
umask 077
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted && $EUID == 0 ]] || { echo 'Requires sudo on a disposable GitHub-hosted Actions runner.' >&2; exit 2; }
[[ -d /run/systemd/system && ! -e /opt/https-assistant && ! -e /var/lib/https-assistant ]] || { echo 'Needs fresh systemd runner.' >&2; exit 2; }
# Some hosted images make /opt and /usr/local/bin world-writable.
# Prepare these CI fixture paths; the installer must preserve the resulting modes.
printf 'Command parent permissions before CI preparation:\n'
stat -c '%n uid=%u gid=%g mode=%a' /opt /usr /usr/local /usr/local/bin
for path in /opt /usr /usr/local /usr/local/bin; do
 [[ -d $path && ! -L $path && $(stat -c '%u' "$path") == 0 ]] || { echo "Unsafe hosted-runner directory: $path" >&2; exit 2; }
done
for path in /opt /usr/local/bin; do
 perms=$(stat -c '%a' "$path")
 if (( (8#$perms & 002) != 0 )); then chmod 0755 -- "$path"; fi
done
command_parent_modes=$(stat -c '%n uid=%u gid=%g mode=%a' /opt /usr /usr/local /usr/local/bin)
printf 'Prepared command parent permissions before installation:\n%s\n' "$command_parent_modes"
ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
WORK=$(mktemp -d "${RUNNER_TEMP:?}/https-linux-smoke.XXXXXXXX")
cleanup() {
 systemctl disable --now https-assistant.service https-assistant-caddy.service >/dev/null 2>&1 || true
 rm -f /etc/systemd/system/https-assistant.service /etc/systemd/system/https-assistant-caddy.service /etc/systemd/journald@https-assistant.conf
 systemctl daemon-reload
 # Exact fresh-run-owned paths only, guarded above before any mutation.
 if [[ -L /usr/local/bin/https && $(readlink /usr/local/bin/https) == /opt/https-assistant/bin/https ]]; then rm -f /usr/local/bin/https; fi
 rm -rf -- /opt/https-assistant /var/lib/https-assistant /var/log/https-assistant "$WORK"
 userdel https-assistant >/dev/null 2>&1 || true
}
trap cleanup EXIT
diagnose_failure() {
 local status=$?
 trap - ERR
 printf 'Linux smoke failed at line %s (exit %s). Owned service diagnostics follow.\n' "$1" "$status" >&2
 systemctl show https-assistant-caddy.service https-assistant.service --property=Id,ActiveState,SubState,Result,NRestarts,StartLimitIntervalUSec,StartLimitBurst,ExecMainCode,ExecMainStatus >&2 || true
 journalctl --namespace=https-assistant -u https-assistant-caddy.service -u https-assistant.service --since '-3 min' --no-pager -n 100 >&2 || true
 # Manager start-limit messages live in the default journal, outside the service namespace.
 journalctl -u https-assistant-caddy.service -u https-assistant.service --since '-3 min' --no-pager -n 40 >&2 || true
 exit "$status"
}
trap 'diagnose_failure "$LINENO"' ERR
cp -r "$ROOT/scripts" "$WORK/scripts"
cp "${1:?path to freshly built binary}" "$WORK/https-assistant"
cp "${2:?path to enhanced Caddy}" "$WORK/caddy"
cp -r "$(dirname "$2")/licenses" "$WORK/licenses"
(cd "$WORK" && sha256sum https-assistant caddy > SHA256SUMS)
openssl rand -hex 32 > "$WORK/password"
chmod 600 "$WORK/password"
bash "$WORK/scripts/install.sh" --non-interactive --username ci-admin --password-file "$WORK/password"
check_command() {
 [[ $(command -v https) == /usr/local/bin/https ]]
 [[ -L /usr/local/bin/https && $(readlink /usr/local/bin/https) == /opt/https-assistant/bin/https ]]
 [[ $(stat -c '%u:%a' /opt/https-assistant/bin/https) == 0:755 ]]
 https --help
 https status
}
check_command
# Exercise the installed wrapper's real maintenance lifecycle without requesting a public certificate.
caddy_pid=$(systemctl show -p MainPID --value https-assistant-caddy.service)
printf '\n' | https domain
systemctl is-active --quiet https-assistant.service
[[ $(systemctl show -p MainPID --value https-assistant-caddy.service) == "$caddy_pid" ]]
printf 'Command parent permissions after installation:\n'
stat -c '%n uid=%u gid=%g mode=%a' /opt /usr /usr/local /usr/local/bin
[[ $(stat -c '%n uid=%u gid=%g mode=%a' /opt /usr /usr/local /usr/local/bin) == "$command_parent_modes" ]]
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
check_command
check_login
systemctl is-active --quiet https-assistant.service https-assistant-caddy.service
# Exercise actual service-start failure and both-binary rollback on this disposable host.
old_app=$(sha256sum /opt/https-assistant/bin/https-assistant | cut -d' ' -f1)
old_caddy=$(sha256sum /opt/https-assistant/bin/caddy | cut -d' ' -f1)
printf '#!/bin/bash\n[[ ${1:-} == version ]] && exit 0\nexit 23\n' > "$WORK/caddy"
chmod 755 "$WORK/caddy"
(cd "$WORK" && sha256sum https-assistant caddy > SHA256SUMS)
if bash "$WORK/scripts/install.sh" --update; then echo 'Expected failed gateway update' >&2; exit 1; fi
[[ $(sha256sum /opt/https-assistant/bin/https-assistant | cut -d' ' -f1) == "$old_app" ]]
[[ $(sha256sum /opt/https-assistant/bin/caddy | cut -d' ' -f1) == "$old_caddy" ]]
check_login
systemctl is-active --quiet https-assistant.service https-assistant-caddy.service
# Simulate the old managed stock gateway and a failed enhanced upgrade.
# Prior scenarios have already used the hosted runner's start burst; give this
# independent scenario a fresh budget without changing service rate limits.
systemctl reset-failed https-assistant-caddy.service https-assistant.service
systemctl stop https-assistant-caddy.service
install -m 755 "${3:?path to official stock Caddy}" /opt/https-assistant/bin/caddy
systemctl start https-assistant-caddy.service
curl --fail --silent --unix-socket /run/https-assistant/caddy-admin.sock http://localhost/config/ >/dev/null
stock_hash=$(sha256sum /opt/https-assistant/bin/caddy | cut -d' ' -f1)
if bash "$WORK/scripts/install.sh" --update; then echo 'Expected stock upgrade failure' >&2; exit 1; fi
[[ $(sha256sum /opt/https-assistant/bin/https-assistant | cut -d' ' -f1) == "$old_app" ]]
[[ $(sha256sum /opt/https-assistant/bin/caddy | cut -d' ' -f1) == "$stock_hash" ]]
curl --fail --silent --unix-socket /run/https-assistant/caddy-admin.sock http://localhost/config/ >/dev/null
check_login
cp "$2" "$WORK/caddy"
(cd "$WORK" && sha256sum https-assistant caddy > SHA256SUMS)
bash "$WORK/scripts/install.sh" --update
curl --fail --silent --unix-socket /run/https-assistant/caddy-admin.sock http://localhost/https-assistant/renew | grep -q '"forceRenew":true'
check_login
bash "$WORK/scripts/uninstall.sh" --confirm
[[ ! -e /usr/local/bin/https && ! -L /usr/local/bin/https && ! -e /opt/https-assistant/bin/https ]]
[[ -f /var/lib/https-assistant/data/config.json && ! -e /opt/https-assistant/bin/https-assistant ]]
if systemctl is-active --quiet https-assistant.service; then exit 1; fi
printf 'Linux native install/login/Caddy restart/app restart/update/uninstall retention: PASS\n'
