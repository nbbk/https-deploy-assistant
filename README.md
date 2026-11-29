# HTTPS Deploy Assistant

独立的 Caddy HTTPS 网关与 DNS 管理工具。通过网页管理多个域名和后端服务，支持通用网站与瑜伽系统专用模板。它不依赖宝塔，不安装或改动被代理的业务系统。

## 可以做什么

- 管理后台：登录、站点草稿、应用任务、DNS连接、诊断、管理员改密。
- 自动 DNS：Cloudflare、阿里云 DNS 的指定区域 A/AAAA 记录；只管理工具创建的记录，不覆盖现有第三方记录。
- 自动 HTTPS：Caddy 使用 HTTP-01/TLS-ALPN 申请和续期；需要公网 DNS 正确、80/443 可达。首版不支持通配符或 DNS-01。
- 代理：WebSocket、可选 SSE 流式传输、多个独立域名，瑜伽模板保留 API/场馆头/上传路由并限制敏感路径。
- 网关备份：网页下载、上传检查；CLI 恢复到新目录，包含本网关配置、加密凭据及恢复主密钥、Caddy 证书私钥。不包含被代理应用的数据库和文件。

## 安装与使用

下载对应 Linux 安装包并解压，按[安装教程](docs/installation.md)运行安装器。安装器使用独立的两个 systemd 服务及专用低权限账号，已有80/443占用时停止并提示，不接管已有 Caddy 或宝塔。

管理页面默认只监听本机，先通过 SSH 隧道登录、填写 DNS 连接与站点。正式管理域名由安装器配置并通过 HTTPS 访问。保存站点是草稿；点击“应用”才更改 DNS/网关配置，配置应用成功与证书就绪分别显示。

- [完整文档导航](docs/README.md)
- [自动 DNS 与证书](docs/dns-and-https.md)
- [瑜伽及通用模板](docs/templates.md)
- [备份、升级回退、日志与排障](docs/operations.md)
- [测试与交付边界](docs/validation.md)
- [HTTP API](API.md)

## 源码构建

需要 Go 1.26 或更新版本（本次验证使用 Go 1.27.4），不需要 Node 运行环境或 CGO。

```sh
go test ./...
go vet ./...
go build -trimpath -o https-assistant .
node --test web/tests/core.test.cjs
python3 scripts/build-release.py
```

`.github/workflows/ci.yml` 可手动运行测试；`release.yml` 可手动构建各平台安装包，产物保留一天。工作流不会改仓库可见性，不自动部署、发布 Release 或接触 DNS。正式包不含 `.local`、开发测试状态、真实域名/云凭据或聊天数据。

源码目录 `.local/` 仅存放开发工具、隔离测试和证据，`dist/` 为发行产物，均不纳入 Git。仓库可以发布纯源码；部署后生成的数据目录和网关备份包含秘密，不能提交或公开。

## 当前边界

提供 Linux amd64/arm64 部署包和 Windows amd64 本地验证包；正式安装目标是 Linux systemd。Windows 下使用隔离 Caddy 本地 CA 完成真实 TLS/代理/恢复测试，不安装测试根证书到系统信任库。本次已使用用户授权区域中的独立随机子域完成 Cloudflare 真实 A/AAAA 生命周期，并清理全部测试记录、临时凭据和测试数据库。阿里云 DNS 仅做协议合同测试；Pebble 完成真实 HTTP-01 与自动续期，但没有签发公网受信任证书。Linux systemd 安装仍未在真实 Linux 主机执行，交叉编译与模拟合同测试不等于实机部署。

瑜伽模板不会自动修改瑜伽内部 Nginx。若旧版内部 Nginx 覆盖 `X-Forwarded-Proto`，需按兼容教程检查应用的 `APP_URL` 与内部代理配置，不能仅靠外层网关修正。
