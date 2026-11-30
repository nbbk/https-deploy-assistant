#!/usr/bin/env bash
# https-assistant-owned-command-v1
# Downloads a versioned public GitHub release and verifies its published checksum.
set -Eeuo pipefail
umask 077
REPO=${HTTPS_ASSISTANT_REPO:-nbbk/https-deploy-assistant}
VERSION=${HTTPS_ASSISTANT_VERSION:-0.3.2}
MODE=menu
usage() { printf '%s\n' '用法：bash bootstrap.sh --repo OWNER/REPO [--version 0.3.2] [install|update|status|uninstall|ports|domain] [-- 安装选项]；动作：install 安装、update 更新、status 查看状态、uninstall 卸载；省略动作进入中文菜单。'; }
ARGS=()
while (($#)); do
 case "$1" in
 --repo) REPO=${2:?缺少仓库参数}; shift 2;;
 --version) VERSION=${2:?缺少版本参数}; shift 2;;
 install|update|status|uninstall|ports|domain) MODE=$1; shift;;
 --) shift; ARGS=("$@"); break;;
 -h|--help) usage; exit 0;;
 *) usage >&2; exit 2;;
 esac
done
[[ $REPO =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ && $REPO != *..* ]] || { echo '请使用 --repo OWNER/REPO 指定已发布安装包的仓库。' >&2; exit 2; }
VERSION=${VERSION#v}
[[ $VERSION =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9.-]+)?$ ]] || { echo '发布版本号无效。' >&2; exit 2; }
[[ $(uname -s) == Linux ]] || { echo '请在 Linux 服务器上运行。' >&2; exit 1; }
case "$(uname -m)" in x86_64) ARCH=amd64;; aarch64|arm64) ARCH=arm64;; *) echo '不支持此处理器架构。' >&2; exit 1;; esac
ports_menu() {
 [[ $EUID == 0 ]] || { echo '端口管理请以 root 身份运行，或使用 sudo。' >&2; return 1; }
 local ufw_active=0 fire_active=0 backend zone= choice ports first last protocol answer p zones_text
 local -a zones protocols
 if command -v ufw >/dev/null && LC_ALL=C ufw status 2>/dev/null | grep -Eq '^Status:[[:space:]]+active[[:space:]]*$'; then ufw_active=1; fi
 if command -v firewall-cmd >/dev/null && firewall-cmd --state >/dev/null 2>&1; then fire_active=1; fi
 if ((ufw_active && fire_active)); then echo 'UFW 和 firewalld 同时活跃，存在冲突；请先自行确定使用哪个管理器。' >&2; return 1; fi
 if ((!ufw_active && !fire_active)); then echo '未检测到支持的活跃防火墙管理器（UFW/firewalld）；仍可能存在 nftables/iptables 规则，请按文档手动处理。不会自动安装或启用防火墙。' >&2; return 1; fi
 [[ -r /dev/tty ]] || { echo '端口管理需要交互终端。' >&2; return 2; }
 backend=UFW
 if ((fire_active)); then
  backend=firewalld
  zones_text=$(firewall-cmd --get-active-zones) || return 1
  mapfile -t zones < <(printf '%s\n' "$zones_text" | awk '/^[^[:space:]]/ {print $1}')
  ((${#zones[@]})) || { echo '未检测到活跃 zone，请先确定接口所属区域，再开放端口。' >&2; return 1; }
  printf '活跃防火墙区域：\n'
  for ((p=0; p<${#zones[@]}; p++)); do printf '%s) %s\n' "$((p+1))" "${zones[p]}"; done
  choice=1
  if ((${#zones[@]}>1)); then read -r -p '请选择 zone 编号（回车使用 1）：' choice </dev/tty || return 0; choice=${choice:-1}; fi
  [[ $choice =~ ^[1-9][0-9]{0,3}$ ]] && ((choice<=${#zones[@]})) || { echo '区域选择无效。' >&2; return 2; }
  zone=${zones[choice-1]}
 fi
 printf '1) 开放单个端口  2) 开放端口范围  3) 开放全部端口（1-65535）  0) 退出\n'
 read -r -p '请选择 0-3（必填，无默认值）：' choice </dev/tty || return 0
 case "$choice" in
  0) return 0;;
  1) read -r -p '请输入端口（1-65535，必填）：' ports </dev/tty || return 0;;
  2) read -r -p '请输入端口范围（例如 8000-8010，必填）：' ports </dev/tty || return 0;;
  3) ports=1-65535;;
  *) echo '选择无效。' >&2; return 2;;
 esac
 if [[ $choice == 1 ]]; then
  [[ $ports =~ ^[0-9]{1,5}$ ]] || { echo '端口无效。' >&2; return 2; }
  first=$((10#$ports)); last=$first
 else
  [[ $ports =~ ^([0-9]{1,5})-([0-9]{1,5})$ ]] || { echo '端口范围无效。' >&2; return 2; }
  first=$((10#${BASH_REMATCH[1]})); last=$((10#${BASH_REMATCH[2]}))
 fi
 ((first>=1 && last<=65535 && first<=last)) || { echo '端口须在 1-65535 内，范围必须正序。' >&2; return 2; }
 ports=$first; ((first==last)) || ports="$first-$last"
 read -r -p '协议：1) TCP  2) UDP  3) 两者（直接回车使用 3，即 TCP 和 UDP）：' protocol </dev/tty || return 0
 protocol=${protocol:-3}
 case "$protocol" in 1) protocols=(tcp);; 2) protocols=(udp);; 3) protocols=(tcp udp);; *) echo '协议选择无效。' >&2; return 2;; esac
 printf '将开放主机防火墙：%s；zone：%s；端口：%s；协议：%s。\n' "$backend" "${zone:-不适用}" "$ports" "${protocols[*]}"
 echo '此操作不修改监听地址，也不包含云安全组；云安全组需在云平台另行配置。'
 if ((first==1 && last==65535)); then
  read -r -p '这将允许所选协议的全部 1-65535 端口入站，扩大暴露范围。确认请输入 yes（其他输入取消）：' answer </dev/tty || return 0
 else
  read -r -p '确认开放请输入 yes（其他输入取消）：' answer </dev/tty || return 0
 fi
 [[ $answer == yes ]] || { echo '已取消。'; return 0; }
 for p in "${protocols[@]}"; do
  if ((ufw_active)); then
   if ! ufw prepend allow "${ports/-/:}/$p"; then echo '开放失败；此前成功的规则可能已生效，请检查防火墙。' >&2; return 1; fi
  else
   if ! firewall-cmd --zone="$zone" --add-port="$ports/$p"; then echo '运行时规则失败；此前成功的规则可能已生效，请检查防火墙。' >&2; return 1; fi
   if ! firewall-cmd --permanent --zone="$zone" --add-port="$ports/$p"; then echo '永久规则失败；运行时规则已生效，重启后可能丢失，请检查防火墙。' >&2; return 1; fi
  fi
 done
 echo '所选端口规则已添加；实际可达性还取决于监听服务、区域/接口和云安全组。'
}
if [[ $MODE == menu ]]; then
 [[ -r /dev/tty ]] || { echo '当前没有可交互终端，请明确指定 install、update、status、uninstall、ports 或 domain。' >&2; exit 2; }
 printf '当前安装/更新目标版本：%s（可通过 --version 指定其他已发布版本）\n' "$VERSION" >/dev/tty
 printf '1) 安装  2) 更新  3) 查看状态  4) 卸载（保留配置）  5) 端口管理  6) 设置/修改管理域名  0) 退出\n' >/dev/tty
 read -r -p '请输入 0-6 选择操作（必填，无默认值）：' choice </dev/tty || exit 0
 case "$choice" in 1) MODE=install;; 2) MODE=update;; 3) MODE=status;; 4) MODE=uninstall;; 5) MODE=ports;; 6) MODE=domain;; 0) exit 0;; *) echo '选择无效，请输入 0-6。' >&2; exit 2;; esac
fi
domain_menu() (
 [[ $EUID == 0 ]] || { echo '管理域名设置请使用 sudo https domain。' >&2; exit 1; }
 [[ -x /opt/https-assistant/bin/https-assistant && -f /var/lib/https-assistant/data/config.json ]] || { echo '请先安装本工具。' >&2; exit 1; }
 local installed_version
 installed_version=$(/opt/https-assistant/bin/https-assistant version) || exit 1
 case "$installed_version" in 0.[012].*|0.3.0|0.3.1) echo '管理域名设置需要 0.3.2 或更新版本，请先运行 https update。' >&2; exit 1;; esac
 exec 9>/run/https-assistant-install.lock
 flock -n 9 || { echo '已有安装、更新或域名设置正在执行。' >&2; exit 1; }
 restart_backend() {
  local result=$?
  trap - EXIT INT TERM
  if ! systemctl start https-assistant.service; then
   echo '管理后台启动失败，请查看 journalctl --namespace=https-assistant -u https-assistant.service；Caddy业务代理未停止。' >&2
   exit 1
  fi
  local attempt
  for ((attempt=0; attempt<30; attempt++)); do
   if curl --fail --silent --max-time 2 http://127.0.0.1:9080/api/session >/dev/null; then exit "$result"; fi
   sleep 1
  done
  echo '管理后台尚未就绪，请检查服务日志；Caddy业务代理继续运行。' >&2
  exit 1
 }
 trap restart_backend EXIT
 trap 'exit 130' INT
 trap 'exit 143' TERM
 echo '管理后台将短暂停止；Caddy业务代理继续运行，SSH隧道配置保留。'
 systemctl stop https-assistant.service
 runuser -u https-assistant -- /opt/https-assistant/bin/https-assistant management-domain --data-dir /var/lib/https-assistant/data
)
if [[ $MODE == domain ]]; then domain_menu; exit $?; fi
if [[ $MODE == ports ]]; then ports_menu; exit $?; fi
if [[ $MODE == status ]]; then
 result=0
 for service in https-assistant https-assistant-caddy; do
  state=$(systemctl is-active "$service.service" 2>/dev/null) || true
  case "$state" in active) label=运行中;; failed) label=失败; result=3;; inactive) label=未运行; result=3;; *) label=未运行或未安装; result=3;; esac
  printf '%s：%s\n' "$service" "$label"
 done
 if ((result)); then echo '查看原始故障日志：journalctl --namespace=https-assistant -u https-assistant.service -u https-assistant-caddy.service -n 100'; fi
 exit "$result"
fi
[[ $EUID == 0 ]] || { echo '请以 root 身份运行，或使用 sudo。' >&2; exit 1; }
if ! command -v curl >/dev/null || ! command -v sha256sum >/dev/null; then
 [[ -r /etc/os-release ]] || exit 1
 OS_RELEASE_ID=$( . /etc/os-release; printf "%s:%s" "$ID" "$VERSION_ID" )
 case "$OS_RELEASE_ID" in ubuntu:22.04|ubuntu:24.04|debian:12) ;; *) echo '支持系统：Ubuntu 22.04/24.04、Debian 12。' >&2; exit 1;; esac
 echo '正在安装下载和校验所需的系统工具……'
 apt-get update
 apt-get install -y --no-install-recommends ca-certificates curl coreutils tar
fi
WORK=$(mktemp -d "${TMPDIR:-/tmp}/https-bootstrap.XXXXXXXX")
trap 'rm -rf -- "$WORK"' EXIT
NAME="https-deploy-assistant-$VERSION-linux-$ARCH"
BASE="https://github.com/$REPO/releases/download/v$VERSION"
printf '正在下载安装包（版本 %s，架构 %s）……\n' "$VERSION" "$ARCH"
curl --silent --show-error --proto '=https' --tlsv1.2 --fail --location --retry 2 --connect-timeout 15 --max-time 600 "$BASE/$NAME.tar.gz" -o "$WORK/package.tar.gz"
curl --silent --show-error --proto '=https' --tlsv1.2 --fail --location --retry 2 --connect-timeout 15 --max-time 60 "$BASE/SHA256SUMS" -o "$WORK/SHA256SUMS"
echo '正在校验安装包 SHA256……'
EXPECTED=$(awk -v file="$NAME.tar.gz" '$2 == file {print $1}' "$WORK/SHA256SUMS")
[[ $EXPECTED =~ ^[a-fA-F0-9]{64}$ ]] || { echo '安装包校验值缺失或重复。' >&2; exit 1; }
printf '%s  %s\n' "$EXPECTED" "$WORK/package.tar.gz" | sha256sum --check --status || { echo '安装包 SHA256 校验失败。' >&2; exit 1; }
# The checksum authenticates against the release publisher; it is not a detached signature.
# Require every archive member inside the expected package directory before extraction.
tar -tzf "$WORK/package.tar.gz" > "$WORK/members"
while IFS= read -r path; do
 [[ $path == "$NAME" || $path == "$NAME/" || $path == "$NAME/"* ]] && [[ /$path/ != */../* ]] || { echo '安装包包含非预期路径，已停止解压。' >&2; exit 1; }
done < "$WORK/members"
tar --extract --gzip --file "$WORK/package.tar.gz" --directory "$WORK" --no-same-owner
case "$MODE" in
 install) echo '正在开始安装，请按中文提示填写……'; bash "$WORK/$NAME/scripts/install.sh" "${ARGS[@]}";;
 update) echo '正在开始更新，保留现有设置、证书和站点……'; bash "$WORK/$NAME/scripts/install.sh" --update "${ARGS[@]}";;
 uninstall)
  [[ -r /dev/tty ]] || { echo '卸载需要在交互终端中确认。' >&2; exit 2; }
  read -r -p '卸载将停止网关并移除程序，保留配置和业务数据。确认卸载请输入 yes（其他输入取消）：' answer </dev/tty
  [[ $answer == yes ]] || exit 0
  bash "$WORK/$NAME/scripts/uninstall.sh" --confirm;;
esac
