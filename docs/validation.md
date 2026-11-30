# v0.3.2 管理域名验证

验收日期：2026-11-30。[CI 运行 46386102939](https://github.com/nbbk/https-deploy-assistant/actions/runs/46386102939) 的 `test`、`cloudflare`、`linux-install` 三项均成功，验证提交为 `e078dfa265428d7511ac9f450e2aec4232c8b39f`。下方历史版本记录保持原样。

| 范围 | 结果与边界 |
| --- | --- |
| 管理域名定向回归 | `go test -run '^TestManagement' -count=1 -v ./...`、`go vet ./...` 通过，覆盖管理域名检查及应用协调 |
| 隔离真实 Caddy | 完成两次管理域名设置/切换，验证本机 SNI HTTPS、原账号经 loopback 管理入口登录及运行锁拒绝并行访问；使用 internal TLS，不是公网受信任证书 |
| 真实 Linux CI | Ubuntu 24.04 运行器完成隔离域名切换检查，以及实际 systemd 安装、后台/Caddy 重启、登录、更新、失败回退、卸载保留数据；不代表真实公网域名验收 |
| 完整 CI | 上述提交的三项检查成功；包含 Go、网页与 Cloudflare 检查，不能冒称为后续提交的 CI |
| CI 后中文提示修正 | 仅两个证书输出格式串移除英文状态码，探测、内部状态与事务逻辑未改；新增 `TestManagementCertificateChineseOutput`，实际定向运行通过 |

CI 之后的中文提示修正与新增测试不属于 `e078dfa`。对应源码 SHA256 与验证范围见[脱敏摘要](evidence/v032-summary.json)；最终发布提交、标签及制包验证须以实际发布记录为准，不能把此前 CI 提交当作最终提交。正式制包仍须完成全量 Go test/vet、Cloudflare 和网页检查及独立发布审查。

开发回执中的“SSH login”表示仍可通过 loopback 管理 HTTP 入口用原账号登录，未建立真实 SSH 隧道。管理命令的证书检查连接本机 Caddy，使用管理域名作为 SNI 并核验证书链；internal TLS 的独立路由测试不会使 CLI 冒称公网证书就绪。未完成真实公网 DNS、受信任公网证书、Cloudflare 代理或云安全组验收，也不宣称断电恢复已验证。

---

# v0.3.1 安装与命令菜单验证

验收日期：2026-11-30。产品验证源码为 `a9a5316b41d5090f3aea60eb60ec4db38bd0b5f2`；后续纯文档提交及版本标签不改变本次验证的产品源码。历史 v0.3.0 记录保留在下方。

安装器、帮助和菜单使用中文；回车使用默认管理员名，空邮箱/管理域名回车跳过，预填值回车保留，密码提示说明必填及隐藏输入。持久入口 `/usr/local/bin/https` 链接到 root 拥有、权限 0755 的 `/opt/https-assistant/bin/https`，可在删除临时下载脚本后使用。菜单、帮助和状态不依赖下载；更新同步管理脚本，失败回退后台/Caddy 两个程序和管理脚本；卸载移除本工具入口并保留配置、证书和业务数据。

| 范围 | 结果与边界 |
| --- | --- |
| 本地安装器合同 | 37 项通过；Windows 上模拟 OS/systemd/权限及链接操作，不证明 Linux 权限执行 |
| 本地端口管理合同 | 23 项通过；模拟 UFW/firewalld，覆盖端口、范围、全部端口、协议、zone、确认和部分失败提示；未修改主机规则 |
| 本地 bootstrap 合同 | 9 项通过；覆盖中文帮助/进度、状态退出码、下载校验和参数校验 |
| 真实 Linux 安装 CI | `linux-install` 成功，任务 [141706398476](https://github.com/nbbk/https-deploy-assistant/actions/runs/46376889242/job/141706398476)；验证实际链接、root/0755、帮助/状态、新装、登录、服务重启、更新、双程序回退及卸载保留数据 |
| 完整 CI | `test`、`cloudflare`、`linux-install` 三项全部成功；包含 Go race/vet、网页单元测试、CF 测试/构建、端口合同和真实 UFW dry-run |

[本轮 CI](https://github.com/nbbk/https-deploy-assistant/actions/runs/46376889242)中的 UFW 检查已通过，使用真实命令 `--dry-run prepend allow 1:65535/tcp` 和 `--dry-run prepend allow 8000:8010/udp`，仅验证全部端口及范围语法，不实际放行主机端口；真实 firewalld 守护进程未验收。管理脚本回退由本地安装器合同覆盖，真实 Linux CI 未单独注入其写入失败。脱敏计数和源码摘要见[本轮摘要](evidence/v031-validation-summary.json)。

最初两轮 Linux CI 被运行器镜像中 `/opt`、`/usr/local/bin` 的 0777 权限触发保护检查而中止；仅在临时 CI 主机准备步骤收紧为 0755 后通过。产品保留 root 拥有的共享目录既有管理组写权限，拒绝其他用户可写目录；不会自动修改用户系统共享目录权限。此结果不代表真实公网证书签发、云防火墙或全部 Linux 发行版均已验收。

---

# v0.3.0 验证结果与交付边界

本地验收时间：2026-11-30上海时间（回执UTC为2026-11-29）。本版本新增站点向导、域名迁入、证书管理、恢复前副本、路径分流、快捷维护，以及服务器增强Caddy手动提前续期。

| 范围 | 本地结果 |
| --- | --- |
| Go真实网关 | 49项通过 |
| 服务器真实浏览器 | 28项通过 |
| CF浏览器 / 真实本地workerd | 26项 / 24项通过 |
| CF单元 / 最终分页专项 | 74项 / 22项通过 |
| 安装器合同 | 24项通过，包含2项静态检查；OS、systemd、flock和权限为模拟环境 |
| Go vet及构建 / CF类型及dry-run | 通过 |
| 最终UI逻辑 | 20项单元测试及语法检查通过；浏览器套件未在最终UI摘要上重跑 |
| 增强Caddy | Windows增强版与原版实际构建通过；Pebble本地CA验证手动换证、旧证书失败保留和后续自动续期 |

[当前脱敏摘要及源码摘要](evidence/v3-validation-summary.json)。安装器回执对应SHA256 `2b36b9e8f4cc9a31dd4b2ac5e8a3314d7a28af016ca78fbe09c45183116a31f3`，并非之前旧脚本的回执。

**v0.3真实Linux安装CI已通过**：[运行46300344633](https://github.com/nbbk/https-deploy-assistant/actions/runs/46300344633)，`linux-install`任务141463572152成功，验证源码为 `c04b0844c2b55902f3ac5047db75eacf8ca311ef`。标准Ubuntu运行器实际完成新装、增强版故意失败双回滚、原版Caddy升级失败回滚及成功升为增强版，并检查登录和卸载。StartLimit在独立测试场景之间隔离，修正经独立审查；未跳过故障或回滚场景。真实flock争用没有单独断言，不据此宣称已覆盖。

同次工作流已全部完成，test、cloudflare、linux-install三项均成功，包含Go race/vet、CF全量77项和UI单元测试20项。后续纯文档提交只更新记录，产品验证对应上述代码提交。

CF证书/DNS仍为协议测试，未对真实公网账号执行迁入或托管证书操作；免费CPU未测，远程存储未以真实账号验收。Go/CF浏览器28/26项对应此前源码，早于最后后端重定向/分页修正和UI目标值/按钮说明调整；前者由定向回归覆盖，后者由20项单测与语法检查覆盖，未重跑最终UI浏览器。首次Go测试遇到Windows UDP端口权限问题，调整TCP+UDP测试端口分配后全量重跑通过。公开源包、发行包及最终CI结论应另与实际发布提交对应，不由本地回执推断。

---

# v0.2.0历史验收

验收日期：2026-11-29。本页是双部署、10家DNS、网页备份恢复、迁移与存储计划的 **v0.2.0 当前源码候选** 验收记录。所有大文件与隔离测试环境位于E盘；测试使用专用数据目录和loopback端口，不修改瑜伽生产服务。

## 当前已通过

| 范围 | 运行结果 |
| --- | --- |
| Go后端 | `go test ./...`、`go vet ./...`通过，包含DNS、存储、恢复及日志策略回归 |
| 共享网页逻辑 | 18项单元测试通过 |
| 服务器真实浏览器 | 22项通过，包含完整恢复及恢复状态轮询 |
| 真实Caddy集成 | 40项通过，覆盖TLS、Yoga路由、WSS/SSE、重启与配置回退 |
| 服务器网页恢复 | 12项真实Caddy/后台恢复检查通过 |
| Cloudflare代码 | 55项测试、TypeScript检查、根入口Wrangler dry-run构建通过 |
| 真实workerd+D1 | 16项API检查通过，含鉴权、凭据掩码、原生双快照、备份检查及恢复失效旧会话 |
| CF真实浏览器 | 21项通过；测试运行于本地workerd，不是公开Worker |
| 恢复升级专项 | 8项协调专项通过；由独立于写入者的升级审查代理复核通过 |
| 一键下载入口 | 6项隔离合同通过，包含缺系统依赖分支不覆盖发行版本、摘要不符禁止执行 |

证据：[当前版本摘要及源码摘要](evidence/v2-validation-summary.json)、[真实workerd](evidence/v2-workerd-result.json)、[恢复协调专项](evidence/v2-restore-coordination.json)、[bootstrap合同](evidence/v2-bootstrap-result.json)。只发布检查摘要及源码SHA256，不公开原始运行配置、会话、令牌、私钥、测试数据库或原始日志。

CF浏览器验收早于最后一处仅服务器恢复状态轮询修正；共享逻辑单测和修正后的服务器真实浏览器覆盖该改动。恢复取消及中断重试由专项/合同回归覆盖，未冒充公网域名绑定端到端测试。

核心审查总体通过，恢复升级修复已由不同实例独立复核。最终发布仍需对照实际提交及包内BUILD-INFO/SHA256，不能用本页候选记录代替包验档。

## GitHub CI与真实Linux安装

2026-11-29，[CI运行46229305154](https://github.com/nbbk/https-deploy-assistant/actions/runs/46229305154)整体成功，`test`、`cloudflare`、`linux-install`三项均通过。对应代码提交为 `3545bd9801d22f2e8af53bfefe827c13df6534d6`。

`linux-install`在GitHub标准Ubuntu24.04临时运行器上实际完成安装、HTTP登录、systemd服务及Caddy重启、更新和卸载检查。该结果验证真实Linux安装流程，不代表全部Linux发行版或公网证书签发均已验收；测试未配置真实域名或调用公网CA。

## 尚未完成的外部环境验证

- Cloudflare公网Worker部署、真实Custom Domain绑定及免费方案CPU用量尚未实测。本地workerd与Wrangler dry-run不能代替这些结论。
- 新增DNS服务商及阿里云使用官方协议/签名合同测试，没有真实账号逐家验收。
- 本地存储有隔离文件操作验证；七牛Kodo、R2、S3远程通道使用HTTP合同测试，未用真实存储账号读写验收。
- 真实Caddy测试上游为隔离测试服务，不是生产瑜伽数据库、支付或邮件。Cloudflare免费额度、对象存储计费、DNS API资格仍由相应平台决定。

## 历史证据的范围

v0.1.0曾在用户授权区域用独立子域完成Cloudflare真实A/AAAA生命周期，随后清理测试记录、令牌文件和对应测试数据库。[历史API回执](evidence/cloudflare-live-result.json)仅作为当时的真实验证，不称为v0.2.0重新执行过的live验收。

v0.1.0的[本地Pebble证据](evidence/acme-result.json)验证了真实HTTP-01挑战和无重启续期，但不是公网受信任CA签发。历史网关/浏览器/安装合同报告也保留原文件，版本新结果以本页v2报告为准。

## 重跑与打包

```bash
go test ./...
go vet ./...
node --test web/tests/core.test.cjs
npm ci
npm run check
npm test
npm run build
python3 scripts/build-release.py --require-clean
```

真实Caddy集成使用 `tests/integration/gateway.py`，隔离网页验收使用 `tests/integration/ui.py`。每次运行新数据目录；不要复用已有数据库或把本地测试CA安装进系统信任库。真实DNS/存储测试需要目标账号明确授权，不能让普通CI自动使用个人凭据。

正式包从审查通过的干净提交构建，包内BUILD-INFO记录版本与提交，SHA256SUMS对应文件。源码包包含安全的Secrets示例模板，排除实际Secrets、node_modules、.wrangler和运行状态。[发布操作](github-release.md)默认手动触发，可选择开启标签自动发布。
