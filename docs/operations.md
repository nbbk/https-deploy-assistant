# 备份、迁移、日志和故障处理

## 日常网页操作

日常备份、确认恢复和搬家使用[网页备份迁移教程](backup-migration.md)，远程位置见[存储教程](backup-storage.md)。下面的CLI流程供管理员在后台无法启动时维护，不能与网页恢复同时执行。

## 离线完整ZIP恢复兜底

以下命令仅用于服务器版完整ZIP，不用于CF portable JSON。ZIP包含本网关配置、密钥和证书，不包含上游业务数据库。先停用相关自动任务并安排维护窗口。

### 恢复到新目录

新机先完成基础安装，确认系统版本、二进制版本和网络条件。备份所属版本应与恢复工具兼容。备份通过安全渠道上传为 `/root/gateway-backup.zip` 并 `chmod 600`。

下面使用一个全新目录；如目录已存在，换一个新名称，不要删除它来绕过检查。

```bash
sudo /opt/https-assistant/bin/https-assistant restore \
  --backup /root/gateway-backup.zip \
  --data-dir /var/lib/https-assistant/restore-20261129
sudo chown -R https-assistant:https-assistant /var/lib/https-assistant/restore-20261129
```

检查新目录 `config.json`：管理监听必须仍为 loopback、管理域名属于自己、Caddy socket 为本机专用路径；恢复会把证书目录改为新恢复目录的 `caddy` 子目录。迁移服务器 IP 改变时，应在后续网页核对站点公网 IP 并明确应用更新；还原本身不会静默修改公网 DNS。

准备新的 Caddy 配置并离线校验：

```bash
sudo sh -c 'umask 077; /opt/https-assistant/bin/https-assistant render --data-dir /var/lib/https-assistant/restore-20261129 > /var/lib/https-assistant/restore-initial.json'
sudo chown https-assistant:https-assistant /var/lib/https-assistant/restore-initial.json
sudo -u https-assistant /opt/https-assistant/bin/caddy validate --config /var/lib/https-assistant/restore-initial.json
```

校验通过后安排短暂网关切换窗口，保留 SSH 登录以便回退。不要把这一步表述为业务应用本身的数据恢复。

```bash
sudo systemctl stop https-assistant.service https-assistant-caddy.service
sudo cp -p /var/lib/https-assistant/initial.json /var/lib/https-assistant/initial.before-restore.json
# --resume 使用 autosave；先移存旧运行配置，避免启动时覆盖新恢复配置。
sudo sh -c 'if test -f /var/lib/https-assistant/caddy-config/caddy/autosave.json; then mv /var/lib/https-assistant/caddy-config/caddy/autosave.json /var/lib/https-assistant/caddy-config/caddy/autosave.before-restore.json; fi'
sudo cp -p /var/lib/https-assistant/restore-initial.json /var/lib/https-assistant/initial.json
sudo mkdir -p /etc/systemd/system/https-assistant.service.d
sudo tee /etc/systemd/system/https-assistant.service.d/restore.conf >/dev/null <<'UNIT'
[Service]
ExecStart=
ExecStart=/opt/https-assistant/bin/https-assistant serve --data-dir /var/lib/https-assistant/restore-20261129
UNIT
sudo systemctl daemon-reload
sudo systemctl start https-assistant-caddy.service https-assistant.service
sudo systemctl status https-assistant-caddy.service https-assistant.service --no-pager
```

若此前已有 `restore.conf`，操作前另外保存它，不能覆盖后忘记原活动目录。每次恢复使用不同的备份文件名，避免覆盖上一份回退材料。

验证管理登录、DNS 连接、每个站点域名、TLS 和应用业务。通过后再安排旧配置目录的保留和清理；不要立即删除证书私钥或旧备份。若失败：停止两服务，恢复 `initial.before-restore.json`、原 `restore.conf`（首次恢复则移走新建的 override）、原 autosave，再 daemon-reload 并启动两服务。业务应用数据没有被该工具替换。

## 日常服务操作

```bash
# 查看服务状态和最近日志
sudo systemctl status https-assistant.service https-assistant-caddy.service --no-pager
sudo journalctl --namespace=https-assistant -u https-assistant.service -n 100 --no-pager
sudo journalctl --namespace=https-assistant -u https-assistant-caddy.service -n 100 --no-pager
# 只重启管理后台：不停止当前网关转发
sudo systemctl restart https-assistant.service
# 重启 HTTPS 网关：会短暂影响经过本机的站点连接
sudo systemctl restart https-assistant-caddy.service
# 开机自启
sudo systemctl enable https-assistant.service https-assistant-caddy.service
```

不要把 `caddy reload --config` 手动指向另一个项目配置。本网关专用实例的配置以网页保存并应用的状态为准，外部更改会被诊断标为不一致；系统不会自动覆盖不明配置。

## 故障定位

| 现象 | 核对方法 |
| --- | --- |
| 管理页面打不开 | SSH 隧道是否存活；`systemctl status https-assistant`；本机 `curl -I http://127.0.0.1:9080` |
| DNS 失败 | 区域名/Zone ID 是否正确；Token 是否只授予该区域并有写权限；看具体云 API 错误 |
| 配置成功但 HTTPS 未就绪 | 域名 A/AAAA、80/443 公网可达、CAA 限制、CA 错误日志、系统时间、磁盘 |
| IPv4 正常但部分用户打不开 | 是否存在错误 AAAA；没有 IPv6 时不要发布 AAAA |
| 502 | 本机 `curl -I http://127.0.0.1:业务端口`，核对服务监听和容器端口映射 |
| 管理正常但站点不通 | 分别检查 Caddy、DNS、TLS、上游；不要重装应用数据库 |
| 瑜伽登录/支付 URL 变成 HTTP | 核对 APP_URL 和内部 Nginx HTTPS 转发处理，见[模板教程](templates.md) |
| 备份恢复失败 | 使用新空目录、正确版本、原始完整 ZIP，检查磁盘；不要先删除现用系统 |
| 提示配置被外部修改 | 核对独占实例/socket，查看谁手动 reload；保留现场后根据已确认配置恢复 |

公网可读检查示例：

```bash
getent ahosts app.example.com
curl -I https://app.example.com
openssl s_client -connect app.example.com:443 -servername app.example.com </dev/null
ss -ltnup '( sport = :80 or sport = :443 or sport = :9080 )'
df -h /var/lib/https-assistant
```

域名必须替换成自己的。不要把 Token、密码、私钥或备份内容粘贴到公开问题报告。

## 日志和空间

两服务使用专用 journald namespace `https-assistant`，安装配置的持久日志上限 100MiB、运行时日志上限 32MiB、保留时间 7 天，保留至少 1GiB 空间。日志轮转在写入/轮转时生效，不是逐字节硬配额；超低磁盘仍需要处理。它只调整本工具日志，不修改其他服务的全局日志配置。

应用任务记录有固定保留数量。Caddy 的证书/账号目录是运行数据，不能当缓存随意删除；手动下载的 ZIP、旧版本包、旧恢复目录由操作者安排保留。查看 namespace 空间：

```bash
sudo journalctl --namespace=https-assistant --disk-usage
sudo journalctl --namespace=https-assistant --rotate --vacuum-size=100M --vacuum-time=7d
```


### 网页查看日志策略与清理任务

在管理设置中的日志/空间卡查看当前部署模式的策略。标准服务器安装由专用journald namespace限制日志：持久100MiB、运行时32MiB、7天保留、预留1GiB。网页显示“安装配置已核对”表示安装模板存在且内容符合预期，并不等于实时测量了journald用量；实际空间用上面的journalctl命令核对。

“清理已完成任务”只清除已经结束的任务记录，运行中/等待中的任务保留。这不会删除系统journal、备份、网站、证书或DNS记录。网页没有root权限，不会通过按钮修改宿主journald配置。

CF版没有本机日志磁盘，Workers持久观测默认关闭；后台保留有限任务记录，并定期清理过期会话和登录尝试记录，减少D1历史积累。Cloudflare控制台日志及计费保留规则仍以平台为准。清理任务不能代替远程备份保留策略或删除业务数据。

若采用自定义服务安装而没有标准namespace配置，页面应显示未核对状态；按安装教程配置服务后再核对，不能仅凭模板宣称已生效。日志限制只作用本工具，其他应用、手动下载备份和磁盘上的旧文件仍需分别管理。
