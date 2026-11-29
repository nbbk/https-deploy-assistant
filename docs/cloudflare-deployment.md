# Cloudflare 免费版与 GitHub 自动部署

Cloudflare 版运行于 Workers + D1，不运行 Caddy 或 systemd。界面使用同一套玻璃后台，网站流量由 Cloudflare 边缘转发。自有服务器版仍使用 Go + SQLite + Caddy。

## 免费范围与域名条件

截至2026-11-29，Workers Free 每日100,000请求、每请求10ms CPU；后台与被代理网站的请求都会计入额度。D1也有每日读写及存储限制，超限时请求可能失败，系统不会自动升级为付费方案。不要把免费方案理解成无限流量。

- [Workers 免费限制](https://developers.cloudflare.com/workers/platform/limits/)
- [D1 价格与免费额度](https://developers.cloudflare.com/d1/platform/pricing/)
- [Workers Builds 构建额度](https://developers.cloudflare.com/workers/ci-cd/builds/limits-and-pricing/)
- [官方 GitHub 集成教程](https://developers.cloudflare.com/workers/ci-cd/builds/git-integration/)

Worker业务域名必须属于当前账号的 active Cloudflare Zone。其他服务商可管理DNS，但不能只在外部DNS加CNAME便宣称接入免费Worker自定义域名。域名注册商可以不在Cloudflare，权威DNS区域需满足Cloudflare接入条件。[官方Custom Domains说明](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)

上游应填写公网可达的业务域名；Cloudflare不能访问你电脑的 `127.0.0.1`。内网业务可先配置[Cloudflare Tunnel](https://developers.cloudflare.com/tunnel/get-started/)，服务器仍需运行cloudflared。管理域名与业务域名不能互相代理形成循环。

## 连接 GitHub

1. 在Cloudflare进入Workers & Pages，创建Worker并连接本项目GitHub仓库。首次按平台提示授权GitHub读取该仓库。
2. 根目录选择仓库根目录 `/`，安装命令 `npm ci`，构建命令 `npm run build`，部署命令 `npm run deploy`。
3. 保持Worker名称与根Wrangler中的name/WORKER_NAME一致。按向导填写3个Secrets：ADMIN_KEY、APP_KEY、CF_API_TOKEN；首次部署D1绑定由配置自动准备，不要求手工粘贴建表SQL。
4. 首次部署后，在该Worker的 **Settings → Variables and Secrets** 页面一次补齐两个文本变量：`MANAGEMENT_HOST`（实际后台完整主机名，不含协议路径）和 `CF_ACCOUNT_ID`（账号ID），保存并部署配置。若没有在向导填Secrets，也在同一页面一次填齐上述3个Secrets。这里配置的是运行时变量，不是Build variables。
5. 打开该主机名登录。后续推送连接分支会自动构建部署；`keep_vars`保留通过控制台配置的运行时变量。GitHub Actions用于安装包测试/发布，与Workers Builds是独立入口。

首次GitHub授权和账号权限选择必须由账号持有人完成，自动部署不会跳过Cloudflare平台授权。

## 变量与密钥

具体变量以 根目录 `wrangler.jsonc` 和该目录API说明为准。原生 Workers Builds 处理部署授权，无需额外在构建环境填写自制部署脚本的Token。运行时Secrets只填Cloudflare部署设置，不能提交GitHub。

| 名称 | 填写方法 |
| --- | --- |
| MANAGEMENT_HOST | 后台精确主机名，例如 `https-assistant.你的账号子域.workers.dev`，不含协议和路径 |
| CF_ACCOUNT_ID | Cloudflare控制台账号ID，不是Zone ID |
| WORKER_NAME | 实际Worker名称，与配置一致 |
| CF_API_TOKEN | 专用API Token，权限按Worker部署及域名管理教程，限制账号和区域 |
| ADMIN_KEY | 至少32随机字节生成的管理员访问密钥，首次用于换取登录会话；不是短密码 |
| APP_KEY | 独立32随机字节加密主密钥，保护DNS凭据；恢复时需保留或正确迁移 |

[API Token创建入口](https://dash.cloudflare.com/profile/api-tokens)、[账号与Zone ID位置](https://developers.cloudflare.com/fundamentals/account/find-account-and-zone-ids/)。DNS专用Token与部署Token用途不同，普通DNS编辑权限不代表能部署Workers或创建D1。

域名配置应用成功、DNS传播完成与HTTPS证书就绪是不同状态。以后台检查结果和实际访问为准。

本项目使用原生 `wrangler deploy`。Wrangler配置刻意不含 `route` 或 `routes`，网页管理的动态自定义域名继续由Cloudflare API维护；不要自行添加空routes列表。


## 首次生成两份密钥

在自己的电脑终端（已安装Python 3）执行以下命令，它只在本机生成随机值，不联网：

```bash
python -c "import secrets; print('ADMIN_KEY='+secrets.token_urlsafe(32)); print('APP_KEY='+secrets.token_urlsafe(32))"
```

Windows没有python别名时使用 `py -3 -c` 代替 `python -c`。把两行等号后的值分别复制到Cloudflare部署Secrets，同一份值不要重复用于两个字段。ADMIN_KEY用于登录；APP_KEY用于加密配置。把它们保存到自己的密码管理器，不粘贴到GitHub issue、公开构建日志或教程；不要在CI运行该输出命令。若缺Python，可在本机Node.js终端执行：

```bash
node -e "const c=require('node:crypto'); for(const k of ['ADMIN_KEY','APP_KEY']) console.log(k+'='+c.randomBytes(32).toString('base64url'))"
```

## 运行时 Cloudflare Token 权限

打开[API Tokens](https://dash.cloudflare.com/profile/api-tokens) → Create Token → Create Custom Token：

- Account → Workers Scripts → Edit，限定部署Worker所在账号；用于Worker自定义域名读取/绑定管理。
- Zone → Zone → Read，限定需要接入的区域，用于确认Zone归属和状态。
- Zone → DNS → Read，读取已有解析冲突；如果还用此Token作为Cloudflare DNS连接去新增/更新记录，则改为DNS → Edit。

保存生成的完整Token到 `CF_API_TOKEN` Secret；账号ID填 `CF_ACCOUNT_ID`。不要使用Global API Key。域名挂载权限以[Workers Domains官方接口](https://developers.cloudflare.com/api/resources/workers/subresources/domains/methods/update/)为准，DNS编辑Token不能替代Workers Scripts权限。此Token是应用运行时使用，与Cloudflare原生GitHub部署授权不同。

仓库根package.json是部署入口，npm ci会安装cloudflare子目录依赖。根wrangler.jsonc是唯一部署配置，使用共享web/provider源文件。不要使用子目录裁剪链接，否则会丢失共享资源。[官方部署按钮限制](https://developers.cloudflare.com/workers/platform/deploy-buttons/#limitations)。


### 首次向导的实际边界

[官方部署按钮文档](https://developers.cloudflare.com/workers/platform/deploy-buttons/#worker-environment-variables-and-secrets)规定文本变量从Wrangler的vars读取，Secrets从安全示例文件读取。package.json的cloudflare.bindings只补充说明，没有官方保证它能单独声明未在Wrangler中的文本输入。

因此本项目没有把MANAGEMENT_HOST/CF_ACCOUNT_ID写成空vars，避免以后Git更新覆盖你已配置的值。首次必须在上述同一个控制台页面补齐这两项；未配置时后台会提示配置缺失，不能把这时的503当作安装已可登录。配置完成后无需每次更新再填。此方案自动完成构建和D1准备，但不宣称完全零配置。

## 证书详情的可选权限

v0.3的证书页面可读取Cloudflare证书包详情。需要显示平台提供的到期信息时，为运行时 `CF_API_TOKEN` 增加 Zone → SSL and Certificates → Read，范围仅限所管理区域；无需为此增加写权限或购买证书产品。[官方证书包读取接口及权限](https://developers.cloudflare.com/api/typescript/resources/ssl/subresources/certificate_packs/methods/list/)。

没有该权限、平台未返回可匹配证书或期限缺失时，页面保留平台托管/未知状态。基础Worker绑定管理不要求为证书详情额外授权，未知期限不等于证书已过期。
