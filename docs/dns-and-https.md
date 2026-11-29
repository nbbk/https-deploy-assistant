# 自动 DNS 与 HTTPS

自动 DNS 的含义是使用授权 API 创建/调整域名的 A/AAAA 记录。证书验证使用 Caddy 的标准 HTTP-01/TLS-ALPN-01 流程；**不是 DNS-01**，首版不支持通配符证书。域名需要真正指向网关，并能从公网访问 80/443。

## Cloudflare

在 Cloudflare 为一个指定区域创建 API Token，授予 DNS 编辑权限；如连接检测需要读取区域，附加 Zone Read。资源范围只选择要使用的域名区域，不要选择全部账户。后台填写连接名称、区域域名、Zone ID 和 Token。不要使用 Global API Key。

自动创建的记录采用 DNS only，不自动启用 CDN 橙云。已有不一致记录会提示冲突；不要为方便申请证书而悄悄替换正在承载其他业务的记录。域名处在 Cloudflare 区域外时，本工具拒绝写入。

官方参考：[API Token 权限](https://developers.cloudflare.com/fundamentals/api/reference/permissions/)、[Token 模板](https://developers.cloudflare.com/fundamentals/api/reference/template/)。

## 阿里云 DNS

创建只供本工具使用的 RAM 用户 AccessKey，不用主账号 AccessKey。后台填写区域域名、AccessKey ID 和 AccessKey Secret。策略只开放该域名下工具需要的查询、新增、修改、删除记录操作；不要授权域名转移、账号管理或全部云产品。

示例（把 `ACCOUNT_ID` 和 `example.com` 替换成自己的值）：

```json
{
  "Version": "1",
  "Statement": [{
    "Effect": "Allow",
    "Action": ["alidns:DescribeDomainInfo"],
    "Resource": ["*"]
  }, {
    "Effect": "Allow",
    "Action": [
      "alidns:DescribeSubDomainRecords",
      "alidns:AddDomainRecord",
      "alidns:UpdateDomainRecord",
      "alidns:DeleteDomainRecord"
    ],
    "Resource": ["acs:alidns::ACCOUNT_ID:domain/example.com"]
  }]
}
```

官方权限表中 `DescribeDomainInfo` 不支持按域名资源限定，因此单独授予这一个只读动作的 `Resource: *`；记录查询和增删改仍限定指定域名。不同阿里云区域和产品控制台可能要求额外的只读动作；应以返回的具体拒绝动作和官方权限表为准，不要为绕过报错直接改为管理员权限。本工具不需要在网页列出账号全部域名。

官方参考：[DNS 自定义权限](https://www.alibabacloud.com/help/en/dns/alibaba-cloud-dns-custom-permission-policy-reference-dns)、[动作与资源表](https://www.alibabacloud.com/help/en/dns/api-alidns-2015-01-09-ram)。

## 添加站点

1. 在“DNS 连接”保存专用凭据并测试。
2. 在站点填写完整域名、上游地址，选择 DNS 连接并填写本服务器公网 IPv4；有可用公网 IPv6 时才填写 IPv6。
3. 保存草稿后应用。任务依次检查配置、写入 DNS、加载 Caddy；完成后点击站点“检查”分别确认 DNS、上游和 HTTPS 就绪。
4. DNS 生效可能受 TTL 和递归缓存影响。若提示等待 DNS 或证书，先看具体状态，不反复删除重建。
5. 从手机蜂窝网络打开 HTTPS 域名，核对证书域名、有效期和页面；本机访问成功不等于公网路由已验证。

DNS 连接只要仍被草稿或已应用站点引用，就不能删除或变更区域/类型。仅修改草稿还不够：先应用移除该连接的配置，再删除连接，避免破坏仍在生效的站点和后续备份恢复。

未选择 DNS 连接时支持自己在域名商手动维护解析。DDNS 动态公网 IP 自动探测、自动改 NS、购买域名、通配符及任意 DNS 服务商插件不在首版范围内。

## 续期条件

Caddy 自动续期，证书和 ACME 账号数据持久保存。持续保留解析正确、端口可达、时间同步、可写空间和 Caddy 服务运行；无需每天自己写申请证书任务。续期失败会保留现有证书并重试，但任何软件都不能保证在域名失效、端口长期封锁或磁盘满时继续签发。

官方参考：[Caddy 自动 HTTPS](https://caddyserver.com/docs/automatic-https)、[CA 速率限制](https://letsencrypt.org/docs/rate-limits/)。调试公共域名时使用 CA staging，避免不断消耗正式签发限额。
