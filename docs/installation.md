# 安装、首次登录与升级

## 支持范围

首版支持 Ubuntu 22.04/24.04、Debian 12 的原生 systemd 安装，CPU 为 amd64 或 arm64。Windows 二进制供开发和测试，不提供 Windows 服务安装。无需宝塔、Docker 或 Node.js。

需要独占 TCP 80/443、UDP 443，管理端口 9080 仅绑定 127.0.0.1。原宝塔 Nginx、Apache 或另一套 Caddy 如占用这些端口，安装器会退出并列出占用。先安排网关迁移；不要直接停止仍在服务其他项目的反向代理。

v0.3安装包包含本工具、网页、教程与增强Caddy。后者由固定官方v2.11.9源码追加本仓库扩展构建，安装时核对包内SHA256；不再单独下载Caddy。系统工具缺失时仍需联网安装。来源和扩展摘要见包内BUILD-INFO及CADDY-EXTENSION.md。

## 最简单的交互安装

推荐先按[一键安装教程](one-click.md)下载安装。以下为手动解压安装；所有管理员命令默认以 root 执行，无需 sudo。非 root 且具备 sudo 权限的用户，请在 `bash scripts/install.sh`、`bash scripts/uninstall.sh`、`systemctl`、`mv` 和 `userdel` 前加 `sudo`；非交互示例涉及 `/root` 文件，请在 root 会话中执行。

下载与服务器 CPU 对应的 `https-deploy-assistant-版本-linux-amd64.tar.gz`（ARM 则选择 arm64），上传服务器。以下把文件名替换为实际版本：

```bash
sha256sum -c SHA256SUMS --ignore-missing
# 解压到普通工作目录，不要解压覆盖现有安装目录。
tar -xzf https-deploy-assistant-0.3.2-linux-amd64.tar.gz
cd https-deploy-assistant-0.3.2-linux-amd64
bash scripts/install.sh
```

安装器使用中文提示。按提示依次输入管理员名（直接回车使用默认值 admin）、证书联系邮箱和管理域名（均可直接回车跳过；预填参数时回车保留当前值），再输入并确认管理员密码（必填，输入时不显示字符）。密码至少 12 字节；密码不出现在进程参数、输出或日志中。管理员密码不会代替云服务 API 凭据。

管理域名可以先留空，先通过 SSH 隧道配置业务站点；若填写，必须先把该管理域名的 DNS 指向本服务器并放行公网 80/443。安装后可用 `https domain` 或中文菜单 6 设置、更换管理域名，网页不提供此操作。不要填写别人的域名。

在自己的电脑终端运行：

```bash
ssh -L 9080:127.0.0.1:9080 你的SSH账号@服务器IP
```

保持终端开启，浏览器访问 `http://127.0.0.1:9080`，用安装时建立的账号登录。此 HTTP 是电脑本机到 SSH 隧道入口，不是公开网络的明文后台。不要在防火墙放行 9080，不要把 9080 绑定 0.0.0.0。

网页中配置 DNS 连接、添加站点并应用。证书状态需变为已可用；“配置加载成功”不代表证书已经签发。管理域名可用后访问其 HTTPS 地址；SSH 隧道仍可用于排障。

## 安装后设置或更换管理域名

已有 v0.3.1 或更早版本请先运行 `https --version 0.3.2 update`，更新程序和持久管理脚本，再使用新入口。新版脚本检测到旧后台程序时会在停止服务前拒绝域名操作并提示先更新。

v0.3.2 起，以 root 运行 `https domain`，或在 `https` 中文菜单选择 **6 管理域名**。安装时可跳过管理域名，先用 SSH 隧道完成后台配置，之后再设置。本操作只适用于自有服务器版；Cloudflare Worker 的访问域名仍按其部署教程配置。

1. 在域名服务商处把自己拥有的管理域名解析到源站，确保公网 TCP 80/443 可达；云安全组需在云平台另行配置。此命令检查现有解析，不会替你写入 DNS 记录。
2. 命令显示当前管理域名，再要求输入新域名。直接回车保留当前值；尚未设置时回车取消。不能使用已被业务站点占用的域名，包含草稿和暂停站点。
3. 查看 A/AAAA 解析与本机网卡地址核对结果。NAT、Cloudflare 代理等情况下，解析可能不等于本机网卡地址；无法确认或不匹配会警告，需自行核对源站映射后明确输入 `yes` 才继续。匹配结果也不是公网 80/443 连通性证明。
4. 核对最终提示：DNS 检查、网关配置加载和证书状态是三个独立结果。证书检查连接本机 Caddy，使用管理域名作为 SNI，报告 `ready`/`expiring` 或尚未确认就绪；这不证明域名经公网 DNS 或 Cloudflare 代理后的访问链路已通。配置已应用但证书尚未就绪时，检查解析、端口与代理设置后再访问新域名，继续保留 SSH 隧道用于排障。

域名操作与安装、更新共用安装维护锁；已有操作进行时会拒绝并行执行。`https domain` 会自动暂停管理后台并以服务账号执行底层 `https-assistant management-domain --data-dir /var/lib/https-assistant/data`，完成后恢复后台服务。不要在后台仍运行时直接执行底层命令；本命令不提供清空域名或非交互强制应用参数。变更期间管理后台短暂不可用，Caddy 业务代理只热加载配置，不重启。原管理员账号、密码、业务站点及备份保留，在新域名使用原账号重新登录。网页“添加网站”中的业务域名不等于管理域名，也不应创建同名业务站点来代替此命令。

失败或中断后按命令的真实提示处理；状态未确认不能视作已成功或已回退。先通过 SSH 隧道检查后台状态及日志，不要手工覆盖配置后反复执行安装。此流程不承诺主机断电情况下的自动恢复。

## 非交互安装

先在服务器创建仅 root 可读的临时密码文件；文件内容只有一行密码，不要提交仓库。示例中的路径是用户准备的文件，不是自动生成的默认密码。

```bash
chmod 600 /root/https-assistant-password
bash scripts/install.sh --non-interactive \
  --username admin \
  --password-file /root/https-assistant-password \
  --email admin@example.com \
  --management-domain manage.example.com
# 确认安装完成后删除自己创建的临时密码文件。
rm -f /root/https-assistant-password
```

## 文件和服务

| 位置 | 用途 |
| --- | --- |
| `/opt/https-assistant/bin/https-assistant` | 后台程序和嵌入式网页 |
| `/opt/https-assistant/bin/caddy` | 独立网关，不复用其他 Caddy |
| `/var/lib/https-assistant/data` | 配置、数据库、加密主密钥 |
| `/var/lib/https-assistant/caddy` | 证书、ACME 账号和私钥 |
| `/var/lib/https-assistant/caddy-config` | Caddy 最后成功配置，重启时恢复 |
| `/run/https-assistant/caddy-admin.sock` | 本地专用管理 socket |
| `https-assistant.service` | 管理后台 |
| `https-assistant-caddy.service` | HTTPS 网关 |

两服务运行于无登录 shell 的专用账号。只有 Caddy 获得监听低端口的能力；管理程序没有 root 权限。控制 socket 位于仅专用账号可进入的目录。运行目录只由 Caddy 服务创建和维护，重启时保留；后台仅连接 socket，不单独绑定或拥有该运行目录，避免 Caddy 重启后仍访问旧目录。

## 升级

先从网页下载本工具备份并妥善保管。下载新版本包，核对摘要、解压，然后：

```bash
bash scripts/install.sh --update
systemctl status https-assistant.service https-assistant-caddy.service --no-pager
```

升级保留数据、站点、凭据和证书，同时替换后台与增强Caddy，依次重启并检查私有接口能力和管理HTTP。失败恢复上一份后台与Caddy二进制。网关有短暂重启，应安排维护时间。跨版本数据格式变化按发布说明处理。

Caddy随已审完整安装包更新，不执行不受控的caddy upgrade。原版Caddy仍能代理和自动续期，但不提供手动提前续期；需要时使用完整包更新。

## 卸载

```bash
bash scripts/uninstall.sh --confirm
```

这会停止本工具及网关，域名 HTTPS 随之停止。应用容器、应用目录、数据库和业务卷不受操作。工具配置、证书、账号和日志保留；需要重新安装时先按迁移教程保留或移走这些目录，安装器不会覆盖已有数据。

### 卸载后重新安装

卸载保留专用账号，因此仅移走数据目录还不能重装。先确认已下载可恢复备份，并且没有本工具进程仍在运行；保留旧数据而非删除：

```bash
# 只有尚未卸载时执行；已卸载则跳过这行。
bash scripts/uninstall.sh --confirm
# 名称使用新的日期/批次，目标必须尚不存在。
mv /var/lib/https-assistant /var/lib/https-assistant.retained-20261129
# 不带 -r，不删除账号原目录或保留的备份。
userdel https-assistant
bash scripts/install.sh
```

如果 `userdel` 提示账号仍被进程使用，先核对并停止本工具的残余进程，不要强制删除或终止其他应用。重装会建立新账号和新空配置；要恢复原站点，再按[恢复教程](operations.md)恢复 ZIP。旧目录可能仍归旧 UID 所有；只在确认恢复范围后调整其权限，不向其他用户开放整个备份目录。

## 持久管理命令与端口菜单

安装或更新成功后，输入 `https` 打开中文菜单：1 安装、2 更新、3 状态、4 卸载、5 端口管理、6 管理域名、0 退出。菜单回车不执行操作；输入必填项时提示明确默认值。也可以运行 `https --help`、`https status`、`https ports`、`https domain`、`https --version 0.3.2 update` 和 `https uninstall`。更新版本号按 Releases 选择；不指定时使用此脚本内置版本。修改系统需要 root（普通用户加 sudo）。

命令保存在 `/opt/https-assistant/bin/https`，`/usr/local/bin/https` 指向它；删除 `/tmp` 下载脚本后仍可使用。菜单、帮助、状态和端口管理不下载文件；安装、更新和卸载复用下载校验流程，需要网络。同名第三方命令不会被覆盖。保留 root 拥有的系统共享安装目录原权限，沿用其既有管理组信任；本工具程序目录仍禁止组或其他用户写入。更新同时替换管理脚本，失败回退旧脚本及后台/Caddy；卸载只删除本工具标记的命令。

端口菜单可开放单个端口、正序范围或全部 1-65535 端口，选择 TCP、UDP 或两者（协议选择直接回车默认两者）；范围使用 `8000-8010`，端口限 1-65535。确认输入 `yes` 才添加规则，其余输入或 EOF 取消。全部端口会明确提示扩大暴露范围，仅需一次确认。此功能不修改服务监听地址，不清空规则，不停用防火墙，也不处理云安全组；云安全组需在云平台另行配置。

仅支持已活跃的 UFW 或 firewalld；两者同时活跃时先自行解决冲突。没有检测到受支持的活跃管理器并不代表没有防火墙，可能由 nftables/iptables 或其他工具管理，请由管理员按对应文档处理；脚本不会自动安装或启用防火墙。firewalld 显示实际活跃 zone，单个自动选用，多个输入编号（回车使用显示的第 1 个），没有活跃 zone 时停止。UFW 使用 prepend allow 添加规则，不读取或更改默认入站策略。firewalld 规则分别写入同一 zone 的运行时与永久配置，不执行 reload；失败会提示可能已生效部分，请核查后重试。重复添加相同规则可重试，规则添加成功不代表外网已连通。管理端口 9080 仍仅监听本机，请继续通过 SSH 隧道访问。

参数依据：[UFW 手册](https://manpages.ubuntu.com/manpages/bionic/man8/ufw.8.html)、[firewalld 开放端口](https://firewalld.org/documentation/howto/open-a-port-or-service.html)、[firewall-cmd 手册](https://firewalld.org/documentation/man-pages/firewall-cmd.html)。
