# HTTP API v1（v0.3扩展）

默认本地127.0.0.1:9080；初始化仅CLI，管理域名配置仅 CLI（安装后运行 `https domain`，无对应 HTTP 写接口；网页业务域名配置不改变管理域名）。成功`{data:...}`，失败`{error:{code,message}}`。所有写请求需要同源Origin或Referer；登录之外还需要登录Cookie及`X-CSRF-Token`。GET /api/session返回CSRF。请求JSON最大64KiB，上传ZIP256MiB。

|路径|行为|
|---|---|
|GET /api/session|initialized/authenticated/csrfToken/username/version|
|POST /api/login|username,password -> session|
|POST /api/logout|注销|
|POST /api/password|currentPassword,newPassword；成功使全部会话失效|
|GET /api/status|version/managementDomain/caddy{available,state,message}/siteCount/appliedCount/dnsProviderCount|
|GET/POST /api/providers|列出/保存DNS连接|
|PUT/DELETE /api/providers/{id}|更新/删除连接；被站点使用时不能改类型区域或删除|
|POST /api/providers/{id}/test|只读区域访问测试，返回ok/message，不宣称写权限通过|
|GET/POST /api/sites|列出/保存草稿|
|PUT /api/sites/{id}|保存草稿，不即时改变线上|
|POST /api/sites/{id}/apply|返回202 Job，后台按DNS→Caddy执行|
|DELETE /api/sites/{id}|返回202 Job，移除网关路由，不删除后端/DNS/证书|
|POST /api/sites/{id}/check|dns/upstream/tls各自ok/message，warnings[]|
|GET /api/jobs 与 /api/jobs/{id}|查询任务，最多保留100项|
|GET /api/diagnostics|checks[{name,status:ok/warning/error,message}]|
|GET /api/backup|下载ZIP，含DNS凭据/证书私钥，不含业务数据|
|POST /api/backup/inspect|multipart file，返回备份摘要；不执行恢复|

Provider写入字段：name/type(cloudflare,alidns)/zone/zoneId(Cloudflare可选)/credentials。Cloudflare凭据apiToken；阿里云accessKeyId/accessKeySecret。更新不传credentials则保留。读取id/name/type/zone/zoneId/hasCredentials/updatedAt，无凭据。

Site写入字段：name/domains[]/template(generic,yoga)/upstream/providerId(空为手动DNS)/ipv4/ipv6/enabled/streaming。读取增加id/status(draft,applied,error)/lastError/tlsStatus(unchecked,pending,ready,error)/updatedAt。status=applied仅表明配置加载，HTTPS必须另check。普通应用不直接接管已占用记录；v0.3须走迁入预览与明确确认流程；工具创建记录可更新/移除IPv4或IPv6，站点删除仍保留DNS。

Job: id/siteId/state(queued,running,succeeded,failed)/stage/message/createdAt/finishedAt。写操作并发返回409 busy。时间均UTC ISO8601，由UI转本地时间。

CLI见 --help；本项目不开放任意命令/raw Caddy配置或管理端点代理功能。


## 0.2 双模式扩展

Cloudflare具体合同见 [cloudflare/API.md](cloudflare/API.md)，统一存储及计划见 [cloudflare/STORAGE-API.md](cloudflare/STORAGE-API.md)。Go完整ZIP网页恢复流程：multipart `POST /api/backup/inspect`取得taskId/checksum；`POST /api/backup/restore`提交系统保存的 `{taskId,checksum}` 返回202；`GET /api/backup/restore/status`查询任务。摘要值由界面传递，不要求用户输入。成功后会话失效，使用备份账号登录。

`GET /api/backup/portable`为跨模式配置导出。CF默认导出为https-assistant-cloudflare-v1原生双快照，使用?portable=1才为portable；导入保持目标部署配置/管理员，并将网站作为草稿，needsApply提示后续应用。存储接口使用local/kodo/r2/s3；Go远程文件为完整ZIP，CF远程为原生双快照JSON。两者文件范围不能混用。

CF恢复持久任务每次推进一站点；页面可POST resume继续，离页后由根Wrangler的单个每分钟Cron续跑。该频率同时用于检查上海时间自动备份计划，不表示每分钟创建备份。


日志设置：`GET /api/logging`返回模式及日志/任务保留策略。服务器installedVerified只核对安装配置，不是实时journal容量或运行生效证明。`POST /api/jobs/clear`需正常Origin/session/CSRF，只清已结束任务，保留运行中任务，不操作系统journal或业务数据。

## v0.3管理流程

新增站点向导探测、已有记录迁入预览/确认/撤回、证书详情、恢复前副本下载/回退、路径分流及快捷维护。页面操作见[站点配置与日常维护](docs/site-management.md)。写操作沿用同源会话及CSRF，预览确认值由页面自动携带；用户无需手填摘要。具体字段与模式差异见 [Go v0.3合同](GO-V3-API.md) 和 [CF v0.3合同](cloudflare/CF-V3-API.md)。增强Caddy的构建与私有接口见 [扩展合同](CADDY-EXTENSION.md)。

路径规则默认保留URI，按最长路径段前缀匹配；复制站点清除原有所有权及运行状态，批量检查返回逐项实际结果。CF证书期限允许为空，不能以成功绑定推断证书到期日。
