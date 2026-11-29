#!/usr/bin/env bash
set -Eeuo pipefail
[[ $EUID == 0 ]] || { echo 'Run with sudo/root.' >&2; exit 1; }
[[ ${1:-} == --confirm ]] || { echo 'Usage: sudo bash scripts/uninstall.sh --confirm'; echo 'Removes only this tool services and binaries. Site HTTPS stops; backend applications/data remain.'; echo 'Preserves /var/lib/https-assistant, certificates, service account and logs for recovery.'; exit 2; }
[[ -f /etc/systemd/system/https-assistant.service && -f /etc/systemd/system/https-assistant-caddy.service ]] || { echo 'Managed installation not found; nothing removed.' >&2; exit 1; }
systemctl disable --now https-assistant.service https-assistant-caddy.service
rm -f -- /etc/systemd/system/https-assistant.service /etc/systemd/system/https-assistant-caddy.service
systemctl daemon-reload
# Exact owned executable files only: no wildcard deletion or volume/container operations.
rm -f -- /opt/https-assistant/bin/https-assistant /opt/https-assistant/bin/https-assistant.previous /opt/https-assistant/bin/caddy
rm -f -- /opt/https-assistant/licenses/Caddy-LICENSE.txt
rmdir -- /opt/https-assistant/bin /opt/https-assistant/licenses /opt/https-assistant 2>/dev/null || true
echo 'Removed gateway and management services. Retained data/configuration/certificates and backend applications.'
