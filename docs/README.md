# 使用文档

本项目管理HTTPS入口、DNS和网关配置，不代替业务数据库备份。

| 任务 | 教程 |
| --- | --- |
| 自有服务器一键安装/更新 | [一键入口](one-click.md)、[包安装和首次登录](installation.md) |
| 安装后设置或更换管理域名 | [管理域名维护](installation.md#安装后设置或更换管理域名) |
| Cloudflare免费部署/GitHub自动更新 | [Cloudflare部署](cloudflare-deployment.md) |
| DNS密钥怎么取、表单怎么填 | [10家服务商教程](providers.md)、[DNS与证书](dns-and-https.md) |
| 创建站点、迁入域名、证书、路径分流和维护 | [站点配置与日常维护](site-management.md) |
| 本地/七牛/R2/S3备份位置 | [存储配置](backup-storage.md) |
| 网页备份、恢复、搬家 | [备份迁移](backup-migration.md) |
| 日志、服务重启、命令行恢复兜底 | [运营维护](operations.md) |
| 瑜伽与其他业务反代规则 | [模板配置](templates.md) |
| GitHub测试与安装包发布 | [手动/自动发布](github-release.md) |
| 已验证内容与边界 | [验证记录](validation.md) |

日常流程：选择部署模式 → 登录 → 配置DNS → 添加网站上游 → 应用 → 检查HTTPS。示例域名不代表已配置的真实网站。
