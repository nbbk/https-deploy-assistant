# DNS服务商填写与获取教程

区域域名统一填写 `example.com`，站点域名例如 `app.example.com` 在网站页面填写。密钥不是账号登录密码；保存后不回显，编辑时留空表示保留。读取测试成功表示能查询区域，不保证写权限和公网传播均成功。

Cloudflare版的业务域名接入仅支持本账户活动CF区域；下面10家的DNS管理能力不代表10家均可直接绑定免费Worker。自有服务器版可使用所有已实现适配器。没有真实账号的服务商仅有协议测试，详见验证报告。

<a id="cloudflare"></a>

## Cloudflare

进入个人资料 → API Tokens → Create Token → Edit zone DNS。将令牌完整填入 apiToken；Zone ID 在域名 Overview 右侧，账号ID不能替代Zone ID。权限 DNS Edit + Zone Read，资源只选目标域名。

[打开凭据控制台](https://dash.cloudflare.com/profile/api-tokens) · [官方API及权限文档](https://developers.cloudflare.com/dns/manage-dns-records/how-to/create-dns-records/)

| 表单字段 | 填写内容 |
| --- | --- |
| 区域域名 | 权威DNS区域的完整域名，例如example.com |
| 区域ID | 按服务商提示填写；不要求时可留空 |
| apiToken | 必填；从下方官方凭据控制台获取；不会回显已保存值 |

权限：DNS Edit 和 Zone Read，限制为指定区域。

<a id="alidns"></a>

## 阿里云 DNS

在RAM控制台创建专用子用户，启用OpenAPI访问，创建AccessKey。AccessKey ID填accessKeyId，AccessKey Secret填accessKeySecret；Secret仅创建时显示。授予目标域名的DescribeDomainInfo、DescribeSubDomainRecords、AddDomainRecord、UpdateDomainRecord、DeleteDomainRecord。

[打开凭据控制台](https://ram.console.aliyun.com/users) · [官方API及权限文档](https://help.aliyun.com/zh/dns/api-alidns-2015-01-09-overview)

| 表单字段 | 填写内容 |
| --- | --- |
| 区域域名 | 权威DNS区域的完整域名，例如example.com |
| 区域ID | 按服务商提示填写；不要求时可留空 |
| accessKeyId | 必填；从下方官方凭据控制台获取；不会回显已保存值 |
| accessKeySecret | 必填；从下方官方凭据控制台获取；不会回显已保存值 |

权限：RAM 子账号指定域名查询与记录增删改。

<a id="dnspod"></a>

## 腾讯云 DNSPod

进入腾讯云CAM → API密钥管理，创建专用子用户密钥。SecretId填secretId，SecretKey填secretKey。这里使用腾讯云API 3.0密钥，不是旧DNSPod ID,Token组合。授予目标域名查询、记录列表及创建/修改/删除权限。

[打开凭据控制台](https://console.cloud.tencent.com/cam/capi) · [官方API及权限文档](https://cloud.tencent.com/document/product/1427/54337)

| 表单字段 | 填写内容 |
| --- | --- |
| 区域域名 | 权威DNS区域的完整域名，例如example.com |
| 区域ID | 按服务商提示填写；不要求时可留空 |
| secretId | 必填；从下方官方凭据控制台获取；不会回显已保存值 |
| secretKey | 必填；从下方官方凭据控制台获取；不会回显已保存值 |

权限：CAM 子账号 DNSPod 指定域名记录权限。

<a id="huaweicloud"></a>

## 华为云 DNS

进入IAM专用用户 → 安全设置/访问密钥，创建AK/SK；下载凭据中的Access Key Id填accessKeyId，Secret Access Key填secretAccessKey。在云解析服务公网域名详情取Zone ID填区域ID，不能填写IAM项目ID。授予对应公网区域及记录集管理权限。

[打开凭据控制台](https://console.huaweicloud.com/iam/) · [官方API及权限文档](https://support.huaweicloud.com/api-dns/dns_api_70002.html)

| 表单字段 | 填写内容 |
| --- | --- |
| 区域域名 | 权威DNS区域的完整域名，例如example.com |
| 区域ID | 必填；从目标区域详情获取，不是账号ID |
| accessKeyId | 必填；从下方官方凭据控制台获取；不会回显已保存值 |
| secretAccessKey | 必填；从下方官方凭据控制台获取；不会回显已保存值 |

权限：IAM 指定公网Zone查询和recordset管理。

<a id="volcengine"></a>

## 火山引擎 DNS

在IAM访问密钥管理创建子用户AK/SK；Access Key ID填accessKeyId，Secret Access Key填secretAccessKey。在云解析域名详情取得ZID填区域ID，区域域名填example.com；不是账号ID或服务地域名。使用目标域名解析记录所需查询及增删改授权。

[打开凭据控制台](https://console.volcengine.com/iam/keymanage/) · [官方API及权限文档](https://docs.volcengine.com/docs/TrafficRouteDNSSuite/APIlist)

| 表单字段 | 填写内容 |
| --- | --- |
| 区域域名 | 权威DNS区域的完整域名，例如example.com |
| 区域ID | 必填；从目标区域详情获取，不是账号ID |
| accessKeyId | 必填；从下方官方凭据控制台获取；不会回显已保存值 |
| secretAccessKey | 必填；从下方官方凭据控制台获取；不会回显已保存值 |

权限：IAM 指定域名DNS记录管理。

<a id="route53"></a>

## AWS Route 53

在IAM专用用户的Security credentials创建Access Key，Access key ID填accessKeyId，Secret access key填secretAccessKey。Route53 → Hosted zones → 目标公网区域取Hosted zone ID。临时STS凭据必须同时填写sessionToken且到期后更新，长期凭据留空。IAM限制该HostedZone的GetHostedZone、ListResourceRecordSets、ChangeResourceRecordSets。Route53服务本身可能收费，与Cloudflare免费Workers无关。

[打开凭据控制台](https://console.aws.amazon.com/iam/) · [官方API及权限文档](https://docs.aws.amazon.com/Route53/latest/APIReference/API_ChangeResourceRecordSets.html)

| 表单字段 | 填写内容 |
| --- | --- |
| 区域域名 | 权威DNS区域的完整域名，例如example.com |
| 区域ID | 必填；从目标区域详情获取，不是账号ID |
| accessKeyId | 必填；从下方官方凭据控制台获取；不会回显已保存值 |
| secretAccessKey | 必填；从下方官方凭据控制台获取；不会回显已保存值 |
| sessionToken | 可选；临时凭据使用时必填，长期凭据留空 |

权限：GetHostedZone、ListResourceRecordSets、ChangeResourceRecordSets 限定HostedZone。

<a id="digitalocean"></a>

## DigitalOcean

进入API → Tokens → Generate New Token，复制完整Personal Access Token到apiToken，授予domain读取和记录创建/更新/删除所需scope。域名必须已添加在Networking → Domains中；域名字段填完整区域名。

[打开凭据控制台](https://cloud.digitalocean.com/account/api/tokens) · [官方API及权限文档](https://docs.digitalocean.com/reference/api/reference/domain-records/)

| 表单字段 | 填写内容 |
| --- | --- |
| 区域域名 | 权威DNS区域的完整域名，例如example.com |
| 区域ID | 按服务商提示填写；不要求时可留空 |
| apiToken | 必填；从下方官方凭据控制台获取；不会回显已保存值 |

权限：domain read/create/update/delete。

<a id="hetzner"></a>

## Hetzner Cloud DNS

进入Hetzner Console，选择存放DNS区域的Project → Security → API Tokens → Generate API token，选择Read & Write，填apiToken。使用新的Cloud DNS API，不填旧dns.hetzner.com令牌；目标区域必须在该项目中。

[打开凭据控制台](https://console.hetzner.com/) · [官方API及权限文档](https://docs.hetzner.cloud/reference/cloud)

| 表单字段 | 填写内容 |
| --- | --- |
| 区域域名 | 权威DNS区域的完整域名，例如example.com |
| 区域ID | 按服务商提示填写；不要求时可留空 |
| apiToken | 必填；从下方官方凭据控制台获取；不会回显已保存值 |

权限：项目API Token Read & Write；使用新Cloud API。

<a id="porkbun"></a>

## Porkbun

进入Account → API Access创建API Key，API Key填apiKey，Secret API Key填secretApiKey。随后进入Domain Management，对目标域名开启API Access，否则密钥有效仍不能操作该域名。

[打开凭据控制台](https://porkbun.com/account/api) · [官方API及权限文档](https://porkbun.com/api/json/v3/documentation)

| 表单字段 | 填写内容 |
| --- | --- |
| 区域域名 | 权威DNS区域的完整域名，例如example.com |
| 区域ID | 按服务商提示填写；不要求时可留空 |
| apiKey | 必填；从下方官方凭据控制台获取；不会回显已保存值 |
| secretApiKey | 必填；从下方官方凭据控制台获取；不会回显已保存值 |

权限：创建API密钥并为具体域名开启API Access。

<a id="godaddy"></a>

## GoDaddy

进入Developer Portal → API Keys → Create New API Key，选择Production。Key填apiKey，Secret填apiSecret；OTE测试环境密钥不能用于正式接口。当前使用classic/v1 sso-key兼容接口，不接受PAT/v3令牌；官方弃用计划与账号可用性以控制台最新说明为准。目标域名需在该账号且使用GoDaddy权威DNS；账号是否获DNS API资格以官方当前政策及接口实际返回为准。

[打开凭据控制台](https://developer.godaddy.com/keys) · [官方API及权限文档](https://developer.godaddy.com/doc/endpoint/domains)

| 表单字段 | 填写内容 |
| --- | --- |
| 区域域名 | 权威DNS区域的完整域名，例如example.com |
| 区域ID | 按服务商提示填写；不要求时可留空 |
| apiKey | 必填；从下方官方凭据控制台获取；不会回显已保存值 |
| apiSecret | 必填；从下方官方凭据控制台获取；不会回显已保存值 |

权限：Production API Key；域名在账号且使用GoDaddy权威DNS。
