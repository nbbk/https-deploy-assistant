# 备份位置：本地、七牛 Kodo、Cloudflare R2、S3

在网页“备份与恢复 → 存储位置”新增位置，保存后点击测试。测试会写入、读取并删除独立小对象；失败会显示具体步骤。不要把DNS Token填作对象存储Access Key。密钥只传给后台，不写进GitHub。

| 类型 | Endpoint / Region | 从哪里获取密钥 |
| --- | --- | --- |
| 本地 | 无需云密钥；服务器版固定保存在当前数据目录的 `backups` 子目录（标准安装为 `/var/lib/https-assistant/data/backups`），不接受任意本地路径或用prefix改目录。CF版“本地”是下载到当前电脑，不能作为定时计划位置 | 无 |
| 七牛 Kodo | 选择存储空间实际区域的**S3服务端点和区域ID**；不是CDN下载域名或上传域名 | [七牛密钥管理](https://portal.qiniu.com/user/key) 的AK/SK |
| Cloudflare R2 | 通常 `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`；Region填 `auto`，辖区桶使用控制台对应端点 | [R2控制台](https://dash.cloudflare.com/) → R2 → Manage API Tokens → Object Read & Write，限定桶 |
| S3兼容 | 云商提供的HTTPS S3端点及签名区域，例如AWS桶对应区域；Endpoint只含协议/主机，不含桶名/路径 | 服务商创建专用对象存储Access Key ID/Secret Access Key |

所有远程位置填写私有Bucket名和可选前缀（例如 `https-assistant`），不要开启公共读写。本工具把Bucket作为请求路径处理，Endpoint不能再包含Bucket路径。权限至少覆盖该前缀下的列举、写入、读取、删除，用于下载、测试和保留数量清理。使用临时凭据时填写Session Token并管理其有效期。

七牛：打开[官方S3区域/服务域名表](https://developer.qiniu.com/kodo/4088/s3-access-domainname)，按Bucket区域逐项复制Endpoint和签名Region。此模式使用[七牛官方S3兼容接口](https://developer.qiniu.com/kodo/4096/s3-compatible-sdk)，不需要专用uploadToken或公开下载域名。

R2：依[官方生成S3凭据教程](https://developers.cloudflare.com/r2/api/tokens/)复制Access Key ID和Secret Access Key，后者只展示一次。普通Cloudflare账户API Token不是这两个S3凭据。R2需要账号开通该产品，可能涉及计费授权；本项目不会自动开通或购买R2。只使用Workers免费部署时，可以选择下载备份或已有远程存储。

AWS：依[Access Key教程](https://docs.aws.amazon.com/IAM/latest/UserGuide/access-key-self-managed.html)创建专用凭据，[S3区域端点](https://docs.aws.amazon.com/general/latest/gr/s3.html)按Bucket区域选择。其他S3兼容商按其文档填写；“S3兼容”不代表所有非标准接口均已实测。

远程存储厂商的容量、请求、出网费用独立计算；Cloudflare免费Worker不意味着七牛/R2/S3免费。

自动备份使用上海时间，可设每天或每周、执行时间、位置及保留数量。Worker由每分钟Cron触发检查，达到时段后执行，并非保证整点秒级完成；停机或平台限额导致失败可在网页手动重试。保留清理只触及本工具命名空间里的备份，降低保留数后可能分多次清理，不删除桶中其他文件。

服务器远程备份为完整ZIP；Cloudflare远程备份为原生 `https-assistant-cloudflare-v1` JSON，包含草稿与已应用两个快照。跨模式迁移需要单独选择Portable导出，不能把原生CF备份误称为跨模式包。
