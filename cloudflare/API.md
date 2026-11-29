# Cloudflare API mode

Cloudflare runtime uses the common `/api` UI envelope and exact MANAGEMENT_HOST. Auth mode is `access-key`: ADMIN_KEY must be at least 32 random bytes encoded as base64url, APP_KEY exactly 32 bytes. The account's GitHub integration deploys using native Workers Builds; package deployment is `wrangler deploy`. `route`/`routes` keys are intentionally absent so dynamic domain bindings remain dashboard/API managed. D1 DB is auto-provisioned by Wrangler, tables are initialized on the first management request.

Portable backup `https-assistant-portable-v1`: `{format,createdAt,sourceMode,providers:[{id,name,type,zone,zoneId,credentials}],sites:[{id,name,domains,template,upstream,providerId,ipv4,ipv6,enabled,streaming}],storageTargets:[],backupPlan:{enabled:false}}`. Contains readable credentials; excludes managed certificates, sessions and deployment Secrets. Target re-encrypts with its APP_KEY. Source CF_ACCOUNT_ID, WORKER_NAME and MANAGEMENT_HOST are never restored into the target environment. A migration does not automatically claim or delete a source account's bindings.

`GET /backup` downloads portable JSON. `POST /backup/inspect` accepts multipart file and returns counts/checksum; UI sends checksum automatically as `X-Backup-Checksum` on `POST /backup/restore`. No hash is entered by the user. Restore invalidates sessions and disables automatic schedules. DNS/host bindings require apply after portable import; this is configuration migration, not certificate migration.

Cloudflare upstream must be a public HTTPS hostname. Non-Cloudflare DNS connections can be saved/tested, but attaching a hostname to Workers requires an active zone in this Cloudflare account. For private origins use a separately configured Cloudflare Tunnel.

Same-mode restore creates one persistent `restoreTask` in D1. The authenticated confirmation processes one site immediately; scheduled execution continues remaining sites. Status reports `pending`, `failed`, `needs_edit`, or `completed`, never treating imported drafts as applied. `POST /backup/restore/resume` retries; `POST /backup/restore/apply` confirms applying edited cross-mode drafts. Successful sites switch individually while prior applied sites remain serving until their replacement succeeds. `GET /status` includes restoreTask. A failed item remains resumable.

Tests: `npm run check`, `npm test` (41 contract/security tests at candidate freeze), `npm run build` real Wrangler dry run. `tests/smoke.mjs` runs against an isolated real workerd+D1 on loopback 18787 with test-only `.dev.vars`; run with a fresh `--persist-to` directory. It is not a public Cloudflare deployment or free CPU quota benchmark.

## Native Cloudflare backup (v0.2)

`GET /backup` now exports `https-assistant-cloudflare-v1`, with both `sites` (drafts) and `applied` (live snapshots). A pending draft is never automatically promoted when restoring the live snapshot. `GET /backup?portable=1` explicitly exports migration-only `https-assistant-portable-v1`. Remote/manual/scheduled backup storage uses the native format. Both formats include credentials, storageTargets and backupPlan (disabled on import); schedule is accepted as a legacy input alias.

Native confirmation automatically restores applied snapshots while preserving draft edits. Native restore replaces the full tool-owned snapshot: later tool-owned sites are removed, and a backed-up draft is unpublished if it was subsequently applied. Portable migration preserves existing routes. Portable migration always requires editing/confirming drafts and then applying all. Restore tasks have persistent ID, lease and expected head checks, so overlapping Cron and browser resume cannot skip sites. `/backup/restore/resume` and `/backup/restore/apply` accept POST only with normal Origin/session/CSRF checks.

Candidate verification: 43 Node tests, 16 real workerd+D1 API checks, TypeScript and Wrangler dry-run passed. Public Cloudflare account deployment and free CPU usage are not measured by these local checks.

Final native restoration aligns both sites and applied to the package; deletion uses only recorded tool-owned binding IDs and checks ownership. Migration permits localhost/HTTP upstreams as editable drafts, but apply still requires a public HTTPS hostname. Scheduled ticks process either restoration or remote backup, never both in the same invocation. Cloudflare runtime token needs Workers Scripts Edit, Zone Read and DNS Read.


Recovery scheduling: the root Wrangler configuration has one Cron (`* * * * *`), checking pending recovery every minute. Each invocation advances at most one site. While the page is open it may POST `/api/backup/restore/resume` to continue the same task; it does not create a second task. Cron propagation and external API latency mean completion is not immediate.

`POST /api/backup/restore/cancel` stops a waiting/failed recovery only when there is no active execution lease. It keeps progress already applied and the pre-restore copy; it is not a rollback. Normal Origin/session/CSRF checks apply. A failed task can be resumed or stopped to unlock editing. Portable `needs_edit` allows draft editing before confirmation.
