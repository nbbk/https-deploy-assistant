#!/usr/bin/env bash
# Downloads a versioned public GitHub release and verifies its published checksum.
set -Eeuo pipefail
umask 077
REPO=${HTTPS_ASSISTANT_REPO:-nbbk/https-deploy-assistant}
VERSION=${HTTPS_ASSISTANT_VERSION:-0.3.0}
MODE=menu
usage() { printf '%s\n' 'Usage: bash bootstrap.sh --repo OWNER/REPO [--version 0.3.0] [install|update|status|uninstall] [-- installer-options]'; }
ARGS=()
while (($#)); do
 case "$1" in
 --repo) REPO=${2:?repository required}; shift 2;;
 --version) VERSION=${2:?version required}; shift 2;;
 install|update|status|uninstall) MODE=$1; shift;;
 --) shift; ARGS=("$@"); break;;
 -h|--help) usage; exit 0;;
 *) usage >&2; exit 2;;
 esac
done
[[ $REPO =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ && $REPO != *..* ]] || { echo 'Specify the published repository using --repo OWNER/REPO.' >&2; exit 2; }
VERSION=${VERSION#v}
[[ $VERSION =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9.-]+)?$ ]] || { echo 'Invalid release version.' >&2; exit 2; }
[[ $(uname -s) == Linux ]] || { echo 'Run on a Linux server.' >&2; exit 1; }
case "$(uname -m)" in x86_64) ARCH=amd64;; aarch64|arm64) ARCH=arm64;; *) echo 'Unsupported CPU architecture.' >&2; exit 1;; esac
if [[ $MODE == menu ]]; then
 [[ -r /dev/tty ]] || { echo 'Choose install/update/status/uninstall explicitly.' >&2; exit 2; }
 printf '1) 安装  2) 更新  3) 查看状态  4) 卸载（保留配置）\n' >/dev/tty
 read -r -p '选择 [1-4]: ' choice </dev/tty
 case "$choice" in 1) MODE=install;; 2) MODE=update;; 3) MODE=status;; 4) MODE=uninstall;; *) exit 2;; esac
fi
if [[ $MODE == status ]]; then systemctl status https-assistant.service https-assistant-caddy.service --no-pager; exit $?; fi
[[ $EUID == 0 ]] || { echo 'Run with sudo/root.' >&2; exit 1; }
if ! command -v curl >/dev/null || ! command -v sha256sum >/dev/null; then
 [[ -r /etc/os-release ]] || exit 1
 OS_RELEASE_ID=$( . /etc/os-release; printf "%s:%s" "$ID" "$VERSION_ID" )
 case "$OS_RELEASE_ID" in ubuntu:22.04|ubuntu:24.04|debian:12) ;; *) echo 'Supported: Ubuntu22.04/24.04, Debian12.' >&2; exit 1;; esac
 apt-get update
 apt-get install -y --no-install-recommends ca-certificates curl coreutils tar
fi
WORK=$(mktemp -d "${TMPDIR:-/tmp}/https-bootstrap.XXXXXXXX")
trap 'rm -rf -- "$WORK"' EXIT
NAME="https-deploy-assistant-$VERSION-linux-$ARCH"
BASE="https://github.com/$REPO/releases/download/v$VERSION"
curl --proto '=https' --tlsv1.2 --fail --location --retry 2 --connect-timeout 15 --max-time 600 "$BASE/$NAME.tar.gz" -o "$WORK/package.tar.gz"
curl --proto '=https' --tlsv1.2 --fail --location --retry 2 --connect-timeout 15 --max-time 60 "$BASE/SHA256SUMS" -o "$WORK/SHA256SUMS"
EXPECTED=$(awk -v file="$NAME.tar.gz" '$2 == file {print $1}' "$WORK/SHA256SUMS")
[[ $EXPECTED =~ ^[a-fA-F0-9]{64}$ ]] || { echo 'Missing or duplicate package checksum.' >&2; exit 1; }
printf '%s  %s\n' "$EXPECTED" "$WORK/package.tar.gz" | sha256sum --check --status || { echo 'Package checksum failed.' >&2; exit 1; }
# The checksum authenticates against the release publisher; it is not a detached signature.
# Require every archive member inside the expected package directory before extraction.
tar -tzf "$WORK/package.tar.gz" > "$WORK/members"
while IFS= read -r path; do
 [[ $path == "$NAME" || $path == "$NAME/" || $path == "$NAME/"* ]] && [[ /$path/ != */../* ]] || { echo 'Unexpected archive path.' >&2; exit 1; }
done < "$WORK/members"
tar --extract --gzip --file "$WORK/package.tar.gz" --directory "$WORK" --no-same-owner
case "$MODE" in
 install) bash "$WORK/$NAME/scripts/install.sh" "${ARGS[@]}";;
 update) bash "$WORK/$NAME/scripts/install.sh" --update "${ARGS[@]}";;
 uninstall)
  [[ -r /dev/tty ]] || { echo 'Uninstall requires an interactive terminal.' >&2; exit 2; }
  read -r -p '停止网关并卸载程序，保留配置和业务数据？输入 yes: ' answer </dev/tty
  [[ $answer == yes ]] || exit 0
  bash "$WORK/$NAME/scripts/uninstall.sh" --confirm;;
esac
