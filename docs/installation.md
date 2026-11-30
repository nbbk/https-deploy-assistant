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
tar -xzf https-deploy-assistant-0.3.0-linux-amd64.tar.gz
cd https-deploy-assistant-0.3.0-linux-amd64
bash scripts/install.sh
```

按提示输入管理员名、密码、证书联系邮箱和可选管理域名。密码至少 12 字节；密码不出现在进程参数、输出或日志中。管理员密码不会代替云服务 API 凭据。

管理域名可以先留空，先通过 SSH 隧道配置业务站点；若填写，必须先把该管理域名的 DNS 指向本服务器并放行公网 80/443。管理域名配置是安装参数，首版不提供网页改管理域名功能。不要填写别人的域名。

在自己的电脑终端运行：

```bash
ssh -L 9080:127.0.0.1:9080 你的SSH账号@服务器IP
```

保持终端开启，浏览器访问 `http://127.0.0.1:9080`，用安装时建立的账号登录。此 HTTP 是电脑本机到 SSH 隧道入口，不是公开网络的明文后台。不要在防火墙放行 9080，不要把 9080 绑定 0.0.0.0。

网页中配置 DNS 连接、添加站点并应用。证书状态需变为已可用；“配置加载成功”不代表证书已经签发。管理域名可用后访问其 HTTPS 地址；SSH 隧道仍可用于排障。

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
