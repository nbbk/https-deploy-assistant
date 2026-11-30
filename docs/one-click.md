# 一键安装、更新与卸载

自有服务器使用 Caddy；Cloudflare 版请看 [GitHub 自动部署](cloudflare-deployment.md)。两种模式使用不同运行环境，不把 Caddy 安装包上传到 Workers。

## 服务器条件

Ubuntu 22.04/24.04 或 Debian 12，amd64/arm64，systemd，root/sudo。80/443 由本工具独占；已有宝塔/Nginx 占用时会停止安装并提示，不会自动关闭其他站点。无需手工安装 Go、Node 或 Docker。

## 一条命令启动

以下命令适用于已以 root 登录的 Debian/Ubuntu，直接启动安装，无需 sudo。公开仓库为 `nbbk/https-deploy-assistant`：

```bash
curl -fsSL https://raw.githubusercontent.com/nbbk/https-deploy-assistant/v0.3.0/scripts/bootstrap.sh -o /tmp/https-assistant-install.sh && bash /tmp/https-assistant-install.sh --repo nbbk/https-deploy-assistant --version 0.3.0 install
```

若极简 Debian 提示 `curl: command not found`，先以 root 执行一次准备命令，再运行上面的一行安装：

```bash
apt-get update && apt-get install -y ca-certificates curl
```

非 root 且具备 sudo 权限的用户，把一行命令中的 `&& bash` 改为 `&& sudo bash`；下文需要管理员权限的 `bash` 命令也加 `sudo`。root 用户无需安装 sudo。

省略动作可进入菜单，选择安装、更新、查看状态或卸载：

```bash
bash /tmp/https-assistant-install.sh --repo nbbk/https-deploy-assistant --version 0.3.0
```

脚本识别CPU，下载指定版本安装包、核对发布的SHA256，再运行包内安装器。校验能发现下载损坏，信任来源仍是仓库与发布者；SHA清单不是独立签名。

安装按提示输入管理员名、密码、联系邮箱和可选管理域名。完成后显示账号、访问入口和SSH隧道命令。密码使用刚输入的值，不写日志。管理域名需先解析到服务器；也可先使用SSH隧道登录，再在网页填写业务域名和DNS凭据。

指定动作可直接运行：

```bash
bash /tmp/https-assistant-install.sh --repo nbbk/https-deploy-assistant --version 0.3.0 install
bash /tmp/https-assistant-install.sh --repo nbbk/https-deploy-assistant --version 0.3.0 update
bash /tmp/https-assistant-install.sh --repo nbbk/https-deploy-assistant status
bash /tmp/https-assistant-install.sh --repo nbbk/https-deploy-assistant --version 0.3.0 uninstall
```

卸载需要终端确认，只移除网关服务与程序，保留配置、证书和业务数据。更新先下载校验，后台未就绪会回退旧程序。高级参数放在 `--` 后，例如 `install -- --email admin@example.com`。下载包手工安装仍保留，见[原生安装教程](installation.md)。

安装下载失败时可以重新运行；已经存在安装时请选择更新。教程中的版本号固定为已发布版本，更新到新版本时从 Releases 取得对应版本号。
