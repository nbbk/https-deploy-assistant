#!/usr/bin/env bash
# Run from an extracted HTTPS Deploy Assistant release, never pipe unreviewed downloads to a shell.
set -Eeuo pipefail
umask 077
VERSION_CADDY=2.11.9
PREFIX=/opt/https-assistant
STATE=/var/lib/https-assistant
ACCOUNT=https-assistant
ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
USERNAME=admin
EMAIL=
DOMAIN=
PASSWORD_FILE=
CADDY_ARCHIVE=
MODE=install
INTERACTIVE=1
DRY_RUN=0
usage() {
  cat <<'USAGE'
Usage: sudo bash scripts/install.sh [--username admin] [--email mail@example.com]
       [--management-domain manage.example.com] [--password-file /root/admin-password]
       [--non-interactive] [--caddy-archive /path/to/official.tar.gz] [--update] [--dry-run]
New installation only: will not replace an existing Caddy or occupy existing ports.
--update updates this tool's binary only and retains all settings, certificates and sites.
The release must contain https-assistant and SHA256SUMS alongside scripts/.
USAGE
}
while (($#)); do
  case "$1" in
    --username|--email|--management-domain|--password-file|--caddy-archive)
      (($# >= 2)) || { usage; exit 2; }
      case "$1" in
        --username) USERNAME=$2;; --email) EMAIL=$2;; --management-domain) DOMAIN=$2;;
        --password-file) PASSWORD_FILE=$2;; --caddy-archive) CADDY_ARCHIVE=$2;;
      esac; shift 2;;
    --non-interactive) INTERACTIVE=0; shift;;
    --update) MODE=update; shift;;
    --dry-run) DRY_RUN=1; shift;;
    -h|--help) usage; exit 0;;
    *) echo "Unknown argument: $1" >&2; exit 2;;
  esac
done
if ((DRY_RUN)); then
  printf 'Mode: %s; this is a plan, no system commands or downloads will run.\n' "$MODE"
  printf 'Targets: Ubuntu 22.04/24.04 or Debian 12, amd64/arm64, systemd.\n'
  printf 'Checks: release SHA256; existing installation/Caddy; ports 80/443/9080; permissions.\n'
  printf 'Gateway: official Caddy %s + SHA512; services as https-assistant user.\n' "$VERSION_CADDY"
  printf 'Paths: %s, %s; management 127.0.0.1:9080; Unix admin socket.\n' "$PREFIX" "$STATE"
  printf 'No application data, container, DNS record or firewall changes during installation.\n'
  exit 0
fi
[[ $EUID == 0 ]] || { echo 'Run with sudo/root.' >&2; exit 1; }
[[ -r /etc/os-release ]] || { echo 'Linux systemd distribution required.' >&2; exit 1; }
. /etc/os-release
case "$ID:$VERSION_ID" in ubuntu:22.04|ubuntu:24.04|debian:12) ;; *) echo 'Supported: Ubuntu 22.04/24.04, Debian 12.' >&2; exit 1;; esac
[[ -d /run/systemd/system ]] || { echo 'A running systemd host is required.' >&2; exit 1; }
case "$(uname -m)" in x86_64) ARCH=amd64;; aarch64|arm64) ARCH=arm64;; *) echo 'Supported architectures: amd64 and arm64.' >&2; exit 1;; esac
[[ -f "$ROOT/https-assistant" && -f "$ROOT/SHA256SUMS" ]] || { echo 'Extract a release bundle first; binary/checksums missing.' >&2; exit 1; }
# Check only this known filename, not arbitrary paths from a checksum list.
EXPECTED=$(awk '$2 == "https-assistant" || $2 == "*https-assistant" {print $1}' "$ROOT/SHA256SUMS")
[[ $EXPECTED =~ ^[a-fA-F0-9]{64}$ ]] || { echo 'Missing unique assistant checksum.' >&2; exit 1; }
printf '%s  %s\n' "$EXPECTED" "$ROOT/https-assistant" | sha256sum --check --status || { echo 'Assistant checksum mismatch.' >&2; exit 1; }
chmod 0755 "$ROOT/https-assistant"
"$ROOT/https-assistant" version
wait_backend() {
  for ((attempt=0; attempt<30; attempt++)); do
    if systemctl is-active --quiet https-assistant.service && curl --fail --silent --max-time 2 http://127.0.0.1:9080/api/session >/dev/null; then return 0; fi
    sleep 1
  done
  return 1
}
if [[ $MODE == update ]]; then
  [[ -f "$STATE/data/config.json" && -f "$PREFIX/bin/https-assistant" && -f /etc/systemd/system/https-assistant.service ]] || { echo 'No existing managed installation found.' >&2; exit 1; }
  install -m 0755 "$PREFIX/bin/https-assistant" "$PREFIX/bin/https-assistant.previous"
  install -m 0755 "$ROOT/https-assistant" "$PREFIX/bin/https-assistant.new"
  mv -f -- "$PREFIX/bin/https-assistant.new" "$PREFIX/bin/https-assistant"
  if ! systemctl restart https-assistant.service; then
    mv -f -- "$PREFIX/bin/https-assistant.previous" "$PREFIX/bin/https-assistant"
    systemctl restart https-assistant.service || true
    echo 'Update failed; previous binary restored. Check journalctl.' >&2; exit 1
  fi
  # Type=simple being active is not sufficient: wait for the HTTP process.
  if ! wait_backend; then
    mv -f -- "$PREFIX/bin/https-assistant.previous" "$PREFIX/bin/https-assistant"
    systemctl restart https-assistant.service || true
    wait_backend || true
    echo 'New service failed HTTP readiness; previous binary restored.' >&2; exit 1
  fi
  echo 'Application updated. Settings and Caddy binary were not replaced; inspect the dashboard health.'
  exit 0
fi
[[ ! -e "$PREFIX" && ! -e "$STATE" && ! -e /etc/systemd/system/https-assistant.service && ! -e /etc/systemd/system/https-assistant-caddy.service ]] || { echo 'Existing installation found. Use --update; never overwrite data.' >&2; exit 1; }
if [[ -d /etc/caddy ]] || systemctl cat caddy.service >/dev/null 2>&1; then
  echo 'An existing Caddy installation was found. This installer does not take it over.' >&2; exit 1
fi
for program in curl tar ss sha256sum sha512sum runuser; do
  if ! command -v "$program" >/dev/null; then
    echo "Installing required OS tools (missing $program)."
    apt-get update
    apt-get install -y --no-install-recommends ca-certificates curl tar iproute2 coreutils util-linux
    break
  fi
done
if [[ -n $(ss -H -ltn '( sport = :80 or sport = :443 or sport = :9080 )') || -n $(ss -H -lun '( sport = :443 )') ]]; then
  echo 'Port 80, 443, or 9080 is already occupied. Stop/migrate the conflicting gateway yourself first.' >&2
  ss -ltnup '( sport = :80 or sport = :443 or sport = :9080 )'
  exit 1
fi
if ((INTERACTIVE)); then
  read -r -p "Administrator name [$USERNAME]: " ANSWER; USERNAME=${ANSWER:-$USERNAME}
  read -r -p "ACME contact email [$EMAIL] (optional): " ANSWER; EMAIL=${ANSWER:-$EMAIL}
  read -r -p "Management HTTPS domain [$DOMAIN] (optional, DNS must point here): " ANSWER; DOMAIN=${ANSWER:-$DOMAIN}
fi
WORK=$(mktemp -d /var/tmp/https-assistant-install.XXXXXXXX)
trap 'rm -rf -- "$WORK"' EXIT
if [[ -n $PASSWORD_FILE ]]; then
  [[ -f $PASSWORD_FILE && ! -L $PASSWORD_FILE ]] || { echo 'Password file must be a regular file.' >&2; exit 1; }
  PERMS=$(stat -c '%a' "$PASSWORD_FILE")
  (( (8#$PERMS & 077) == 0 )) || { echo 'Password file permissions must be 600 or more restrictive.' >&2; exit 1; }
  cp -- "$PASSWORD_FILE" "$WORK/password"
else
  ((INTERACTIVE)) || { echo 'Non-interactive installation requires --password-file.' >&2; exit 1; }
  read -r -s -p 'Administrator password (at least 12 characters): ' PASSWORD; printf '\n'
  read -r -s -p 'Repeat password: ' CONFIRM; printf '\n'
  [[ $PASSWORD == "$CONFIRM" ]] || { echo 'Passwords do not match.' >&2; exit 1; }
  printf '%s\n' "$PASSWORD" > "$WORK/password"
  unset PASSWORD CONFIRM
fi
# Official upstream release, version pinned. Checksums are SHA512 in Caddy v2.11.9.
ASSET="caddy_${VERSION_CADDY}_linux_${ARCH}.tar.gz"
BASE="https://github.com/caddyserver/caddy/releases/download/v${VERSION_CADDY}"
curl --fail --location --proto '=https' --tlsv1.2 --retry 3 "$BASE/caddy_${VERSION_CADDY}_checksums.txt" -o "$WORK/checksums.txt"
if [[ -n $CADDY_ARCHIVE ]]; then cp -- "$CADDY_ARCHIVE" "$WORK/$ASSET"; else curl --fail --location --proto '=https' --tlsv1.2 --retry 3 "$BASE/$ASSET" -o "$WORK/$ASSET"; fi
HASH=$(awk -v name="$ASSET" '$2==name || $2=="*"name {print $1}' "$WORK/checksums.txt")
[[ $HASH =~ ^[a-fA-F0-9]{128}$ ]] || { echo 'Official Caddy SHA512 checksum missing.' >&2; exit 1; }
printf '%s  %s\n' "$HASH" "$WORK/$ASSET" | sha512sum --check --status || { echo 'Caddy checksum mismatch.' >&2; exit 1; }
tar -xzf "$WORK/$ASSET" -C "$WORK" caddy LICENSE
# Validate all credentials, domain and options before creating persistent users/directories.
CHECK=(init --data-dir "$WORK/check-data" --username "$USERNAME" --password-stdin --listen 127.0.0.1:9080 --caddy-admin unix//run/https-assistant/caddy-admin.sock --caddy-data "$WORK/check-caddy")
[[ -z $EMAIL ]] || CHECK+=(--acme-email "$EMAIL")
[[ -z $DOMAIN ]] || CHECK+=(--management-domain "$DOMAIN")
"$ROOT/https-assistant" "${CHECK[@]}" < "$WORK/password"
if id "$ACCOUNT" >/dev/null 2>&1; then echo 'Reserved service account already exists; refusing to reuse it.' >&2; exit 1; fi
useradd --system --home-dir "$STATE" --shell /usr/sbin/nologin "$ACCOUNT"
install -d -m 0755 "$PREFIX/bin"
install -m 0755 "$ROOT/https-assistant" "$PREFIX/bin/https-assistant"
install -m 0755 "$WORK/caddy" "$PREFIX/bin/caddy"
install -d -m 0755 "$PREFIX/licenses"
install -m 0644 "$WORK/LICENSE" "$PREFIX/licenses/Caddy-LICENSE.txt"
install -d -m 0700 -o "$ACCOUNT" -g "$ACCOUNT" "$STATE" "$STATE/data" "$STATE/caddy"
install -d -m 0750 -o "$ACCOUNT" -g "$ACCOUNT" /var/log/https-assistant
INIT=(init --data-dir "$STATE/data" --username "$USERNAME" --password-stdin --listen 127.0.0.1:9080 --caddy-admin unix//run/https-assistant/caddy-admin.sock --caddy-data "$STATE/caddy")
[[ -z $EMAIL ]] || INIT+=(--acme-email "$EMAIL")
[[ -z $DOMAIN ]] || INIT+=(--management-domain "$DOMAIN")
runuser -u "$ACCOUNT" -- "$PREFIX/bin/https-assistant" "${INIT[@]}" < "$WORK/password"
runuser -u "$ACCOUNT" -- "$PREFIX/bin/https-assistant" render --data-dir "$STATE/data" > "$STATE/initial.json"
chown "$ACCOUNT:$ACCOUNT" "$STATE/initial.json"
chmod 0600 "$STATE/initial.json"
install -m 0644 "$ROOT/scripts/systemd/https-assistant.service" /etc/systemd/system/https-assistant.service
install -m 0644 "$ROOT/scripts/systemd/https-assistant-caddy.service" /etc/systemd/system/https-assistant-caddy.service
install -m 0644 "$ROOT/scripts/systemd/journald-https-assistant.conf" /etc/systemd/journald@https-assistant.conf
systemctl daemon-reload
systemctl enable --now https-assistant-caddy.service
systemctl enable --now https-assistant.service
systemctl is-active --quiet https-assistant-caddy.service
if ! wait_backend; then
  echo 'Installation files retained, but management HTTP did not become ready.' >&2
  echo 'Check: journalctl --namespace=https-assistant -u https-assistant.service -u https-assistant-caddy.service -n 100' >&2
  echo 'After correcting the reported error: systemctl restart https-assistant-caddy.service https-assistant.service' >&2
  exit 1
fi
printf '\nInstalled. Administrator: %s\n' "$USERNAME"
printf 'Password: the value you entered (not printed or logged).\n'
printf 'First access via SSH tunnel: ssh -L 9080:127.0.0.1:9080 YOUR_SSH_USER@SERVER_IP\n'
printf 'Then open http://127.0.0.1:9080 in your local browser.\n'
[[ -z $DOMAIN ]] || printf 'Management domain: https://%s (check DNS and certificate readiness before use).\n' "$DOMAIN"
printf 'Configure DNS credentials and sites in the dashboard. Do not expose port 9080 or the Caddy admin socket.\n'
