# Unified backup storage API

Authenticated/CSRF-protected routes, envelope `{data:...}`. Both modes share names. Cloudflare local means download to the current computer; no persistent local disk or scheduled-local option.

- `GET/POST /api/storage`, `PUT/DELETE /api/storage/{id}`; `POST /api/storage/{id}/test` performs write/read/delete probe.
- Target: `{id,name,type:local|kodo|r2|s3,endpoint,region,bucket,prefix,credentials:{accessKeyId,secretAccessKey,sessionToken?}}`. Reads omit credentials and return `hasCredentials`. Omit credentials on update to preserve. Endpoint is HTTPS origin only, path-style bucket handled internally. R2 region `auto`. Kodo uses official S3-compatible region and endpoint.
- `GET/PUT /api/backup/plan`: `{enabled,frequency:daily|weekly,time:'04:00',weekday:0..6,targetIds:[],keep:30}`. Shanghai timezone. At most five remote targets; retention 1..100.
- `POST /api/backups {targetIds:[]}` returns per-target succeeded/failed results. `GET /api/backups?targetId=ID` lists actual remote objects, not just a local index.
- `GET /api/backups/{id}/download`; `POST .../inspect` returns summary and automatic `checksum`; `POST .../restore` includes system-provided `X-Backup-Checksum`, never asks the user to type it.
- Download local configuration via existing `GET /api/backup`. Upload/inspect/restore via existing `/api/backup/inspect` and `/api/backup/restore`.

Remote JSON portable backups include credentials needed for migration; private bucket required. They do not include business databases or Cloudflare-managed certificate keys. Restore imports portable configuration; the main restore implementation returns `needsApply` and preserves already active routes until applying the imported sites.

Cron calls `scheduled(env)` every minute. CAS claim marks one Shanghai date slot before remote operations, preventing overlapping scheduled duplicates. Failure is shown in lastRun and the next automatic attempt is the next date slot; users can immediately retry manually. A short backup lease prevents concurrent configuration mutation. Each location uses a dedicated namespace under configured prefix and stable target ID; only exact tool backup filenames can be retained/deleted. The target ID is preserved in portable migration, allowing listing old backups.

Official Kodo compatibility: https://developer.qiniu.com/kodo/4088/s3-access-domainname and https://developer.qiniu.com/kodo/4096/s3-compatible-sdk . R2/S3 use AWS Signature V4; no public bucket or temporary public URL needed. Remote services are user-configured and their own billing applies; this application does not enable a paid Cloudflare plan.

To stay within the Free Worker subrequest budget, listing is limited to 1000 owned backups per target and each run removes at most five excess backups per target. Lowering a retention count substantially therefore cleans up progressively across runs; exceeding 1000 asks for console cleanup. Each PUT is read back and compared before retention starts.
