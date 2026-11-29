# HTTP API v1（0.1.0）

默认本地127.0.0.1:9080；初始化仅CLI，管理域名配置仅CLI。成功`{data:...}`，失败`{error:{code,message}}`。所有写请求需要同源Origin或Referer；登录之外还需要登录Cookie及`X-CSRF-Token`。GET /api/session返回CSRF。请求JSON最大64KiB，上传ZIP256MiB。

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

Site写入字段：name/domains[]/template(generic,yoga)/upstream/providerId(空为手动DNS)/ipv4/ipv6/enabled/streaming。读取增加id/status(draft,applied,error)/lastError/tlsStatus(unchecked,pending,ready,error)/updatedAt。status=applied仅表明配置加载，HTTPS必须另check。自动DNS已占用记录一律不接管；工具创建记录可更新/移除IPv4或IPv6，站点删除仍保留DNS。

Job: id/siteId/state(queued,running,succeeded,failed)/stage/message/createdAt/finishedAt。写操作并发返回409 busy。时间均UTC ISO8601，由UI转本地时间。

CLI见 --help；本项目不开放任意命令/raw Caddy配置或管理端点代理功能。
