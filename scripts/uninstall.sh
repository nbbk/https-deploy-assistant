#!/usr/bin/env bash
set -Eeuo pipefail
[[ $EUID == 0 ]] || { echo '请以 root 身份运行，或使用 sudo。' >&2; exit 1; }
[[ ${1:-} == --confirm ]] || { echo '用法：sudo bash scripts/uninstall.sh --confirm'; echo '仅移除本工具的服务和程序，站点 HTTPS 将停止；后端应用及业务数据保留。'; echo '保留 /var/lib/https-assistant、证书、服务账号和日志，以便恢复。'; exit 2; }
[[ -f /etc/systemd/system/https-assistant.service && -f /etc/systemd/system/https-assistant-caddy.service ]] || { echo '未找到由本工具管理的安装，未删除任何内容。' >&2; exit 1; }
systemctl disable --now https-assistant.service https-assistant-caddy.service
rm -f -- /etc/systemd/system/https-assistant.service /etc/systemd/system/https-assistant-caddy.service
systemctl daemon-reload
# Only remove our exact link and marked regular script.
COMMAND_TARGET=/opt/https-assistant/bin/https
if [[ -f $COMMAND_TARGET && ! -L $COMMAND_TARGET ]] && grep -qxF '# https-assistant-owned-command-v1' "$COMMAND_TARGET"; then
 if [[ -L /usr/local/bin/https && $(readlink /usr/local/bin/https) == "$COMMAND_TARGET" ]]; then rm -f -- /usr/local/bin/https; fi
 rm -f -- "$COMMAND_TARGET"
fi
# Exact owned executable files only: no wildcard deletion or volume/container operations.
rm -f -- /opt/https-assistant/bin/https-assistant /opt/https-assistant/bin/https-assistant.previous /opt/https-assistant/bin/caddy
rm -f -- /opt/https-assistant/licenses/Caddy-LICENSE.txt
rmdir -- /opt/https-assistant/bin /opt/https-assistant/licenses /opt/https-assistant 2>/dev/null || true
echo '网关和管理服务已移除，数据、配置、证书及后端应用已保留。'
