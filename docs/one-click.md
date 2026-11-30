# 一键安装、更新与卸载

自有服务器使用 Caddy；Cloudflare 版请看 [GitHub 自动部署](cloudflare-deployment.md)。两种模式使用不同运行环境，不把 Caddy 安装包上传到 Workers。

## 服务器条件

Ubuntu 22.04/24.04 或 Debian 12，amd64/arm64，systemd，root/sudo。80/443 由本工具独占；已有宝塔/Nginx 占用时会停止安装并提示，不会自动关闭其他站点。无需手工安装 Go、Node 或 Docker。

## 一条命令启动

以下命令适用于已以 root 登录的 Debian/Ubuntu，直接启动安装，无需 sudo。公开仓库为 `nbbk/https-deploy-assistant`：

```bash
curl -fsSL https://raw.githubusercontent.com/nbbk/https-deploy-assistant/v0.3.2/scripts/bootstrap.sh -o /tmp/https-assistant-install.sh && bash /tmp/https-assistant-install.sh --repo nbbk/https-deploy-assistant --version 0.3.2 install
```

若极简 Debian 提示 `curl: command not found`，先以 root 执行一次准备命令，再运行上面的一行安装：

```bash
apt-get update && apt-get install -y ca-certificates curl
```

非 root 且具备 sudo 权限的用户，把一行命令中的 `&& bash` 改为 `&& sudo bash`；下文需要管理员权限的 `bash` 命令也加 `sudo`。root 用户无需安装 sudo。

省略动作可进入菜单，选择安装、更新、查看状态或卸载：

```bash
bash /tmp/https-assistant-install.sh --repo nbbk/https-deploy-assistant --version 0.3.2
```

脚本识别CPU，下载指定版本安装包、核对发布的SHA256，再运行包内安装器。校验能发现下载损坏，信任来源仍是仓库与发布者；SHA清单不是独立签名。

安装器菜单、帮助、输入提示、进度和错误说明使用中文；参数名、版本号和 yes 等固定输入值保持原样。系统软件包管理器及 systemctl 的原始诊断可能仍为英文，便于排障。管理员名直接回车使用默认值 admin；证书联系邮箱和管理域名可直接回车跳过。如果通过参数预填了邮箱或管理域名，回车会保留当前值。管理员密码必填、至少 12 字符，输入时不显示字符，并需再次确认。管理域名留空时通过 SSH 隧道访问，稍后可运行 `https domain` 或选择中文菜单 6 设置。

安装按提示输入管理员名、联系邮箱、可选管理域名和密码。完成后显示账号、访问入口和SSH隧道命令。密码使用刚输入的值，不写日志。管理域名需先解析到源站且公网 80/443 可达，云安全组需另行配置；也可先使用 SSH 隧道登录，再运行 `https domain`。网页填写业务域名和 DNS 凭据不会设置管理域名。详见[管理域名维护](installation.md#安装后设置或更换管理域名)。

指定动作可直接运行：

```bash
bash /tmp/https-assistant-install.sh --repo nbbk/https-deploy-assistant --version 0.3.2 install
bash /tmp/https-assistant-install.sh --repo nbbk/https-deploy-assistant --version 0.3.2 update
bash /tmp/https-assistant-install.sh --repo nbbk/https-deploy-assistant status
bash /tmp/https-assistant-install.sh --repo nbbk/https-deploy-assistant --version 0.3.2 uninstall
```

卸载需要终端确认，只移除网关服务与程序，保留配置、证书和业务数据。更新先下载校验，后台未就绪会回退旧程序。高级参数放在 `--` 后，例如 `install -- --email admin@example.com`。下载包手工安装仍保留，见[原生安装教程](installation.md)。

若仍停在旧版安装器的管理员名、联系邮箱或管理域名输入处，可按 Ctrl+C 退出，再重新执行上方 v0.3.2 下载命令。此时尚未创建正式安装目录、数据目录或服务（可能已安装必需系统工具，且安装锁文件已创建）；无需先卸载。已经完成安装则选择更新，不能用新装覆盖现有数据。

安装下载失败时可以重新运行；已经存在安装时请选择更新。教程中的版本号固定为已发布版本，更新到新版本时从 Releases 取得对应版本号。

已有 v0.3.1 或更早版本需先运行 `https --version 0.3.2 update`，再使用 `https domain`；新版脚本检测到旧程序时会在停服务前提示更新。域名操作与安装、更新共用维护锁。

## 持久管理命令与端口菜单

安装或更新成功后，输入 `https` 打开中文菜单：1 安装、2 更新、3 状态、4 卸载、5 端口管理、6 管理域名、0 退出。菜单回车不执行操作；输入必填项时提示明确默认值。也可以运行 `https --help`、`https status`、`https ports`、`https domain`、`https --version 0.3.2 update` 和 `https uninstall`。更新版本号按 Releases 选择；不指定时使用此脚本内置版本。修改系统需要 root（普通用户加 sudo）。

命令保存在 `/opt/https-assistant/bin/https`，`/usr/local/bin/https` 指向它；删除 `/tmp` 下载脚本后仍可使用。菜单、帮助、状态和端口管理不下载文件；安装、更新和卸载复用下载校验流程，需要网络。同名第三方命令不会被覆盖。保留 root 拥有的系统共享安装目录原权限，沿用其既有管理组信任；本工具程序目录仍禁止组或其他用户写入。更新同时替换管理脚本，失败回退旧脚本及后台/Caddy；卸载只删除本工具标记的命令。

端口菜单可开放单个端口、正序范围或全部 1-65535 端口，选择 TCP、UDP 或两者（协议选择直接回车默认两者）；范围使用 `8000-8010`，端口限 1-65535。确认输入 `yes` 才添加规则，其余输入或 EOF 取消。全部端口会明确提示扩大暴露范围，仅需一次确认。此功能不修改服务监听地址，不清空规则，不停用防火墙，也不处理云安全组；云安全组需在云平台另行配置。

仅支持已活跃的 UFW 或 firewalld；两者同时活跃时先自行解决冲突。没有检测到受支持的活跃管理器并不代表没有防火墙，可能由 nftables/iptables 或其他工具管理，请由管理员按对应文档处理；脚本不会自动安装或启用防火墙。firewalld 显示实际活跃 zone，单个自动选用，多个输入编号（回车使用显示的第 1 个），没有活跃 zone 时停止。UFW 使用 prepend allow 添加规则，不读取或更改默认入站策略。firewalld 规则分别写入同一 zone 的运行时与永久配置，不执行 reload；失败会提示可能已生效部分，请核查后重试。重复添加相同规则可重试，规则添加成功不代表外网已连通。管理端口 9080 仍仅监听本机，请继续通过 SSH 隧道访问。

参数依据：[UFW 手册](https://manpages.ubuntu.com/manpages/bionic/man8/ufw.8.html)、[firewalld 开放端口](https://firewalld.org/documentation/howto/open-a-port-or-service.html)、[firewall-cmd 手册](https://firewalld.org/documentation/man-pages/firewall-cmd.html)。
