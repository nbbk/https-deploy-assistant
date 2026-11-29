# 验证结果与交付边界

本次验收日期：2026-11-29。工具版本 0.1.0；实际网关 Caddy v2.11.9；本地 ACME CA 为官方 Pebble v2.10.3。测试使用新建独立目录、loopback 高端口，不修改 Windows hosts、防火墙、系统代理或系统根证书信任。测试进程全部停止。

## 已有运行证据

| 范围 | 实际验证 |
| --- | --- |
| 后端 | 16 组 Go 测试覆盖鉴权/CSRF、凭据加密、DNS授权范围、配置回退协调、备份恢复及反向代理循环拒绝；以当前 `go test ./...` 输出为准 |
| 网页 | 11 项界面逻辑单元测试、18 项真实 Chrome 桌面/移动验收通过，包括独立滚动、玻璃效果、动效偏好、点击应用后真实Caddy任务状态、真实下载上传和改密重新登录 |
| 真实 Caddy 集成 | 40 项通过：CLI初始化、产品render配置、网页登录/API、TLS主机名和显式CA链、Yoga路由/私有目录/请求头/回调正文、WSS、SSE |
| 重启与恢复 | Caddy `--resume` 保留已应用两站；失败reload保留流量；删除单站不影响另一站；真实ZIP恢复新目录后TLS和原管理员登录成功 |
| 真实 ACME 协议 | Pebble实际发起 HTTP-01 挑战，Caddy返回挑战响应并取得证书；缩短测试证书寿命后，未重启网关即自动续期并更换证书 |
| Cloudflare 真实 API | 在用户明确授权区域的随机未占用子域，经产品API创建A/AAAA、更新并规范化IPv6、移除AAAA；最终删除全部测试记录并读回确认不存在 |
| 凭据清理 | Cloudflare临时令牌文件、包含加密令牌的测试数据库及对应主密钥所在测试目录均已删除；只保留脱敏结果 |
| 系统信任 | 前后核对 Windows ROOT 证书集合一致，未把本地测试CA加入系统信任 |
| 安装脚本 | Bash语法与 `--help`/`--dry-run` 检查；OS/service/network模拟合同 18 项通过（输入失败重试、端口冲突、更新回退、HTTP就绪和运行目录边界），不能当作真实Linux安装 |

小型脱敏报告：[网关集成](evidence/gateway-result.json)、[ACME签发和续期](evidence/acme-result.json)、[Cloudflare真实API](evidence/cloudflare-live-result.json)、[安装器模拟合同](evidence/installer-contract-result.json)、[真实浏览器](evidence/browser-result.json)。原始私钥、账号配置、云Token和备份文件不进入源码或安装包。

## 必须区分的边界

- Pebble是真实ACME协议及HTTP挑战，但CA仅在本机测试客户端被显式信任；这不等于已取得公网受信任证书。测试夹具在产品生成配置基础上只换为本地CA端点/根证书、新测试存储和短续期间隔。
- Cloudflare已真实写入验证；阿里云仅有HTTP协议和请求签名合同测试，没有真实阿里云账号验收。
- 没有向本机开放公网入站，也没有把真实业务域名切到本机。公网DNS传播、云防火墙、实际公网证书、运营商网络仍需在最终服务器确认。
- Linux amd64/arm64可交叉编译和制作安装包；当前Windows测试不等于Ubuntu/Debian真实systemd安装通过。systemd日志命名空间、低端口能力和OS权限最终以目标服务器为准。
- 真实Caddy代理测试的上游是本机测试服务，不是生产瑜伽数据库或支付商户。未发送真实支付/邮件，也未改瑜伽项目。

## 本地重跑

需要 Go（版本见 go.mod）、Python 3、官方 Caddy；Pebble只用于ACME测试。所有生成目录默认落在项目 `.local/`，不要提交这个目录。

```bash
go test ./...
go vet ./...
go build -o .local/https-assistant .
python3 tests/integration/gateway.py --assistant .local/https-assistant --caddy /path/to/caddy
# 浏览器验收还需要 Node.js 和 Chrome，使用新的隔离数据目录。
python3 tests/integration/ui.py --assistant .local/https-assistant --caddy /path/to/caddy
python3 scripts/build-release.py --go /path/to/go
```

Windows测试时用 `python.exe`，并给程序路径带 `.exe`。`acme.py` 当前的工具发现使用官方Windows资产目录；Linux可执行真实网关测试，Pebble测试需适配可执行文件路径后运行。任何真实DNS测试必须有对应区域明确授权；`cloudflare_live.py` 不会随普通测试自动执行，也不把令牌写入命令参数。

## 打包

```bash
python3 scripts/build-release.py --go /path/to/go
```

正式发布先提交审查通过的源码，再给打包命令加 `--require-clean`。包内 `BUILD-INFO.json` 记录版本、源码提交、工作区是否有未提交修改及 Go 版本，可与发布标签核对；源码包和各平台包来自同一提交。

脚本先跑 Go 测试，再构建 Linux amd64、Linux arm64、Windows amd64；输出版本化二进制包、干净源码包和 SHA256SUMS。脚本、文档、根README/API和第三方许可证包含在包中。源码包使用目录/文件白名单，排除 `.git`、`.local`、运行数据库、云凭据、证书私钥及下载缓存。安装包没有附带项目无关的测试环境或完整Go工具链。

公开仓库前仍应检查将要公开的提交和Release资产；本次未自动建立或公开远端仓库。
