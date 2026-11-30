# HTTPS Deploy Assistant

独立的 Caddy HTTPS 网关与 DNS 管理工具。通过网页管理多个域名和后端服务，支持通用网站与瑜伽系统专用模板。它不依赖宝塔，不安装或改动被代理的业务系统。

当前开发版本：**v0.3.2**（支持安装后通过 `https domain` 或中文菜单 6 设置和更换管理域名）。新增六项管理流程见[站点配置与日常维护](docs/site-management.md)；已发布版本及安装包以Releases为准。

## 可以做什么

- 管理后台：登录、站点草稿、应用任务、DNS连接、诊断、管理员改密。
- 自动 DNS：Cloudflare、阿里云、腾讯DNSPod、华为云、火山引擎、AWS Route53、DigitalOcean、Hetzner、Porkbun、GoDaddy 的区域 A/AAAA 记录；只管理工具创建的记录，不覆盖现有第三方记录。
- 自动 HTTPS：Caddy 使用 HTTP-01/TLS-ALPN 申请和续期；需要公网 DNS 正确、80/443 可达。首版不支持通配符或 DNS-01。
- 代理：WebSocket、可选 SSE 流式传输、多个独立域名，瑜伽模板保留 API/场馆头/上传路由并限制敏感路径。
- 网关备份：网页下载、上传检查、确认恢复及迁移；CLI离线恢复作为维护兜底，包含本网关配置、加密凭据及恢复主密钥、Caddy 证书私钥。不包含被代理应用的数据库和文件。

## 安装与使用

**以 root 登录 Debian/Ubuntu 后，一行启动 v0.3.2 安装（无需 sudo）：**

```bash
curl -fsSL https://raw.githubusercontent.com/nbbk/https-deploy-assistant/v0.3.2/scripts/bootstrap.sh -o /tmp/https-assistant-install.sh && bash /tmp/https-assistant-install.sh --repo nbbk/https-deploy-assistant --version 0.3.2 install
```

安装成功后输入 `https` 打开持久中文菜单（删除 `/tmp` 下载文件后仍可用）；`https status` 查看中文状态，`https ports` 开放单端口、范围或全部端口，可选 TCP/UDP。支持已活跃的 UFW/firewalld，全部端口需明确确认，云安全组另行配置。更新可用 `https --version 0.3.2 update`，卸载用 `https uninstall`；菜单 0 退出，选择必填无默认值。详见下方教程。

极简系统缺少 curl 时的准备步骤、非 root 用法及更新/卸载命令见[一键安装教程](docs/one-click.md)。

下载对应 Linux 安装包并解压，按[安装教程](docs/installation.md)运行安装器。安装器使用独立的两个 systemd 服务及专用低权限账号，已有80/443占用时停止并提示，不接管已有 Caddy 或宝塔。

管理页面默认只监听本机，先通过 SSH 隧道登录、填写 DNS 连接与站点。正式管理域名可在安装时配置，也可稍后运行 `https domain` 设置或更换；详见[管理域名维护](docs/installation.md#安装后设置或更换管理域名)。网页中的业务站点域名不会自动成为管理域名。保存站点是草稿；点击“应用”才更改 DNS/网关配置，配置应用成功与证书就绪分别显示。

- [完整文档导航](docs/README.md)
- [自动 DNS 与证书](docs/dns-and-https.md)
- [瑜伽及通用模板](docs/templates.md)
- [备份、升级回退、日志与排障](docs/operations.md)
- [测试与交付边界](docs/validation.md)
- [HTTP API](API.md)

## 源码构建

服务器版 Go 程序构建需要 Go 1.26 或更新版本（本次验证使用 Go 1.27.4），无需 Node 或 CGO。Cloudflare 源码构建和网页 JavaScript 测试需要 Node.js 22；发行打包脚本还需要 Python 3。

```sh
go test ./...
go vet ./...
go build -trimpath -o https-assistant .
node --test web/tests/core.test.cjs
python3 scripts/build-release.py
```

`.github/workflows/ci.yml` 可手动运行测试；`release.yml` 可手动构建各平台安装包并发布Releases，失败诊断产物保留一天。Cloudflare原生Git连接负责云版自动更新；安装包发布工作流默认手动触发，可选标签自动发布。工作流不改仓库可见性，不接触真实DNS凭据。正式包不含 `.local`、开发测试状态、真实域名/云凭据或聊天数据。

源码目录 `.local/` 仅存放开发工具、隔离测试和证据，`dist/` 为发行产物，均不纳入 Git。仓库可以发布纯源码；部署后生成的数据目录和网关备份包含秘密，不能提交或公开。

## 当前边界

提供 Linux amd64/arm64 部署包和 Windows amd64 本地验证包；正式安装目标是 Linux systemd。v0.2.0 已通过 [GitHub CI](https://github.com/nbbk/https-deploy-assistant/actions/runs/46229305154) 的 test、cloudflare、linux-install 三项检查：在真实 Ubuntu 24.04 临时运行器上完成 systemd 安装、登录、服务重启、更新与卸载；隔离 Caddy 测试覆盖真实 TLS、代理和恢复。详见[分版本验收结果](docs/validation.md)。

Cloudflare 真实 A/AAAA 生命周期和 Pebble HTTP-01/自动续期是 v0.1.0 的历史验证；当时的随机子域记录、临时凭据和测试数据库已清理，不代表 v0.2.0 已重新执行公网验收。当前新增 DNS 服务商及阿里云、七牛 Kodo/R2/S3 远程存储采用协议合同测试；Cloudflare 公网 Worker、自定义域名绑定及免费方案 CPU 用量尚未实测。未签发公网受信任证书，也未把测试根证书安装到系统信任库。

瑜伽模板不会自动修改瑜伽内部 Nginx。若旧版内部 Nginx 覆盖 `X-Forwarded-Proto`，需按兼容教程检查应用的 `APP_URL` 与内部代理配置，不能仅靠外层网关修正。

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/nbbk/https-deploy-assistant)

按钮使用完整仓库；首次需要登录Cloudflare/GitHub并填写自己的Secrets。仓库地址为 `nbbk/https-deploy-assistant`。

## 两种部署

- [自有服务器一键安装](docs/one-click.md)：Go + SQLite + Caddy。
- [Cloudflare免费方案及GitHub自动部署](docs/cloudflare-deployment.md)：Workers + D1，须遵守免费额度和CF区域条件。
- [每家DNS服务商如何获取与填写凭据](docs/providers.md)。

安装包从[本仓库 Releases](https://github.com/nbbk/https-deploy-assistant/releases)获取；使用对应已发布版本的下载命令。
