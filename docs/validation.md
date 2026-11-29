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
