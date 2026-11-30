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

MODE=install
INTERACTIVE=1
DRY_RUN=0
usage() {
  cat <<'USAGE'
用法：sudo bash scripts/install.sh [--username admin] [--email mail@example.com]
       [--management-domain manage.example.com] [--password-file /root/admin-password]
       [--non-interactive] [--update] [--dry-run]
全新安装不会替换已有 Caddy，也不会占用已被使用的端口。
--update 更新本工具及内置 Caddy，保留设置、证书和站点。
安装包必须在 scripts/ 同级包含 https-assistant、caddy、licenses/ 和 SHA256SUMS。
USAGE
}
while (($#)); do
  case "$1" in
    --username|--email|--management-domain|--password-file)
      (($# >= 2)) || { usage; exit 2; }
      case "$1" in
        --username) USERNAME=$2;; --email) EMAIL=$2;; --management-domain) DOMAIN=$2;;
        --password-file) PASSWORD_FILE=$2;;
      esac; shift 2;;
    --non-interactive) INTERACTIVE=0; shift;;
    --update) MODE=update; shift;;
    --dry-run) DRY_RUN=1; shift;;
    -h|--help) usage; exit 0;;
    *) echo "未知参数： $1" >&2; exit 2;;
  esac
done
if ((DRY_RUN)); then
  printf '模式：%s；仅展示安装计划，不执行系统命令或下载。\n' "$MODE"
  printf '支持系统：Ubuntu 22.04/24.04 或 Debian 12，amd64/arm64，systemd。\n'
  printf '检查项目：安装包 SHA256、已有安装/Caddy、80/443/9080 端口和权限。\n'
  printf '网关：已审查的增强 Caddy %s，核对包内 SHA256；服务以 https-assistant 账号运行。\n' "$VERSION_CADDY"
  printf '路径：%s、%s；管理入口 127.0.0.1:9080；使用 Unix 管理套接字。\n' "$PREFIX" "$STATE"
  printf '安装期间不修改业务数据、容器、DNS 记录或防火墙。\n'
  exit 0
fi
[[ $EUID == 0 ]] || { echo '请以 root 身份运行，或使用 sudo。' >&2; exit 1; }
command -v flock >/dev/null || { echo '请先安装 util-linux（需要 flock 命令）。' >&2; exit 1; }
exec 9>/run/https-assistant-install.lock
flock -n 9 || { echo '已有安装或更新正在运行，请等待完成。' >&2; exit 1; }
[[ -r /etc/os-release ]] || { echo '需要使用带 systemd 的 Linux 系统。' >&2; exit 1; }
. /etc/os-release
case "$ID:$VERSION_ID" in ubuntu:22.04|ubuntu:24.04|debian:12) ;; *) echo '支持系统：Ubuntu 22.04/24.04、Debian 12。' >&2; exit 1;; esac
[[ -d /run/systemd/system ]] || { echo '需要在正在运行 systemd 的主机上执行。' >&2; exit 1; }
case "$(uname -m)" in x86_64) ARCH=amd64;; aarch64|arm64) ARCH=arm64;; *) echo '支持的处理器架构：amd64 和 arm64。' >&2; exit 1;; esac
[[ -f "$ROOT/https-assistant" && -f "$ROOT/SHA256SUMS" ]] || { echo '请先解压完整安装包；缺少程序或校验清单。' >&2; exit 1; }
# Check only this known filename, not arbitrary paths from a checksum list.
EXPECTED=$(awk '$2 == "https-assistant" || $2 == "*https-assistant" {print $1}' "$ROOT/SHA256SUMS")
[[ $EXPECTED =~ ^[a-fA-F0-9]{64}$ ]] || { echo '未找到唯一的本工具程序校验值。' >&2; exit 1; }
printf '%s  %s\n' "$EXPECTED" "$ROOT/https-assistant" | sha256sum --check --status || { echo '本工具程序 SHA256 校验失败。' >&2; exit 1; }
chmod 0755 "$ROOT/https-assistant"
printf '正在校验本工具程序版本：\n'
"$ROOT/https-assistant" version
[[ -f "$ROOT/caddy" && -f "$ROOT/licenses/Caddy-LICENSE.txt" ]] || { echo '缺少内置增强 Caddy 或许可证文件。' >&2; exit 1; }
EXPECTED_CADDY=$(awk '$2 == "caddy" || $2 == "*caddy" {print $1}' "$ROOT/SHA256SUMS")
[[ $EXPECTED_CADDY =~ ^[a-fA-F0-9]{64}$ ]] || { echo '未找到唯一的 Caddy 校验值。' >&2; exit 1; }
printf '%s  %s\n' "$EXPECTED_CADDY" "$ROOT/caddy" | sha256sum --check --status || { echo 'Caddy SHA256 校验失败。' >&2; exit 1; }
chmod 0755 "$ROOT/caddy"
printf '正在校验 Caddy 版本：\n'
"$ROOT/caddy" version
wait_gateway() {
  for ((attempt=0; attempt<30; attempt++)); do
    if systemctl is-active --quiet https-assistant-caddy.service && curl --fail --silent --max-time 2 --unix-socket /run/https-assistant/caddy-admin.sock http://localhost/https-assistant/renew | grep -q '"forceRenew":true'; then return 0; fi
    sleep 1
  done
  return 1
}
wait_backend() {
  for ((attempt=0; attempt<30; attempt++)); do
    if systemctl is-active --quiet https-assistant.service && curl --fail --silent --max-time 2 http://127.0.0.1:9080/api/session >/dev/null; then return 0; fi
    sleep 1
  done
  return 1
}
# Persistent management command: ownership checks precede any service changes.
COMMAND_LINK=/usr/local/bin/https
COMMAND_TARGET="$PREFIX/bin/https"
COMMAND_MARKER='# https-assistant-owned-command-v1'
command_had_target=0
command_created_link=0
command_changed=0
check_command_paths() {
 local path perms mask
 for path in /opt "$PREFIX" "$PREFIX/bin" /usr /usr/local /usr/local/bin; do
  if [[ -e $path || -L $path ]]; then
   [[ -d $path && ! -L $path && $(stat -c '%u' "$path") == 0 ]] || { echo "命令目录不安全：$path" >&2; return 1; }
   perms=$(stat -c '%a' "$path")
   # Existing system installation directories trust their administrator group.
   # Our private program directories must not be writable by that group.
   mask=002
   [[ $path != "$PREFIX" && $path != "$PREFIX/bin" ]] || mask=022
   (( (8#$perms & 8#$mask) == 0 )) || { echo "命令目录写入权限不安全：$path" >&2; return 1; }
  fi
 done
 if [[ -e $COMMAND_TARGET || -L $COMMAND_TARGET ]]; then
  [[ -f $COMMAND_TARGET && ! -L $COMMAND_TARGET && $(stat -c '%u' "$COMMAND_TARGET") == 0 ]] && grep -qxF "$COMMAND_MARKER" "$COMMAND_TARGET" || { echo 'https 目标不是本工具拥有的普通文件，未覆盖。' >&2; return 1; }
  perms=$(stat -c '%a' "$COMMAND_TARGET")
  (( (8#$perms & 022) == 0 )) || { echo 'https 目标权限不安全。' >&2; return 1; }
  command_had_target=1
 fi
 if [[ -e $COMMAND_LINK || -L $COMMAND_LINK ]]; then
  [[ -L $COMMAND_LINK && $(readlink "$COMMAND_LINK") == "$COMMAND_TARGET" && $command_had_target == 1 ]] || { echo '/usr/local/bin/https 已被其他程序占用，未覆盖。' >&2; return 1; }
 fi
 [[ -f "$ROOT/scripts/bootstrap.sh" ]] && grep -qxF "$COMMAND_MARKER" "$ROOT/scripts/bootstrap.sh" || { echo '安装包缺少有效的 https 管理脚本。' >&2; return 1; }
 for path in "$COMMAND_TARGET.new" "$COMMAND_TARGET.previous"; do
  [[ ! -e $path && ! -L $path ]] || { echo "命令临时路径已存在，请核查：$path" >&2; return 1; }
 done
}
rollback_command() {
 local failed=0
 if ((command_created_link)); then rm -f -- "$COMMAND_LINK" || failed=1; fi
 if ((command_changed)); then
  if ((command_had_target)); then
   # Keep the sole recovery copy if restoration fails.
   mv -f -- "$COMMAND_TARGET.previous" "$COMMAND_TARGET" || failed=1
  else
   rm -f -- "$COMMAND_TARGET" || failed=1
  fi
 else
  rm -f -- "$COMMAND_TARGET.previous" || failed=1
 fi
 rm -f -- "$COMMAND_TARGET.new" || failed=1
 return "$failed"
}
install_command() {
 if [[ ! -d /usr/local/bin ]]; then install -d -m 0755 /usr/local/bin || return 1; fi
 if ((command_had_target)); then install -m 0755 "$COMMAND_TARGET" "$COMMAND_TARGET.previous" || return 1; fi
 install -m 0755 -o root -g root "$ROOT/scripts/bootstrap.sh" "$COMMAND_TARGET.new" || return 1
 mv -f -- "$COMMAND_TARGET.new" "$COMMAND_TARGET" || return 1
 command_changed=1
 if [[ ! -L $COMMAND_LINK ]]; then
  ln -s -- "$COMMAND_TARGET" "$COMMAND_LINK" || return 1
  command_created_link=1
 fi
}
check_command_paths
if [[ $MODE == update ]]; then
  [[ -f "$STATE/data/config.json" && -f "$PREFIX/bin/https-assistant" && -f /etc/systemd/system/https-assistant.service ]] || { echo '未找到由本工具管理的现有安装，无法更新。' >&2; exit 1; }
  [[ -f "$PREFIX/bin/caddy" ]] || { echo '缺少由本工具管理的 Caddy 程序。' >&2; exit 1; }
  for binary in https-assistant caddy; do
    install -m 0755 "$PREFIX/bin/$binary" "$PREFIX/bin/$binary.previous"
    install -m 0755 "$ROOT/$binary" "$PREFIX/bin/$binary.new"
  done
  rollback_update() {
    trap - ERR INT TERM
    if ! rollback_command; then echo 'https 命令回退未完成，请保留 .previous 文件并人工检查；继续恢复后台与网关。' >&2; fi
    for binary in https-assistant caddy; do mv -f -- "$PREFIX/bin/$binary.previous" "$PREFIX/bin/$binary"; done
    systemctl restart https-assistant-caddy.service || true
    systemctl restart https-assistant.service || true
    gateway_restored=0
    for ((attempt=0; attempt<30; attempt++)); do
      if systemctl is-active --quiet https-assistant-caddy.service && curl --fail --silent --max-time 2 --unix-socket /run/https-assistant/caddy-admin.sock http://localhost/config/ >/dev/null; then gateway_restored=1; break; fi
      sleep 1
    done
    backend_restored=0
    if wait_backend; then backend_restored=1; fi
    printf '回退健康检查：gateway=%s backend=%s（1=就绪，0=需要排查）。\n' "$gateway_restored" "$backend_restored" >&2
    echo '更新失败；已恢复上一版本的本工具和 Caddy 程序，请通过 journalctl 查看日志。' >&2
    exit 1
  }
  trap rollback_update ERR INT TERM
  for binary in https-assistant caddy; do mv -f -- "$PREFIX/bin/$binary.new" "$PREFIX/bin/$binary"; done
  systemctl restart https-assistant-caddy.service
  wait_gateway
  systemctl restart https-assistant.service
  wait_backend
  install_command
  rm -f -- "$COMMAND_TARGET.previous"
  trap - ERR INT TERM
  install -d -m 0755 "$PREFIX/licenses"
  cp -r "$ROOT/licenses/." "$PREFIX/licenses/"
  echo '本工具与 Caddy 已更新，设置、证书和站点已保留。'

  exit 0
fi
[[ ! -e "$PREFIX" && ! -e "$STATE" && ! -e /etc/systemd/system/https-assistant.service && ! -e /etc/systemd/system/https-assistant-caddy.service ]] || { echo '发现已有安装，请使用 --update 更新；不会覆盖现有数据。' >&2; exit 1; }
if [[ -d /etc/caddy ]] || systemctl cat caddy.service >/dev/null 2>&1; then
  echo '发现已有 Caddy 安装，本安装器不会接管；请先自行安排迁移。' >&2; exit 1
fi
for program in curl tar ss sha256sum sha512sum runuser; do
  if ! command -v "$program" >/dev/null; then
    echo "正在安装必需的系统工具（缺少 $program）。"
    apt-get update
    apt-get install -y --no-install-recommends ca-certificates curl tar iproute2 coreutils util-linux
    break
  fi
done
if [[ -n $(ss -H -ltn '( sport = :80 or sport = :443 or sport = :9080 )') || -n $(ss -H -lun '( sport = :443 )') ]]; then
  echo '80、443 或 9080 端口已被占用，请先自行停止或迁移冲突的网关。' >&2
  ss -ltnup '( sport = :80 or sport = :443 or sport = :9080 )'
  exit 1
fi
if ((INTERACTIVE)); then
  read -r -p "管理员名（直接回车使用默认值 $USERNAME）：" ANSWER; USERNAME=${ANSWER:-$USERNAME}
  if [[ -z $EMAIL ]]; then
    read -r -p "证书联系邮箱（可选，直接回车跳过）：" ANSWER
  else
    read -r -p "证书联系邮箱（直接回车保留当前值 $EMAIL）：" ANSWER
  fi
  EMAIL=${ANSWER:-$EMAIL}
  if [[ -z $DOMAIN ]]; then
    read -r -p "管理 HTTPS 域名（可选，直接回车跳过，稍后通过 SSH 隧道访问；填写时 DNS 须指向本机）：" ANSWER
  else
    read -r -p "管理 HTTPS 域名（直接回车保留当前值 $DOMAIN；DNS 须指向本机）：" ANSWER
  fi
  DOMAIN=${ANSWER:-$DOMAIN}
fi
WORK=$(mktemp -d /var/tmp/https-assistant-install.XXXXXXXX)
trap 'rm -rf -- "$WORK"' EXIT
if [[ -n $PASSWORD_FILE ]]; then
  [[ -f $PASSWORD_FILE && ! -L $PASSWORD_FILE ]] || { echo '密码文件必须是普通文件，不能是符号链接。' >&2; exit 1; }
  PERMS=$(stat -c '%a' "$PASSWORD_FILE")
  (( (8#$PERMS & 077) == 0 )) || { echo '密码文件权限必须为 600 或更严格。' >&2; exit 1; }
  cp -- "$PASSWORD_FILE" "$WORK/password"
else
  ((INTERACTIVE)) || { echo '非交互安装必须通过 --password-file 提供密码文件。' >&2; exit 1; }
  read -r -s -p '管理员密码（必填，至少 12 字符，输入时不显示字符）：' PASSWORD; printf '\n'
  read -r -s -p '再次输入管理员密码（必填，输入时不显示字符）：' CONFIRM; printf '\n'
  [[ $PASSWORD == "$CONFIRM" ]] || { echo '两次输入的密码不一致。' >&2; exit 1; }
  printf '%s\n' "$PASSWORD" > "$WORK/password"
  unset PASSWORD CONFIRM
fi
# Validate all credentials, domain and options before creating persistent users/directories.
CHECK=(init --data-dir "$WORK/check-data" --username "$USERNAME" --password-stdin --listen 127.0.0.1:9080 --caddy-admin unix//run/https-assistant/caddy-admin.sock --caddy-data "$WORK/check-caddy")
[[ -z $EMAIL ]] || CHECK+=(--acme-email "$EMAIL")
[[ -z $DOMAIN ]] || CHECK+=(--management-domain "$DOMAIN")
"$ROOT/https-assistant" "${CHECK[@]}" < "$WORK/password"
if id "$ACCOUNT" >/dev/null 2>&1; then echo '专用服务账号已存在，为保护现有安装，不会复用该账号。' >&2; exit 1; fi
useradd --system --home-dir "$STATE" --shell /usr/sbin/nologin "$ACCOUNT"
install -d -m 0755 "$PREFIX/bin"
install -m 0755 "$ROOT/https-assistant" "$PREFIX/bin/https-assistant"
install -m 0755 "$ROOT/caddy" "$PREFIX/bin/caddy"
install -d -m 0755 "$PREFIX/licenses"
cp -r "$ROOT/licenses/." "$PREFIX/licenses/"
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
if ! wait_gateway; then echo "Caddy 增强功能尚未就绪，请查看服务日志。" >&2; exit 1; fi
if ! wait_backend; then
  echo '安装文件已保留，但管理 HTTP 服务尚未就绪。' >&2
  echo '查看日志：journalctl --namespace=https-assistant -u https-assistant.service -u https-assistant-caddy.service -n 100' >&2
  echo '修正日志中的错误后执行：systemctl restart https-assistant-caddy.service https-assistant.service' >&2
  exit 1
fi
if ! install_command; then rollback_command || echo 'https 命令清理未完成，请人工检查。' >&2; echo 'https 命令安装失败；服务文件已保留，请排查后更新。' >&2; exit 1; fi
rm -f -- "$COMMAND_TARGET.previous"
printf '以后输入 https 即可打开管理菜单；https --help 查看用法。\n'
printf '\n安装完成。管理员：%s\n' "$USERNAME"
printf '密码：使用刚才输入的密码（不会输出或写入日志）。\n'
printf '首次访问请建立 SSH 隧道（将账号和 IP 替换为实际值）：ssh -L 9080:127.0.0.1:9080 你的SSH账号@服务器IP\n'
printf '随后在自己电脑的浏览器打开 http://127.0.0.1:9080。\n'
[[ -z $DOMAIN ]] || printf '管理域名：https://%s（使用前请确认 DNS 和证书已就绪）。\n' "$DOMAIN"
printf '请在管理页面配置 DNS 凭据和站点。不要向公网开放 9080 端口或 Caddy 管理套接字。\n'
