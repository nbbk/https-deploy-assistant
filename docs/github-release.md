# GitHub 测试与安装包发布

Cloudflare原生连接GitHub后的自动部署见[CF教程](cloudflare-deployment.md)。下面是本仓库GitHub Actions测试和服务器安装包发布，互相独立。

## 手动运行测试

Actions → 手动测试 → Run workflow。使用标准Ubuntu公共runner，无large付费runner。包含Go、网页、Worker测试以及真实Linux安装验收。Linux任务仅允许一次性的github-hosted runner：实际安装Caddy与后台、登录、重启、更新、卸载并确认保留数据，最后清理本任务路径。该任务没有测试域名，不申请公网证书；运行成功前不能在报告写“Linux已实测”。

## 手动构建并发布

1. 修改源码、测试并审查，更新源码版本号。
2. 提交后打同版本标签，例如 `v0.3.2`，推送到仓库。
3. Actions → 手动构建并发布安装包 → Run workflow，填写已审查的标签。
4. 流程检出该标签，执行检查、生成Linux双架构/Windows/源码包及SHA256SUMS，然后发布到Releases。

源码版本与标签不一致会失败；工作区有改动会停止制包；已有同名Release拒绝覆盖。修正已发布版本时使用新的版本号。工作流只需要仓库自动提供的GITHUB_TOKEN，不需要DNS密钥或生产配置。

## 可选标签自动发布

默认关闭。在 `.github/workflows/release.yml` 中取消 `push` 和 `tags: ['v*']` 两行注释并提交。以后推送版本标签自动执行相同发布流程，普通main推送不自动制包。要恢复手动模式，重新注释这两行。

无持久构建缓存；失败时仅上传摘要文件供排查，保留一天。Release资产是正式分发文件，不受该一天保留策略影响。

## v0.3增强Caddy制包

构建器下载固定官方Caddy模块，核对模块及zip摘要，在自有临时源码中加入单文件扩展。三个平台包包含增强caddy、依赖许可证与BUILD-INFO来源/扩展摘要；源码包包含扩展和构建器，主应用不引入Caddy依赖。Linux CI使用同一构建器真实安装。复用一份上游源码和Go缓存，不把依赖提交仓库。
